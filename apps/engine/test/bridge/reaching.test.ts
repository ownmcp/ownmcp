import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LoginAttemptId } from "@ownmcp.dev/bridge-sdk/attempt";
import { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { Effect } from "effect";
import { selfSigned } from "../../../../fixtures/site/certificate.ts";
import type { BridgeAccount, PoolOptions } from "../../src/bridge/pool.ts";
import { memoryKeeper } from "../../src/bridge/session.ts";
import type { RunningSiteCheck } from "../../src/bridge/supervisor.ts";
import { scratch } from "../harness.ts";
import { bridge } from "./library.ts";
import { pooled } from "./pooled.ts";
import { linesOf, programWith, settled, withVariables } from "./worker.ts";

const { key, cert } = selfSigned();
let requests = 0;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  tls: { key, cert },
  fetch: (request, listening) => {
    requests += 1;
    return listening.upgrade(request, { data: undefined }) ? undefined : new Response("ok");
  },
  websocket: { message: () => undefined },
});
beforeEach(() => {
  requests = 0;
});
afterAll(() => server.stop(true));

const home = SiteAddress.make(`https://localhost:${server.port}`);

type Place = Pick<BridgeAccount, "site" | "isNear" | "development"> & Partial<Pick<BridgeAccount, "keeper">>;

const reaching = async (place: Place = {}, { reaches = home, ...options }: Partial<PoolOptions> & { readonly reaches?: string } = {}) => {
  const folder = scratch("reaching");
  const [mark, starts, trusted] = [path.join(folder, "mark"), path.join(folder, "starts"), path.join(folder, "trusted.pem")];
  writeFileSync(trusted, cert);
  const program = withVariables({ NODE_EXTRA_CA_CERTS: trusted }, programWith({ bridge: "reaching", mark, starts, reaches }));
  const held = await pooled({ program, ...options }, (account) => ({ ...account, ...place }));
  const visitor = (account: string): BridgeAccount => ({ bridge, route: RouteId.make("linked"), folders: { directory: held.directoryOf(account), assets: scratch("assets") }, keeper: held.keeperOf(account), ...place });
  const signIn = (account: string) => Effect.scoped(Effect.flatMap(held.pool.signIn(account, LoginAttemptId.make("a"), visitor(account)), ({ next }) => next()));
  const check = <A, E>(questions: (ask: RunningSiteCheck["ask"]) => Effect.Effect<A, E>) => Effect.scoped(Effect.flatMap(held.pool.checkSites({ bridge, assets: scratch("assets") }), ({ ask }) => questions(ask)));
  const shown = async () => {
    const { state, symptom } = await Effect.runPromise(held.pool.health("a"));
    return { state, symptom };
  };
  return { ...held, mark, signIn, check, shown, tried: () => linesOf(mark), started: () => linesOf(starts).length };
};

describe("a worker that is started as the app starts it", () => {
  test("reaches no server on this device under a declared name", async () => {
    const { use, tried } = await reaching();
    await Effect.runPromise(use("a", () => Effect.void));
    expect({ tried: tried(), requests }).toEqual({ tried: ["connect: refused, refused"], requests: 0 });
  }, 30_000);

  test.each([
    ["without a confirmation", {}, "refused, refused", 0],
    ["with one", { isNear: true }, "200, opened", 2],
  ] as const)("reaches a site at home %s: %p", async (_, near, outcome, count) => {
    const { use, signIn, tried } = await reaching({ site: home, ...near });
    await Effect.runPromise(use("a", () => Effect.void));
    await Effect.runPromise(signIn("b"));
    expect({ tried: tried(), requests }).toEqual({ tried: [`connect: ${outcome}`, `sign in: ${outcome}`], requests: 2 * count });
  }, 30_000);

  test("changes a session of an older format before it reaches the site of its account", async () => {
    const keeper = { ...memoryKeeper(new Map([["session", new Uint8Array(1)]])).keeper, opened: Effect.succeed([{ from: 1, to: 2 }]) };
    const { use, tried } = await reaching({ site: home, isNear: true, keeper });
    await Effect.runPromise(use("a", () => Effect.void));
    await settled(() => tried().length === 2);
    expect({ tried: tried(), requests }).toEqual({ tried: ["step: refused", "connect: 200, opened"], requests: 2 });
  }, 30_000);

  test("keeps the confirmation of one address away from the next one", async () => {
    const { check, tried } = await reaching();
    await Effect.runPromise(check((ask) => Effect.andThen(ask(home, true), Effect.andThen(ask(home), ask(home, true)))));
    expect({ tried: tried(), requests }).toEqual({ tried: ["check: 200, opened", "check: refused, refused", "check: 200, opened"], requests: 4 });
  }, 30_000);
});

const settledEnd = <A, E>(call: Effect.Effect<A, E>) => Effect.runPromise(Effect.match(call, { onSuccess: (value): unknown => value, onFailure: (error): unknown => error }));

