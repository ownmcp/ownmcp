import { afterEach, describe, expect, test } from "bun:test";
import { actions } from "@ownmcp.dev/actions/registry";
import type { Executor } from "@ownmcp.dev/core/executor";
import { Effect, Fiber, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { actionOver, fixtureSite } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, gate, grantedIn, joinedIn, startedAt, until } from "../test/registered-accounts.ts";
import { callerOver } from "./rpc.ts";
import { connect } from "./transport.ts";

afterEach(closeAll);

const decodeWrites = Schema.decodeUnknownSync(Schema.Struct({ attempts: Schema.Array(Schema.Struct({ state: Schema.String })) }));

const message = { conversation: "c-1", text: "hello" };

type Target = Parameters<typeof connect>[0];

type Ask = (name: "attempt list" | "tool call", input: Schema.JsonObject) => Promise<unknown>;

type Caller = { readonly start: (target: Target, account: string) => Promise<() => Promise<void>>; readonly asks: (target: Target) => Promise<Ask> };

const assistantThat = (leaves: (assistant: Awaited<ReturnType<typeof assistantAt>>) => Promise<unknown>): Caller => ({
  start: async (target, account) => {
    const calling = await assistantAt(target);
    void calling.outcome("send_message", { ...message, account, intentId: "i-1" });
    return async () => void (await leaves(calling));
  },
  asks: async (target) => {
    const { outcome } = await assistantAt(target);
    return (name, input) => (name === "tool call" ? outcome("send_message", { ...message, account: input["account"] ?? null, intentId: input["intentId"] ?? null }) : outcome("ownmcp_attempt_list", input));
  },
});

const command: Caller = {
  start: async (target, account) => {
    const calling = Effect.gen(function* () {
      const duplex = yield* connect(target);
      if (duplex === "absent") return yield* Effect.die(new Error("The daemon does not listen."));
      return yield* (yield* callerOver(duplex, actions))("tool call", { tool: "send_message", account, input: message, intentId: "i-1" });
    });
    const running = Effect.runFork(Effect.scoped(calling));
    return async () => {
      await Effect.runPromise(Fiber.interrupt(running));
      await Bun.sleep(500);
    };
  },
  asks: async (target) => (name, input) => answerOf(actionOver(target, name, input)),
};

const messageHeldAt = async (held: "read" | "write", caller: Caller) => {
  const root = scratch("cancelled-call");
  const [account = ""] = await joinedIn(root, 1);
  grantedIn(root, { [account]: "readWrite" });
  const site = fixtureSite();
  const atSite = gate();
  const executor: Executor = {
    ...site.executor,
    read: (request) => Effect.andThen(held === "read" ? atSite.wait : Effect.void, site.executor.read(request)),
    write: (request) => Effect.tap(site.executor.write(request), () => (held === "write" ? atSite.wait : Effect.void)),
  };
  const { target } = await startedAt(root, () => Effect.succeed(executor));
  const ask = await caller.asks(target);
  const stateOf = async () => decodeWrites(await ask("attempt list", { tool: "send_message", account, limit: 1 })).attempts[0]?.state;
  const end = await caller.start(target, account);
  await atSite.reached;
  await end();
  atSite.open();
  await until(async () => !["in_progress", undefined].includes(await stateOf()));
  return { state: await stateOf(), sent: site.mutations(), again: async () => (await ask("tool call", { tool: "send_message", account, input: message, intentId: "i-1" }), site.mutations()) };
};

describe("a message whose caller leaves", () => {
  const callers = [
    ["an assistant cancels the call", assistantThat(({ notify, listed }) => (notify("notifications/cancelled", { requestId: 1 }), listed()))],
    ["an assistant closes the connection", assistantThat(({ close }) => (close(), Bun.sleep(500)))],
    ["a command is stopped", command],
  ] as const;

  test.each(callers)("is not sent if %s before the send, and the same call sends it once later", async (_, caller) => {
    const { state, sent, again } = await messageHeldAt("read", caller);
    expect({ state, sent, later: await again() }).toEqual({ state: "not_sent", sent: 0, later: 1 });
  });

  test.each(callers)("keeps its outcome if %s after the send", async (_, caller) => {
    const { state, sent, again } = await messageHeldAt("write", caller);
    expect({ state, sent, later: await again() }).toEqual({ state: "committed", sent: 1, later: 1 });
  });
});
