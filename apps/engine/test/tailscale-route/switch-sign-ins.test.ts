import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { registrationsFile } from "../../src/mirror-layout.ts";
import { scratch } from "../harness.ts";
import { until } from "./harness.ts";
import { breakable } from "./served.ts";
import { closeSwitched, switchedAt } from "./switched.ts";
import { mappingsLeft, nextOf, statusWith } from "./tailscale.ts";

afterEach(closeSwitched);

const unavailable = [true, "sign_ins_unavailable", nextOf("sign_ins_unavailable"), undefined];

describe("the route is open only while the list of the sign-ins is", () => {
  test("a lost list keeps the route closed, and no new one is made", async () => {
    const root = scratch("switch-lost");
    const engine = await switchedAt({ root });
    await engine.ready();
    await engine.signedIn();
    await engine.stop();
    const file = registrationsFile(root);
    const files = () => readdirSync(path.dirname(file)).filter((name) => name.startsWith(path.basename(file)));
    for (const name of files()) rmSync(path.join(path.dirname(file), name));
    const { tailscale } = engine;
    const served = tailscale.calls("serve").length;
    const next = await switchedAt({ root, tailscale, time: engine.time });
    const { on, state, next: step, command } = await next.reaches("sign_ins_unavailable", "ready");
    const asked = tailscale.calls("status").length;
    await until(() => tailscale.calls("status").length > asked + 2, 30_000);
    expect({ shown: [on, state, step, command], still: (await next.show()).state, served: tailscale.calls("serve").length - served, files: files() }).toEqual({ shown: [true, "sign_ins_unavailable", nextOf("sign_ins_unavailable"), "ownmcp storage check"], still: "sign_ins_unavailable", served: 0, files: [] });
  });

  test("a locked keychain at the first switch-on keeps the route closed, and it opens by itself after the unlock", async () => {
    let isLocked = true;
    const engine = await switchedAt({ fixture: { unavailable: ({ purpose }) => isLocked && purpose === "issuer", cause: "DefaultLocked" } });
    await engine.turn(true);
    const { on, state, next, address } = await engine.reaches("sign_ins_unavailable", "ready");
    const served = engine.tailscale.calls("serve").length;
    isLocked = false;
    expect({ shown: [on, state, next, address], served, after: (await engine.reaches("ready")).state }).toEqual({ shown: unavailable, served: 0, after: "ready" });
  });

  test("a list that can no longer be read closes the open route, which opens again with the same sign-ins", async () => {
    const { state: broken, fixture } = breakable();
    const engine = await switchedAt({ fixture });
    await engine.ready();
    const { access } = await engine.signedIn();
    broken.read = true;
    const { on, state, next, address } = await engine.reaches("sign_ins_unavailable");
    const mappings = await mappingsLeft(engine.tailscale);
    delete broken.read;
    await engine.reaches("ready");
    await engine.live();
    expect({ shown: [on, state, next, address], mappings, after: await engine.list(access) }).toEqual({ shown: unavailable, mappings: {}, after: 200 });
  });

  test("another owner whose sign-ins cannot be ended yet keeps the route closed, and it opens without them later", async () => {
    const { state: broken, fixture } = breakable();
    const engine = await switchedAt({ fixture });
    await engine.ready();
    const { access } = await engine.signedIn();
    await engine.turn(false);
    broken.commit = "before";
    engine.tailscale.status(statusWith({ User: { "1001": { ID: 1001, LoginName: "secret-second@example.com", DisplayName: "Owner" } } }));
    await engine.turn(true);
    const { on, state, next, address } = await engine.reaches("sign_ins_unavailable", "ready");
    const served = engine.tailscale.calls("serve").length;
    delete broken.commit;
    await engine.reaches("ready");
    await engine.live();
    expect({ shown: [on, state, next, address], served, after: await engine.list(access) }).toEqual({ shown: unavailable, served: 1, after: 401 });
  });

  test("one failed look closes nothing, and no look at an open list asks the keychain", async () => {
    let [reads, lookups, isFailing] = [0, 0, false];
    const engine = await switchedAt({
      fixture: {
        unavailable: ({ purpose }) => {
          if (purpose === "issuer") lookups += 1;
          return false;
        },
        executed: (_, statement) => {
          if (!statement.includes("FROM registration LEFT JOIN")) return;
          reads += 1;
          if (!isFailing) return;
          isFailing = false;
          throw new Error("The fixture carrier cannot read secret-rows.");
        },
      },
    });
    await engine.ready();
    const [before, asked] = [reads, lookups];
    isFailing = true;
    await until(() => reads > before + 4, 30_000);
    expect({ isFailing, state: (await engine.show()).state, served: engine.tailscale.calls("serve").length, closed: engine.logs.filter((line) => line.includes("sign_ins_unavailable")), lookups: lookups - asked }).toEqual({ isFailing: false, state: "ready", served: 1, closed: [], lookups: 0 });
  });
});