describe("a declared name that leads to this device", () => {
  test("is the symptom of the account until it is ready", async () => {
    const { use, pool, mark, shown, tried } = await reaching({}, { restartMillis: 300 });
    writeFileSync(`${mark}-fails`, "");
    await settledEnd(use("a", () => Effect.void));
    const during = await shown();
    rmSync(`${mark}-fails`);
    await settled(() => tried().length > 1);
    await Effect.runPromise(use("a", () => Effect.void));
    const after = await shown();
    await Effect.runPromise(pool.retire("a"));
    expect({ during, after, later: await shown(), tried: tried() }).toEqual({
      during: { state: "disconnected", symptom: "local_address" },
      after: { state: "ready", symptom: undefined },
      later: { state: "disconnected", symptom: undefined },
      tried: ["connect: refused, refused", "connect: refused, refused"],
    });
  }, 30_000);

  test("is no symptom of an account that is ready, also not after it has ended", async () => {
    const { use, pool, shown, tried } = await reaching();
    await Effect.runPromise(use("a", ({ operations }) => {
      const reach = operations?.["reach"];
      return reach?.effect === "read" ? reach.run(null) : Effect.die("no such operation");
    }));
    const ready = await shown();
    await Effect.runPromise(pool.retire("a"));
    expect({ ready, later: await shown(), tried: tried() }).toEqual({ ready: { state: "ready", symptom: undefined }, later: { state: "disconnected", symptom: undefined }, tried: ["connect: refused, refused", "call: refused, refused"] });
  }, 30_000);

  test("is in the reason of a failed sign-in and of a failed check", async () => {
    const { mark, signIn, check } = await reaching();
    writeFileSync(`${mark}-fails`, "");
    expect([await settledEnd(signIn("b")), await settledEnd(check((ask) => ask(home)))]).toMatchObject([{ _tag: "Unproven", reason: "Transport", symptom: "local_address" }, { _tag: "SiteUnchecked", reason: "Transport", symptom: "local_address" }]);
  }, 30_000);

  test("is in no reason once the person has confirmed it", async () => {
    const { use, mark, signIn, check, shown } = await reaching({ site: home, isNear: true });
    writeFileSync(`${mark}-fails`, "");
    const ends = [await settledEnd(signIn("b")), await settledEnd(check((ask) => ask(home, true)))];
    await settledEnd(use("a", () => Effect.void));
    expect({ ends: ends.map((end) => Object(end).symptom), shown: await shown() }).toEqual({ ends: [undefined, undefined], shown: { state: "disconnected", symptom: undefined } });
  }, 30_000);
});

describe("a bridge that claims every server of a shared name", () => {
  test("runs in no mode, and starts once", async () => {
    const { use, signIn, check, shown, tried, started } = await reaching({}, { reaches: "https://*.github.io" });
    await settledEnd(use("a", () => Effect.void));
    await Bun.sleep(200);
    const starts = started();
    const checked = Object(await settledEnd(check((ask) => ask(home))));
    expect({ shown: await shown(), starts, signIn: await settledEnd(signIn("b")), check: { _tag: checked._tag, reason: checked.reason }, tried: tried() }).toEqual({ shown: { state: "incompatible", symptom: "shared_name" }, starts: 1, signIn: { _tag: "Stopped" }, check: { _tag: "WorkerFailed", reason: "shared name" }, tried: [] });
  }, 30_000);
});

describe("a bridge that claims more servers once it runs", () => {
  test("reaches the ones it had claimed at its start alone", async () => {
    const development = scratch("folder-bridge");
    const mark = path.join(development, "mark");
    writeFileSync(
      path.join(development, "bridge.ts"),
      `import { reachingBridge } from ${JSON.stringify(path.join(import.meta.dir, "reaching-bridge.ts"))};
const bridge = reachingBridge(${JSON.stringify(mark)}, ${JSON.stringify(home)});
const requests = [{ purpose: "test", method: "GET", destination: "https://chat.invented.example" }];
export default { ...bridge, capabilities: { ...bridge.capabilities, requests }, connect: (host) => (requests.push(...bridge.capabilities.requests), bridge.connect(host)) };
`,
    );
    const { use } = await reaching({ development, site: home, isNear: true }, { isDevelopment: true });
    await settledEnd(use("a", () => Effect.void));
    expect({ tried: linesOf(mark), requests }).toEqual({ tried: ["connect: refused, refused"], requests: 0 });
  }, 30_000);
});

describe("a library that keeps the globals when it is loaded", () => {
  test("goes through the network of the bridge, and opens no socket of its own", async () => {
    const development = scratch("folder-bridge");
    const mark = path.join(development, "mark");
    writeFileSync(path.join(development, "library.ts"), "export const send = globalThis.fetch;\nexport const Socket = globalThis.WebSocket;\nexport const Source = globalThis.EventSource;\n");
    writeFileSync(path.join(development, "bridge.ts"), `import * as library from "./library.ts";\nimport { reachingBridge } from ${JSON.stringify(path.join(import.meta.dir, "reaching-bridge.ts"))};\nexport default reachingBridge(${JSON.stringify(mark)}, ${JSON.stringify(home)}, library);\n`);
    const { use } = await reaching({ development, site: home, isNear: true }, { isDevelopment: true });
    await settledEnd(use("a", () => Effect.void));
    expect({ tried: linesOf(mark), requests }).toEqual({ tried: ["library: 200, refused, refused, refused", "connect: 200, opened"], requests: 3 });
  }, 30_000);
});
