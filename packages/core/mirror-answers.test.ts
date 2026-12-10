import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Deferred, Effect, Fiber, Option, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import { makeDispatcher, type ReadBinding } from "./dispatcher.ts";
import { type Executor, SessionExecutor } from "./executor.ts";
import { type Answer, MirrorAnswers, type Stored } from "./mirror-answers.ts";
import { fixture, jsonRole, send, session, site, writeBinding } from "./test/dispatch.ts";
import { advance, budgetOf, runAt, withJournal } from "./test/journal-store.ts";
import { makeOrigin, ok } from "./test/origin.ts";
import type { ReadTool } from "./tool.ts";

const maxAgeMs = 60_000;

const show = {
  name: "conversation_show",
  description: "Shows a conversation.",
  input: Schema.Struct({ conversation: Schema.String }),
  output: Schema.Struct({ reads: Schema.Number }),
  annotations: { readOnlyHint: true },
} as const satisfies ReadTool;

const Shown = Schema.Struct({ conversation: Schema.String });

const conversationOf = (input: Schema.Json) => Option.getOrElse(Option.map(Schema.decodeUnknownOption(Shown)(input), ({ conversation }) => conversation), () => "");

const showBinding: ReadBinding = {
  operation: "conversation.show",
  origin: fixture,
  class: "read",
  route: "read",
  weight: 1,
  allowance: { invocation: 1, roles: { "conversation.show": 1 } },
  task: { kind: "single", read: jsonRole("conversation.show") },
  mirror: { entity: "conversation", key: conversationOf, maxAgeMs },
};

const memory = () => {
  const held = new Map<string, Stored>();
  const service = MirrorAnswers.of({
    get: (account, entity, key) => Effect.sync(() => Option.map(Option.fromUndefinedOr(held.get(`${account}/${entity}/${key}`)), ({ body, readAt, epoch }): Answer => ({ body, readAt, epoch }))),
    put: (account, entity, key, answer) => Effect.sync(() => void held.set(`${account}/${entity}/${key}`, answer)),
  });
  return { service, size: () => held.size };
};

type Call = (tool: "conversation_show" | "message_send", input: Schema.Json) => Effect.Effect<Schema.Json | string>;

type Gate = { readonly reached: Effect.Effect<void>; readonly open: Effect.Effect<boolean> };

const gated = (inner: Executor, opened: Deferred.Deferred<void>) =>
  Effect.map(Deferred.make<void>(), (reached) => ({
    executor: { ...inner, write: (request) => Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened)), inner.write(request)) } satisfies Executor,
    gate: { reached: Deferred.await(reached), open: Deferred.succeed(opened, undefined) } satisfies Gate,
  }));

const staged = <A>(use: (call: Call, shown: () => number, gate: Gate) => Effect.Effect<A>, held = false) =>
  Effect.promise(() => mkdtemp(path.join(tmpdir(), "ownmcp-mirror-answers-"))).pipe(
    Effect.flatMap((directory) =>
      Effect.ensuring(
        withJournal(
          path.join(directory, "dispatch.sqlite"),
          (journal) =>
            Effect.gen(function* () {
              let reads = 0;
              const origin = makeOrigin(
                site((sent) => {
                  if (sent.request.operation !== "conversation.show") return undefined;
                  reads += 1;
                  return ok(JSON.stringify({ reads }));
                }),
              );
              const opened = yield* Deferred.make<void>();
              if (!held) yield* Deferred.succeed(opened, undefined);
              const { executor, gate } = yield* gated(origin.executor, opened);
              const dispatcher = yield* makeDispatcher<typeof show | typeof send>(
                journal,
                budgetOf(),
                { conversation_show: showBinding, message_send: { ...writeBinding, invalidates: [{ entity: "conversation", key: () => "c1" }] } },
                session,
              ).pipe(Effect.provideService(SessionExecutor, executor), Effect.provideService(MirrorAnswers, memory().service), Effect.provide(Digest.layerWebCrypto));
              const call: Call = (tool, input) => Effect.map(Effect.result(dispatcher.dispatch({ tool, input })), (result) => (Result.isSuccess(result) ? result.success : result.failure._tag));
              return yield* use(call, () => reads, gate);
            }),
          { generation: "fresh" },
        ),
        Effect.promise(() => rm(directory, { recursive: true, force: true })),
      ),
    ),
  );

describe("mirror answers in the dispatcher's read path", () => {
  test("a fresh answer comes from the mirror with no request", async () => {
    const observed = await runAt(
      staged((call, shown) =>
        Effect.gen(function* () {
          const first = yield* call("conversation_show", { conversation: "c1" });
          yield* advance(maxAgeMs - 1);
          const second = yield* call("conversation_show", { conversation: "c1" });
          return { first, second, requests: shown() };
        }),
      ),
    );
    expect(observed).toEqual({ first: { reads: 1 }, second: { reads: 1 }, requests: 1 });
  });

  test("an answer at its maximum age goes to the origin", async () => {
    const observed = await runAt(
      staged((call, shown) =>
        Effect.gen(function* () {
          const first = yield* call("conversation_show", { conversation: "c1" });
          yield* advance(maxAgeMs);
          const second = yield* call("conversation_show", { conversation: "c1" });
          return { first, second, requests: shown() };
        }),
      ),
    );
    expect(observed).toEqual({ first: { reads: 1 }, second: { reads: 2 }, requests: 2 });
  });

  test("a write that invalidates the entity sends the next read to the origin, and another key stays answered", async () => {
    const observed = await runAt(
      staged((call, shown) =>
        Effect.gen(function* () {
          yield* call("conversation_show", { conversation: "c1" });
          yield* call("conversation_show", { conversation: "c2" });
          const sent = yield* call("message_send", { text: "hello" });
          const invalidated = yield* call("conversation_show", { conversation: "c1" });
          const other = yield* call("conversation_show", { conversation: "c2" });
          return { sent, invalidated, other, requests: shown() };
        }),
      ),
    );
    expect(observed).toEqual({ sent: { text: "sent" }, invalidated: { reads: 3 }, other: { reads: 2 }, requests: 3 });
  });

  test("a read while an invalidating write is in flight is not stored, and the next read before its settlement goes to the origin", async () => {
    const observed = await runAt(
      staged(
        (call, shown, gate) =>
          Effect.gen(function* () {
            const write = yield* Effect.forkChild(call("message_send", { text: "hello" }));
            yield* gate.reached;
            const during = yield* call("conversation_show", { conversation: "c1" });
            const again = yield* call("conversation_show", { conversation: "c1" });
            yield* gate.open;
            return { during, again, sent: yield* Fiber.join(write), requests: shown() };
          }),
        true,
      ),
    );
    expect(observed).toEqual({ during: { reads: 1 }, again: { reads: 2 }, sent: { text: "sent" }, requests: 2 });
  });
});
