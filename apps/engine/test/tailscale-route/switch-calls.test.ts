import { afterEach, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { freshSelector } from "../../src/account-registry.ts";
import { gate, until } from "../registered-accounts.ts";
import { call, raw, rpc } from "./harness.ts";
import { closeSwitched, switchedAt } from "./switched.ts";

afterEach(closeSwitched);

const stateOf = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }));

test.each([
  ["before", "read", { state: "not_sent", sent: 0 }],
  ["after", "write", { state: "committed", sent: 1 }],
] as const)("a client that goes away %s its message was sent reads what became of it, and the same call leaves one message", async (_, held, seen) => {
  const account = freshSelector();
  const atSite = gate();
  let sent = 0;
  const engine = await switchedAt({
    accounts: [account],
    executor: (site) => ({
      ...site,
      read: (request) => Effect.andThen(held === "read" ? atSite.wait : Effect.void, site.read(request)),
      write: (request) => Effect.tap(Effect.tap(site.write(request), () => Effect.sync(() => (sent += 1))), () => (held === "write" ? atSite.wait : Effect.void)),
    }),
  });
  const { port } = await engine.ready();
  const { access: token } = await engine.signedIn();
  const to = { path: "/mcp", token };
  const message = { account, conversation: "c-1", text: "hello", intentId: "i-1" };
  const leaving = await raw({ port }, "tools/call", { name: "send_message", arguments: message }, to);
  await atSite.reached;
  leaving.socket.destroy();
  await Bun.sleep(500);
  atSite.open();
  const shown = async () => stateOf((await rpc(call({ port }, "ownmcp_attempt_show", to, { tool: "send_message", account, intentId: "i-1" }))).body.result.structuredContent).state;
  await until(async () => (await shown()) !== "in_progress");
  const state = await shown();
  const before = sent;
  await rpc(call({ port }, "send_message", to, message));
  expect({ state, sent: before, later: sent }).toEqual({ ...seen, later: 1 });
}, 60_000);
