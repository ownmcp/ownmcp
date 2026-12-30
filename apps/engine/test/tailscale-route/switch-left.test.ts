import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { Effect, Option } from "effect";
import { scratch } from "../harness.ts";
import { onEnd, until } from "./harness.ts";
import { breakable, registeredIn } from "./served.ts";
import { closeSwitched, savedAt, type SwitchedOptions, switchedAt } from "./switched.ts";
import { freed, listenersLeft, nextOf, standInTailscale, statusOn } from "./tailscale.ts";

afterEach(closeSwitched);

const soon = { waits: { withdrawnWithin: "300 millis" } } as const;

const leftBehind = async (on: boolean, options: SwitchedOptions = {}) => {
  const root = scratch("switch-left");
  const tailscale = standInTailscale();
  const engine = await switchedAt({ root, tailscale, host: soon, ...options });
  const { own, prefix } = await engine.ready();
  const signedIn = await engine.signedIn();
  tailscale.set({ lingers: true });
  if (!on) await engine.turn(false);
  const last = await engine.show();
  await engine.stop();
  await freed(own);
  const calls = tailscale.calls().length;
  const again = (more: SwitchedOptions = {}) => switchedAt({ root, tailscale, time: engine.time, host: soon, ...more });
  return { root, tailscale, own, prefix, last, signedIn, again, since: () => tailscale.calls().slice(calls).map(({ command }) => command) };
};

