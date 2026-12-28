import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { unavailable } from "@ownmcp/mirror/credential";
import { Effect } from "effect";
import { registrationsFile } from "../../src/mirror-layout.ts";
import { scratch, until } from "../harness.ts";
import { fileCredentials } from "../mirror-start.ts";
import { allReady, refusalIn, renewal, statesOf } from "./storage-answers.ts";
import { closeSwitched, type Switched, switchedAt } from "./switched.ts";

afterEach(closeSwitched);

const openFilesMove = process.platform !== "win32";

const filesOf = (root: string) => {
  const file = registrationsFile(root);
  return fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(path.basename(file)));
};

const moveAway = (root: string) => {
  const away = scratch("switch-renew-away");
  fs.mkdirSync(away, { recursive: true });
  const folder = path.dirname(registrationsFile(root));
  for (const name of filesOf(root)) fs.renameSync(path.join(folder, name), path.join(away, name));
};

const threeLooks = async ({ tailscale }: Switched) => {
  const asked = tailscale.calls("status").length;
  await until(async () => tailscale.calls("status").length > asked + 3, 30_000, "The third look");
};

const watchedKeys = (root: string) => {
  const base = fileCredentials(root);
  const state = { isLocked: false, looks: 0, created: 0 };
  const credentials = {
    ...base,
    lookup: ((ref) =>
      Effect.suspend(() => {
        if (ref.purpose !== "issuer") return base.lookup(ref);
        state.looks += 1;
        return state.isLocked ? Effect.succeed(unavailable("ItemLocked")) : base.lookup(ref);
      })) satisfies typeof base.lookup,
    create: ((ref, key) =>
      Effect.suspend(() => {
        if (ref.purpose === "issuer") state.created += 1;
        return base.create(ref, key);
      })) satisfies typeof base.create,
  };
  return { state, fixture: { credentials } };
};

const routeOf = async (engine: Switched) => {
  const { state, address } = await engine.show();
  return [state, address !== undefined];
};

const renewed = async (engine: Switched, access: string) => {
  const answer = refusalIn(await renewal(engine, "registrations"));
  await engine.reaches("ready");
  await engine.live();
  const old = await engine.list(access);
  const next = await engine.signedIn();
  return { answer, old, next: await engine.list(next.access), stores: await statesOf(engine) };
};

const anew = { answer: "answered", old: 401, next: 200, stores: { ...allReady, registrations: "ready" } };

describe("a route whose list of the sign-ins is lost", () => {
  test.skipIf(!openFilesMove)("while it is open closes, makes no new file and no new key at any look, and opens again after a restart and a renewal", async () => {
    const root = scratch("switch-renew");
    const keys = watchedKeys(root);
    const engine = await switchedAt({ root, fixture: keys.fixture });
    await engine.ready();
    const { access } = await engine.signedIn();
    const { looks, created } = keys.state;
    moveAway(root);
    await until(async () => filesOf(root).length > 0 || (await engine.show()).state === "sign_ins_unavailable", 30_000, "The first look after the loss");
    await threeLooks(engine);
    const open = { route: await routeOf(engine), stores: await statesOf(engine), files: filesOf(root), keys: [keys.state.looks - looks, keys.state.created - created] };
    await engine.stop();
    const next = await switchedAt({ root, tailscale: engine.tailscale, time: engine.time, fixture: keys.fixture });
    await next.reaches("sign_ins_unavailable", "ready");
    await threeLooks(next);
    const restarted = { route: await routeOf(next), stores: await statesOf(next), files: filesOf(root), created: keys.state.created - created };
    expect({ open, restarted, after: await renewed(next, access) }).toEqual({
      open: { route: ["sign_ins_unavailable", false], stores: { ...allReady, registrations: "missing restart" }, files: [], keys: [0, 0] },
      restarted: { route: ["sign_ins_unavailable", false], stores: { ...allReady, registrations: "missing renew" }, files: [], created: 0 },
      after: anew,
    });
  });

  const losses = {
    missing: { damage: () => undefined, state: "missing renew" },
    damaged: { damage: (root: string) => fs.writeFileSync(registrationsFile(root), Buffer.alloc(8_192, 7)), state: "unreadable renew" },
  } as const;

  test.each(["missing", "damaged"] as const)("%s at the start sends the person to storage check, which names it, and a renewal opens the route in the same run", async (loss) => {
    const root = scratch("switch-renew");
    const engine = await switchedAt({ root });
    await engine.ready();
    const { access } = await engine.signedIn();
    await engine.stop();
    moveAway(root);
    losses[loss].damage(root);
    const next = await switchedAt({ root, tailscale: engine.tailscale, time: engine.time });
    const { next: step } = await next.reaches("sign_ins_unavailable", "ready");
    expect({ isSent: JSON.stringify(step).includes("ownmcp storage check"), stores: await statesOf(next), after: await renewed(next, access) }).toEqual({ isSent: true, stores: { ...allReady, registrations: losses[loss].state }, after: anew });
  });
});

test("a locked key service gets no new key from any look at the list, storage check names it, and the route opens after the unlock with the same sign-ins", async () => {
  const root = scratch("switch-renew");
  const keys = watchedKeys(root);
  const engine = await switchedAt({ root, fixture: keys.fixture });
  await engine.ready();
  const { access } = await engine.signedIn();
  await engine.stop();
  const { created } = keys.state;
  keys.state.isLocked = true;
  const next = await switchedAt({ root, tailscale: engine.tailscale, time: engine.time, fixture: keys.fixture });
  await next.reaches("sign_ins_unavailable");
  await threeLooks(next);
  const locked = { route: await routeOf(next), stores: await statesOf(next), created: keys.state.created - created };
  keys.state.isLocked = false;
  await next.reaches("ready");
  await next.live();
  expect({ locked, bearer: await next.list(access) }).toEqual({ locked: { route: ["sign_ins_unavailable", false], stores: { ...allReady, registrations: "locked" }, created: 0 }, bearer: 200 });
});
