import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { LoginAttemptId } from "@ownmcp.dev/bridge-sdk/attempt";
import { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { Effect } from "effect";
import { selfSigned } from "../../../../fixtures/site/certificate.ts";
import { scratch } from "../harness.ts";
import { bridge } from "./library.ts";
import { pooled } from "./pooled.ts";
import { linesOf, programWith, withVariables } from "./worker.ts";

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

const reaching = async (place: { readonly site?: SiteAddress; readonly isNear?: true } = {}) => {
  const folder = scratch("reaching");
  const [mark, trusted] = [path.join(folder, "mark"), path.join(folder, "trusted.pem")];
  writeFileSync(trusted, cert);
  const program = withVariables({ NODE_EXTRA_CA_CERTS: trusted }, programWith({ bridge: "reaching", mark, reaches: home }));
  const held = await pooled({ program }, (account) => ({ ...account, ...place }));
  return { ...held, tried: () => linesOf(mark) };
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
    const { use, pool, tried, directoryOf, keeperOf } = await reaching({ site: home, ...near });
    await Effect.runPromise(use("a", () => Effect.void));
    const account = { bridge, route: RouteId.make("linked"), folders: { directory: directoryOf("b"), assets: scratch("assets") }, keeper: keeperOf("b"), site: home, ...near };
    await Effect.runPromise(Effect.scoped(Effect.flatMap(pool.signIn("b", LoginAttemptId.make("a"), account), ({ next }) => next())));
    expect({ tried: tried(), requests }).toEqual({ tried: [`connect: ${outcome}`, `sign in: ${outcome}`], requests: 2 * count });
  }, 30_000);

  test("keeps the confirmation of one address away from the next one", async () => {
    const { pool, tried } = await reaching();
    await Effect.runPromise(Effect.scoped(Effect.flatMap(pool.checkSites({ bridge, assets: scratch("assets") }), ({ ask }) => Effect.andThen(ask(home, true), Effect.andThen(ask(home), ask(home, true))))));
    expect({ tried: tried(), requests }).toEqual({ tried: ["check: 200, opened", "check: refused, refused", "check: 200, opened"], requests: 4 });
  }, 30_000);
});