describe("a mapping that outlives its tailscale serve", () => {
  test("keeps the port bound and refuses each request after the switch-off, until a read shows it gone", async () => {
    const engine = await switchedAt({ host: soon });
    const { own, prefix } = await engine.ready();
    engine.tailscale.set({ lingers: true });
    const { on, state, next } = await engine.turn(false);
    const during = [await statusOn(own, `/${prefix}/mcp`), await statusOn(own, `/${prefix}/oauth/token`), await statusOn(own, `/${prefix}/.well-known/ownmcp/instance`)];
    engine.tailscale.set({ lingers: false });
    await engine.reaches("off");
    expect({ shown: [on, state, next], during, after: await statusOn(own), listeners: await listenersLeft() }).toEqual({ shown: [false, "withdrawal_unverified", nextOf("withdrawal_unverified")], during: [503, 503, 503], after: "refused", listeners: [] });
  });

  test("after an interruption is settled by one read when it is gone", async () => {
    const { tailscale, again, last, since } = await leftBehind(false);
    tailscale.set({ lingers: false });
    const engine = await again();
    const { observation } = await engine.reaches("off");
    await engine.show();
    expect({ last: last.state, outcome: observation?.outcome, calls: since(), listeners: await listenersLeft() }).toEqual({ last: "withdrawal_unverified", outcome: "withdrawn", calls: ["mappings"], listeners: [] });
  });

  test("after an interruption stays as it was observed while the one read fails, and the next switch-off reads again", async () => {
    const { tailscale, again, last, since } = await leftBehind(false);
    tailscale.set({ fails: ["mappings"] });
    const engine = await again();
    while (since().length === 0) await Bun.sleep(5);
    await Bun.sleep(1_000);
    const [shown, calls] = [await engine.show(), since()];
    tailscale.set({ fails: [], lingers: false });
    const off = await engine.turn(false);
    expect({ shown, calls, off: off.state, all: since() }).toEqual({ shown: last, calls: ["mappings"], off: "off", all: ["mappings", "mappings"] });
  });

  test("after Tailscale was removed says that nothing forwards to OwnMCP any more", async () => {
    const { again } = await leftBehind(false);
    const { state, next } = await (await again({ host: { ...soon, command: Effect.succeed(Option.none()) } })).show();
    expect({ state, next }).toEqual({ state: "withdrawal_unverified", next: expect.stringContaining("If Tailscale is no longer installed, you can leave this as it is.") });
  });

  test.each([
    ["off", false],
    ["on", true],
  ])("after an interruption with the switch %s takes the port back, refuses each request, and goes on only once it is gone", async (_, on) => {
    const { tailscale, own, prefix, again, since } = await leftBehind(on);
    const states = [];
    for (let starts = 0; starts < 2; starts++) {
      const before = since().length;
      const engine = await again();
      await until(() => since().length > before + 1, 30_000);
      const { state } = await engine.show();
      states.push([state, await statusOn(own, `/${prefix}/mcp`), await statusOn(own, `/${prefix}/oauth/token`)]);
      if (starts === 0) {
        await engine.stop();
        await freed(own);
      } else {
        const served = since().filter((command) => command === "serve").length;
        tailscale.set({ lingers: false });
        const { on: isOn, state: after } = await engine.reaches(on ? "ready" : "off");
        states.push([served, isOn, after, await statusOn(own)]);
      }
    }
    expect(states).toEqual([
      ["withdrawal_unverified", 503, 503],
      ["withdrawal_unverified", 503, 503],
      [0, on, on ? "ready" : "off", "refused"],
    ]);
  });

  test("whose port another program took ends every sign-in before a route opens, and keeps the registrations and their rights", async () => {
    const { tailscale, own, signedIn: { id, access, refresh }, again, since } = await leftBehind(true);
    const other = Bun.serve({ hostname: "127.0.0.1", port: own, fetch: () => new Response("other") });
    onEnd(() => other.stop(true));
    const engine = await again();
    await until(() => since().length > 1, 30_000);
    const before = registeredIn(await engine.action("client list", {})).map(({ clientId }) => clientId);
    tailscale.set({ lingers: false });
    await engine.reaches("ready");
    await engine.live();
    const after = [await engine.list(access), (await engine.refresh(id, refresh)).status];
    const next = await engine.signedIn(id);
    expect({ before, after, next: await engine.list(next.access), registered: registeredIn(await engine.action("client list", {})).map(({ clientId }) => clientId), other: await statusOn(own) }).toEqual({ before: [id], after: [401, 400], next: 200, registered: [id], other: 200 });
  });

  test("whose port another program took opens no route while the sign-ins cannot be read, also after another restart", async () => {
    const { tailscale, own, signedIn: { access }, again, since } = await leftBehind(true);
    const other = Bun.serve({ hostname: "127.0.0.1", port: own, fetch: () => new Response("other") });
    const { state, fixture } = breakable();
    state.read = true;
    const first = await again({ fixture });
    await until(() => since().length > 1, 30_000);
    tailscale.set({ lingers: false });
    const pending = await first.reaches("sign_ins_pending", "ready");
    await first.stop();
    await other.stop(true);
    const second = await again({ fixture });
    const still = await second.reaches("sign_ins_pending", "ready");
    const served = since().filter((command) => command === "serve").length;
    delete state.read;
    await second.reaches("ready");
    await second.live();
    expect({ pending: [pending.state, pending.next, pending.command], still: still.state, served, after: await second.list(access) }).toEqual({ pending: ["sign_ins_pending", nextOf("sign_ins_pending"), "ownmcp storage check"], still: "sign_ins_pending", served: 0, after: 401 });
  });
});

test("a saved switch that cannot be read leaves the route off and starts no tailscale", async () => {
  const root = scratch("switch-damaged");
  writeFileSync(savedAt(root), '{"on":true');
  const engine = await switchedAt({ root });
  const shown = await engine.show();
  expect({ shown, calls: engine.tailscale.calls(), logged: engine.logs.filter((line) => line.includes("cannot be read")).length }).toEqual({ shown: { on: false, state: "off", captive: "unchecked" }, calls: [], logged: 1 });
});

test("a saved switch that cannot be read ends every sign-in before a route opens again, because it may have held that an end is due", async () => {
  const root = scratch("switch-forgotten");
  const engine = await switchedAt({ root });
  await engine.ready();
  const { id, access, refresh } = await engine.signedIn();
  await engine.stop();
  writeFileSync(savedAt(root), '{"on":true');
  const next = await switchedAt({ root, tailscale: engine.tailscale, time: engine.time });
  await next.ready();
  expect({ access: await next.list(access), refreshed: (await next.refresh(id, refresh)).status, again: await next.list((await next.signedIn(id)).access) }).toEqual({ access: 401, refreshed: 400, again: 200 });
});
