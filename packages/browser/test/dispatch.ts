import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeDispatcher, type WriteBinding } from "@ownmcp/core/dispatcher";
import { SessionExecutor } from "@ownmcp/core/executor";
import type { WriteTool } from "@ownmcp/core/tool";
import { Effect, Layer, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import { layerZones } from "../../core/schedule.ts";
import { always, limitsOf, session } from "../../core/test/dispatch.ts";
import { budgetOf, withJournal } from "../../core/test/journal-store.ts";
import { account, get, run, signedIn } from "./chrome.ts";

const send = {
  name: "message_send",
  description: "Sends a message.",
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ status: Schema.Number }),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
} as const satisfies WriteTool;

const sendBinding = (origin: string, cookieHeaders: Readonly<Record<string, string>>): WriteBinding => ({
  operation: "message.send",
  origin,
  class: "message",
  route: "send",
  weight: 1,
  allowance: { invocation: 3, roles: { "conversation.list": 1, session: 1, "message.send": 1 } },
  task: {
    kind: "tokenThenWrite",
    live: { request: () => get("conversation.list", "/api/conversations"), decode: () => Effect.succeed("a-1") },
    token: { request: () => get("session", "/session"), decode: () => Effect.succeed("token") },
    write: {
      request: ({ input }) => get("message.send", "/api/conversations/a-1/messages", { method: "POST", body: JSON.stringify(input), cookieHeaders }),
      decode: (reply) => Effect.succeed({ status: reply.status }),
    },
    target: () => "a-1",
  },
});

describe("the dispatcher over the Chrome executor", () => {
  test("a write whose header needs an HttpOnly cookie is released as not sent, its two reads stay charged, and the site sees no send", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-executor-journal-"));
    try {
      const observed = await run(
        Effect.gen(function* () {
          const { site, executor } = yield* signedIn;
          return yield* withJournal(
            path.join(directory, "dispatch.sqlite"),
            (journal) =>
              Effect.gen(function* () {
                const dispatcher = yield* makeDispatcher<typeof send>(journal, limitsOf(), always, { message_send: sendBinding(site.origin, { "x-session": "sid" }) }, session).pipe(
                  Effect.provideService(SessionExecutor, executor),
                  Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
                );
                const result = yield* Effect.result(dispatcher.dispatch({ tool: "message_send", input: { text: "hello" } }));
                const claims = yield* Effect.orDie(journal.claims);
                const balances = yield* Effect.orDie(journal.balances(account, budgetOf(), { class: "message", route: "send" }));
                return {
                  result: Result.isSuccess(result) ? "sent" : result.failure._tag,
                  claims: claims.map(({ state, outcome }) => ({ state, outcome })),
                  spent: { class: balances.class.spent, route: balances.route.spent, day: balances.day.spent },
                  sends: (yield* site.count("send")).requests,
                };
              }),
            { generation: "fresh" },
          );
        }),
      );
      expect(observed).toEqual({ result: "UpstreamChanged", claims: [{ state: "released", outcome: "not_sent" }], spent: { class: 0, route: 2, day: 2 }, sends: 0 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
