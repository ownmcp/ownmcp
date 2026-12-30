import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Clock, Deferred, Effect, Fiber, Layer, Option, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { ceilings, makeDispatcher, type ReadBinding, settingsOf } from "./dispatcher.ts";
import { type Executor, ExecutorLease, fixedLease } from "./executor.ts";
import type { Authorities } from "./grant.ts";
import { answerOf, type EntityRef, filled, type Held, MirrorAnswers } from "./mirror-answers.ts";
import { layerZones } from "./schedule.ts";
import { always, fencedBy, fixture, grantedFor, jsonRole, limitsOf, requestOf, send, session, site, writeBinding } from "./test/dispatch.ts";
import { advance, runAt, withJournal } from "./test/journal-store.ts";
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
  output: show.output,
  operation: "conversation.show",
  origin: fixture,
  class: "read",
  route: "read",
  weight: 1,
  allowance: { invocation: 1, roles: { "conversation.show": 1 } },
  task: { kind: "single", read: jsonRole("conversation.show") },
  mirror: { entity: "conversation", digest: "d", key: conversationOf, maxAgeMs, owns: () => true, scope: "conversation", text: () => "", attribution: () => ({ author: null }) },
};

type Pause = { readonly wait: Effect.Effect<void>; readonly reached: Effect.Effect<void>; readonly open: Effect.Effect<void> };

const pause = (): Pause => {
  const reached = Deferred.makeUnsafe<void>();
  const opened = Deferred.makeUnsafe<void>();
  return { wait: Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened)), reached: Deferred.await(reached), open: Effect.asVoid(Deferred.succeed(opened, undefined)) };
};

type Pauses = {
  readonly beforeShow?: ReadonlyArray<Pause | undefined>;
  readonly afterShow?: ReadonlyArray<Pause | undefined>;
  readonly beforeWrite?: Pause;
  readonly beforeFill?: ReadonlyArray<Pause | undefined>;
};

const counter = () => {
  let seen = 0;
  return () => {
    seen += 1;
    return seen - 1;
  };
};

const memory = (pauses: Pauses, looked: () => void, stored: () => void = () => undefined) => {
  const held = new Map<string, Held>();
  const nextFill = counter();
  return MirrorAnswers.of({
    get: (account, entity, key) => Effect.sync(() => (looked(), Option.flatMap(Option.fromUndefinedOr(held.get(`${account}/${entity}/${key}`)), answerOf))),
    update: (account, entity, key, next) =>
      Effect.andThen(
        Effect.suspend(() => pauses.beforeFill?.[nextFill()]?.wait ?? Effect.void),
        Effect.sync(() => {
          const at = `${account}/${entity}/${key}`;
          stored();
          held.set(at, next(Option.fromUndefinedOr(held.get(at))));
        }),
      ),
  });
};

type Call = (tool: "conversation_show" | "message_send", input: Schema.Json) => Effect.Effect<Schema.Json | string>;

const paused = (inner: Executor, pauses: Pauses): Executor => {
  const nextShow = counter();
  return {
    ...inner,
    read: (request) =>
      Effect.suspend(() => {
        if (request.operation !== "conversation.show") return inner.read(request);
        const index = nextShow();
        return Effect.andThen(pauses.beforeShow?.[index]?.wait ?? Effect.void, Effect.tap(inner.read(request), () => pauses.afterShow?.[index]?.wait ?? Effect.void));
      }),
    write: (request) => Effect.andThen(pauses.beforeWrite?.wait ?? Effect.void, inner.write(request)),
  };
};

const conversationOne: ReadonlyArray<EntityRef> = [{ entity: "conversation", key: () => "c1" }];

type Parts = { readonly lookups: () => number; readonly fills: () => number; readonly claims: Effect.Effect<number>; readonly seed: (key: string, body: Schema.Json) => Effect.Effect<void> };

const readWrite = grantedFor({ conversation_show: "read", message_send: "write" });

const staged = <A>(
  use: (call: Call, shown: () => number, parts: Parts) => Effect.Effect<A>,
  pauses: Pauses = {},
  invalidates = conversationOne,
  binding: ReadBinding = showBinding,
  authorities: Effect.Effect<Authorities> = Effect.succeed(readWrite),
) =>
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
              let lookups = 0;
              let fills = 0;
              const mirror = memory(
                pauses,
                () => {
                  lookups += 1;
                },
                () => {
                  fills += 1;
                },
              );
              const dispatcher = yield* makeDispatcher<typeof show | typeof send>(
                journal,
                settingsOf(limitsOf(), always),
                { conversation_show: binding, message_send: { ...writeBinding, invalidates } },
                { ...session, authorities: fencedBy(authorities) },
              ).pipe(Effect.provideService(ExecutorLease, fixedLease(paused(origin.executor, pauses))), Effect.provideService(MirrorAnswers, mirror), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)));
              const call: Call = (tool, input) => Effect.map(Effect.result(Effect.map(dispatcher.dispatch({ tool, input }), ({ value }) => value)), (result) => (Result.isSuccess(result) ? result.success : result.failure._tag));
              const seed = (key: string, body: Schema.Json) =>
                Effect.flatMap(Clock.currentTimeMillis, (now) => mirror.update(session.account, "conversation", key, filled({ digest: "d", body, readAt: now, end: now, epoch: 0, maxAgeMs, scope: "conversation", text: "", attribution: { author: null } })));
              return yield* use(call, () => reads, { lookups: () => lookups, fills: () => fills, claims: Effect.map(Effect.orDie(journal.claims), (claims) => claims.length), seed });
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
    const write = pause();
    const observed = await runAt(
      staged(
        (call, shown) =>
          Effect.gen(function* () {
            const sending = yield* Effect.forkChild(call("message_send", { text: "hello" }));
            yield* write.reached;
            const during = yield* call("conversation_show", { conversation: "c1" });
            const again = yield* call("conversation_show", { conversation: "c1" });
            yield* write.open;
            return { during, again, sent: yield* Fiber.join(sending), requests: shown() };
          }),
        { beforeWrite: write },
      ),
    );
    expect(observed).toEqual({ during: { reads: 1 }, again: { reads: 2 }, sent: { text: "sent" }, requests: 2 });
  });

  test("a write that names the same key twice is admitted, and the next read of that key goes to the origin", async () => {
    const observed = await runAt(
      staged(
        (call, shown) =>
          Effect.gen(function* () {
            yield* call("conversation_show", { conversation: "c1" });
            const sent = yield* call("message_send", { text: "hello" });
            const next = yield* call("conversation_show", { conversation: "c1" });
            return { sent, next, requests: shown() };
          }),
        {},
        [...conversationOne, { entity: "conversation", key: () => "c1" }],
      ),
    );
    expect(observed).toEqual({ sent: { text: "sent" }, next: { reads: 2 }, requests: 2 });
  });

  test("an older answer whose fill is released after a newer one leaves the newer one in the mirror", async () => {
    const fill = pause();
    const observed = await runAt(
      staged(
        (call, shown) =>
          Effect.gen(function* () {
            const held = yield* Effect.forkChild(call("conversation_show", { conversation: "c1" }));
            yield* fill.reached;
            yield* advance(1_000);
            const newer = yield* call("conversation_show", { conversation: "c1" });
            yield* fill.open;
            const older = yield* Fiber.join(held);
            const next = yield* call("conversation_show", { conversation: "c1" });
            return { older, newer, next, requests: shown() };
          }),
        { beforeFill: [fill] },
      ),
    );
    expect(observed).toEqual({ older: { reads: 1 }, newer: { reads: 2 }, next: { reads: 2 }, requests: 2 });
  });

  test("two reads that overlap within one instant leave no answer, and the next read gets the newest value from the origin", async () => {
    const reply = pause();
    const observed = await runAt(
      staged(
        (call, shown) =>
          Effect.gen(function* () {
            const held = yield* Effect.forkChild(call("conversation_show", { conversation: "c1" }));
            yield* reply.reached;
            const second = yield* call("conversation_show", { conversation: "c1" });
            yield* reply.open;
            const first = yield* Fiber.join(held);
            const next = yield* call("conversation_show", { conversation: "c1" });
            return { first, second, next, requests: shown() };
          }),
        { afterShow: [reply] },
      ),
    );
    expect(observed).toEqual({ first: { reads: 1 }, second: { reads: 2 }, next: { reads: 3 }, requests: 3 });
  });

  test("a read that starts later and observes an older value leaves no answer, and the next read goes to the origin", async () => {
    const request = pause();
    const reply = pause();
    const observed = await runAt(
      staged(
        (call, shown) =>
          Effect.gen(function* () {
            const early = yield* Effect.forkChild(call("conversation_show", { conversation: "c1" }));
            yield* request.reached;
            yield* advance(1_000);
            const late = yield* Effect.forkChild(call("conversation_show", { conversation: "c1" }));
            yield* reply.reached;
            yield* request.open;
            const newer = yield* Fiber.join(early);
            yield* reply.open;
            const older = yield* Fiber.join(late);
            const next = yield* call("conversation_show", { conversation: "c1" });
            return { newer, older, next, requests: shown() };
          }),
        { beforeShow: [request], afterShow: [undefined, reply] },
      ),
    );
    expect(observed).toEqual({ newer: { reads: 2 }, older: { reads: 1 }, next: { reads: 3 }, requests: 3 });
  });

  test("an older fill released after two overlapping reads stays out of the mirror, and the next read goes to the origin", async () => {
    const fill = pause();
    const reply = pause();
    const observed = await runAt(
      staged(
        (call, shown) =>
          Effect.gen(function* () {
            const first = yield* Effect.forkChild(call("conversation_show", { conversation: "c1" }));
            yield* fill.reached;
            yield* advance(1_000);
            const second = yield* Effect.forkChild(call("conversation_show", { conversation: "c1" }));
            yield* reply.reached;
            yield* advance(1_000);
            const third = yield* call("conversation_show", { conversation: "c1" });
            yield* advance(1_000);
            yield* reply.open;
            const overlapping = yield* Fiber.join(second);
            yield* fill.open;
            const oldest = yield* Fiber.join(first);
            const next = yield* call("conversation_show", { conversation: "c1" });
            return { oldest, overlapping, third, next, requests: shown() };
          }),
        { beforeFill: [fill], afterShow: [undefined, reply] },
      ),
    );
    expect(observed).toEqual({ oldest: { reads: 1 }, overlapping: { reads: 2 }, third: { reads: 3 }, next: { reads: 4 }, requests: 4 });
  });

  test("a withheld answer covers both overlapping reads, and only a read that starts after both fills the mirror again", async () => {
    const reply = pause();
    const fill = pause();
    const observed = await runAt(
      staged(
        (call, shown) =>
          Effect.gen(function* () {
            const long = yield* Effect.forkChild(call("conversation_show", { conversation: "c1" }));
            yield* reply.reached;
            yield* advance(1_000);
            const short = yield* Effect.forkChild(call("conversation_show", { conversation: "c1" }));
            yield* fill.reached;
            yield* advance(1_000);
            yield* reply.open;
            yield* Fiber.join(long);
            yield* fill.open;
            yield* Fiber.join(short);
            const inside = yield* call("conversation_show", { conversation: "c1" });
            yield* advance(1);
            const after = yield* call("conversation_show", { conversation: "c1" });
            const hit = yield* call("conversation_show", { conversation: "c1" });
            return { inside, after, hit, requests: shown() };
          }),
        { afterShow: [reply], beforeFill: [fill] },
      ),
    );
    expect(observed).toEqual({ inside: { reads: 3 }, after: { reads: 4 }, hit: { reads: 4 }, requests: 4 });
  });

  test("an answer from before a write, released after the newer answer is stored, leaves the newer one in the mirror", async () => {
    const fill = pause();
    const observed = await runAt(
      staged(
        (call, shown) =>
          Effect.gen(function* () {
            const held = yield* Effect.forkChild(call("conversation_show", { conversation: "c1" }));
            yield* fill.reached;
            const sent = yield* call("message_send", { text: "hello" });
            const newer = yield* call("conversation_show", { conversation: "c1" });
            yield* fill.open;
            const older = yield* Fiber.join(held);
            const next = yield* call("conversation_show", { conversation: "c1" });
            return { older, sent, newer, next, requests: shown() };
          }),
        { beforeFill: [fill] },
      ),
    );
    expect(observed).toEqual({ older: { reads: 1 }, sent: { text: "sent" }, newer: { reads: 2 }, next: { reads: 2 }, requests: 2 });
  });

  test("a read whose value fails the tool's output codec is returned and not stored, and the next read goes to the origin", async () => {
    const strict: ReadBinding = { ...showBinding, output: Schema.Struct({ reads: Schema.String }) };
    const observed = await runAt(
      staged(
        (call, shown, { fills }) =>
          Effect.gen(function* () {
            const first = yield* call("conversation_show", { conversation: "c1" });
            const second = yield* call("conversation_show", { conversation: "c1" });
            return { first, second, requests: shown(), fills: fills() };
          }),
        {},
        conversationOne,
        strict,
      ),
    );
    expect(observed).toEqual({ first: { reads: 1 }, second: { reads: 2 }, requests: 2, fills: 0 });
  });

  test("a read whose value exceeds the row ceiling is refused as too large and not stored", async () => {
    const Rows = Schema.Struct({ items: Schema.Array(Schema.Number) });
    const rows = Array.from({ length: ceilings.rows + 1 }, (_, index) => index);
    const large: ReadBinding = { ...showBinding, output: Rows, task: { kind: "single", read: { request: requestOf("conversation.show"), decode: () => Effect.succeed({ items: rows }) } } };
    const observed = await runAt(
      staged(
        (call, shown, { fills }) =>
          Effect.gen(function* () {
            const first = yield* call("conversation_show", { conversation: "c1" });
            return { first, requests: shown(), fills: fills() };
          }),
        {},
        conversationOne,
        large,
      ),
    );
    expect(observed).toEqual({ first: "ResultTooLarge", requests: 1, fills: 0 });
  });

  test("a stored answer that fails the tool's output codec is a miss, and the origin's value replaces it", async () => {
    const observed = await runAt(
      staged((call, shown, { seed }) =>
        Effect.gen(function* () {
          yield* seed("c1", { reads: "stored" });
          yield* advance(1);
          const first = yield* call("conversation_show", { conversation: "c1" });
          const second = yield* call("conversation_show", { conversation: "c1" });
          return { first, second, requests: shown() };
        }),
      ),
    );
    expect(observed).toEqual({ first: { reads: 1 }, second: { reads: 1 }, requests: 1 });
  });

  test("a read whose grant is revoked while its request runs is refused and not stored, and after a new grant the next read goes to the origin", async () => {
    const held = pause();
    let current: Authorities = readWrite;
    const observed = await runAt(
      staged(
        (call, shown, { fills }) =>
          Effect.gen(function* () {
            const reading = yield* Effect.forkChild(call("conversation_show", { conversation: "c1" }));
            yield* held.reached;
            current = grantedFor({ message_send: "write" });
            yield* held.open;
            const revoked = yield* Fiber.join(reading);
            current = readWrite;
            const retry = yield* call("conversation_show", { conversation: "c1" });
            return { revoked, retry, requests: shown(), fills: fills() };
          }),
        { afterShow: [held] },
        conversationOne,
        showBinding,
        Effect.sync(() => current),
      ),
    );
    expect(observed).toEqual({ revoked: "GrantDenied", retry: { reads: 2 }, requests: 2, fills: 1 });
  });

  test("a read with no context subject returns an eligible mirror row with no claim, is SignedOut without one, and refuses an invalid input before the lookup", async () => {
    const signedOut: ReadBinding = { ...showBinding, signedOut: true, screen: (input): Result.Result<void, ToolResultError> => (Schema.is(Shown)(input) ? Result.succeed(undefined) : Result.fail<ToolResultError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "The input names no conversation." }] })) };
    const observed = await runAt(
      staged(
        (call, shown, { lookups, claims, seed }) =>
          Effect.gen(function* () {
            yield* seed("c1", { reads: 7 });
            const row = yield* call("conversation_show", { conversation: "c1" });
            const none = yield* call("conversation_show", { conversation: "c2" });
            const looked = lookups();
            const invalid = yield* call("conversation_show", { other: "c1" });
            return { row, none, invalid, lookups: { valid: looked, after: lookups() }, requests: shown(), claims: yield* claims };
          }),
        {},
        conversationOne,
        signedOut,
      ),
    );
    expect(observed).toEqual({ row: { reads: 7 }, none: "SignedOut", invalid: "InputInvalid", lookups: { valid: 2, after: 2 }, requests: 0, claims: 0 });
  });
});
