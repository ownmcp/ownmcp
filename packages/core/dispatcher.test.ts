import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorMeta, toToolResult } from "@ownmcp/contracts/errors";
import { Deferred, Effect, Fiber, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import type { Authorities } from "./attempt.ts";
import { type Allowance, type Bindings, ceilings, type Dispatcher, makeDispatcher, type ReadBinding } from "./dispatcher.ts";
import { type Executor, type ExecutorFailure, OriginDenied, Redirected, SessionExecutor, type SessionReply, UpstreamChanged } from "./executor.ts";
import { identityOf } from "./identity.ts";
import type { Journal } from "./journal.ts";
import { fixture, granted, jsonRole, keys, requestOf, send, session, site, writeBinding } from "./test/dispatch.ts";
import { budgetOf, runAt, withJournal } from "./test/journal-store.ts";
import { type Answer, makeOrigin, ok, type Sent } from "./test/origin.ts";
import type { ReadTool, ToolDefinition } from "./tool.ts";

type Json = Schema.Json;

const parseList = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Json)));

const list = { name: "conversation_list", description: "Lists conversations.", input: Schema.Struct({}), output: Schema.Struct({}), annotations: { readOnlyHint: true } } as const satisfies ReadTool;
const read = { name: "conversation_read", description: "Reads a conversation.", input: Schema.Struct({}), output: Schema.Struct({}), annotations: { readOnlyHint: true } } as const satisfies ReadTool;

type Tools = typeof send | typeof list | typeof read;

type Holds<T extends true> = T;
type Fits<B, T extends ToolDefinition> = [B] extends [Bindings<T>] ? true : false;
type Blocked<T> = [T] extends [Effect.Effect<SessionReply, ExecutorFailure, never>] ? false : true;

export type AWriteToolWithoutBindingIsRefused = Holds<Fits<Record<never, never>, typeof send> extends false ? true : false>;
export type AReadToolWithoutBindingKeepsItsHandler = Holds<Fits<Record<never, never>, typeof list>>;
export type ASessionWriteOutsideTheHandoffFailsTheTypeCheck = Holds<Blocked<ReturnType<Executor["write"]>>>;

const readBinding = (allowance: Allowance): ReadBinding => ({ operation: "conversation.read", origin: fixture, class: "read", route: "read", weight: 1, allowance, task: { kind: "single", read: jsonRole("conversation.read") } });

const listBinding = (allowance: Allowance): ReadBinding => ({
  operation: "conversation.list",
  origin: fixture,
  class: "read",
  route: "read",
  weight: 1,
  allowance,
  task: {
    kind: "listThenDetail",
    list: { request: requestOf("conversation.list"), decode: (reply) => Effect.mapError(parseList(reply.body), () => new UpstreamChanged({ operation: "conversation.list" })) },
    detail: jsonRole("conversation.read"),
    cap: 20,
  },
});

const throttled = (headers: Readonly<Record<string, string>>, body = ""): SessionReply => ({ status: 429, headers, body });

interface Allowances {
  readonly send?: Allowance;
  readonly list?: Allowance;
  readonly read?: Allowance;
}

interface Stage {
  readonly call: (tool: Tools["name"], input: Json) => Effect.Effect<Called>;
  readonly origin: ReturnType<typeof makeOrigin>;
  readonly journal: Journal;
}

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-dispatcher-test-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

type Called = { readonly result: Json } | { readonly error: unknown };

const dispatcherOf = (journal: Journal, executor: Executor, allowances: Allowances = {}, current: Authorities = granted) =>
  makeDispatcher<Tools>(
    journal,
    budgetOf(),
    {
      message_send: { ...writeBinding, allowance: allowances.send ?? writeBinding.allowance },
      conversation_list: listBinding(allowances.list ?? { invocation: 4, roles: { "conversation.list": 1, "conversation.read": 3 } }),
      conversation_read: readBinding(allowances.read ?? { invocation: 1, roles: { "conversation.read": 1 } }),
    },
    { ...session, authorities: Effect.succeed(current) },
  ).pipe(Effect.provideService(SessionExecutor, executor), Effect.provide(Digest.layerWebCrypto));

const callOf =
  (dispatcher: Dispatcher) =>
  (tool: Tools["name"], input: Json): Effect.Effect<Called> =>
    Effect.map(Effect.result(dispatcher.dispatch({ tool, input })), (result) => (Result.isSuccess(result) ? { result: result.success } : { error: toToolResult(result.failure)._meta[errorMeta] }));

const staged = <A, E>(answer: (sent: Sent) => Answer, use: (stage: Stage) => Effect.Effect<A, E>, allowances: Allowances = {}, current: Authorities = granted) =>
  scratch((file) =>
    runAt(
      withJournal(
        file,
        (journal) =>
          Effect.gen(function* () {
            const origin = makeOrigin(answer);
            const dispatcher = yield* dispatcherOf(journal, origin.executor, allowances, current);
            return yield* use({ call: callOf(dispatcher), origin, journal });
          }),
        { generation: "fresh" },
      ),
    ),
  );

const pausing = (inner: Executor) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const opened = yield* Deferred.make<void>();
    let lives = 0;
    const executor: Executor = {
      prepare: inner.prepare,
      read: (request) =>
        Effect.suspend(() => {
          if (request.operation !== "conversation.live") return inner.read(request);
          lives += 1;
          return lives === 1 ? Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened)), inner.read(request)) : inner.read(request);
        }),
      write: inner.write,
    };
    return { executor, reached: Deferred.await(reached), open: Deferred.succeed(opened, undefined) };
  });

const cooldown = (until: string) => ({ error: { class: "Cooldown", code: "cooldown", nextAction: { kind: "wait_until", until, untilOrigin: "provider" } } });
const tooLarge = { error: { class: "ResultTooLarge", code: "result_too_large", nextAction: { kind: "correct_input" } } };
const unknownOutcome = { error: { class: "OutcomeUnknown", code: "outcome_unknown", nextAction: { kind: "check_outcome" } } };

const denied = { error: { class: "GrantDenied", code: "grant_denied", nextAction: { kind: "ask_the_user" } } };

const resumed = (current: Authorities) =>
  staged(
    site(),
    ({ call, origin, journal }) =>
      Effect.gen(function* () {
        const identity = yield* identityOf({ text: "hello" }).pipe(Effect.provide(Digest.layerWebCrypto));
        yield* Effect.orDie(
          journal.admit(budgetOf(), { ...session, operation: "message.send", effect: "write", origin: fixture, class: "message", route: "send", weight: 1, requests: 3, identity, intent: "intent-1" }),
        );
        const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
        const claims = yield* Effect.orDie(journal.claims);
        return { outcome, sent: origin.sent().length, mutations: origin.mutations(), states: claims.map(({ state }) => state) };
      }),
    {},
    current,
  );

describe("the dispatcher over the journal and the session executor", () => {
  test("an intent id reused with other content is refused and sends no second write", async () => {
    const observed = await staged(site(), ({ call, origin }) =>
      Effect.gen(function* () {
        const first = yield* call("message_send", { text: "hello", intentId: "intent-1" });
        const second = yield* call("message_send", { text: "bye", intentId: "intent-1" });
        return { first, second, mutations: origin.mutations() };
      }),
    );
    expect(observed).toEqual({
      first: { result: { text: "sent" } },
      second: { error: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: [] } } },
      mutations: 1,
    });
  });

  test("the controls stay outside the identity, so equal content with and without an intent id is one write", async () => {
    const observed = await staged(site(), ({ call, origin, journal }) =>
      Effect.gen(function* () {
        yield* call("message_send", { text: "hello", intentId: "intent-1" });
        const second = yield* call("message_send", { text: "hello" });
        const [first] = yield* Effect.orDie(journal.claims);
        return { second, first: first?.id ?? "", mutations: origin.mutations() };
      }),
    );
    expect(observed).toEqual({ second: { result: { duplicateOf: observed.first, outcome: "committed" } }, first: observed.first, mutations: 1 });
  });

  test("an intent id reaches the journal unchanged", async () => {
    const intentId = " Ä-1 台北 ";
    const observed = await staged(site(), ({ call, journal }) =>
      Effect.gen(function* () {
        yield* call("message_send", { text: "hello", intentId });
        const [claim] = yield* Effect.orDie(journal.claims);
        const identity = yield* identityOf({ text: "hello" }).pipe(Effect.provide(Digest.layerWebCrypto));
        const entry = yield* Effect.orDie(
          journal.admit(budgetOf(), { ...session, operation: "message.send", effect: "write", origin: fixture, class: "message", route: "send", weight: 1, requests: 3, identity, intent: intentId }),
        );
        return { tag: entry._tag, same: entry.claim.id === claim?.id };
      }),
    );
    expect(observed).toEqual({ tag: "Duplicate", same: true });
  });

  test("a 429 with delay seconds, an IMF date or an RFC 850 date stores the cooldown, and the next call waits without a request", async () => {
    const forms = [
      ["120", "2026-12-10T09:02:00.000Z"],
      ["Thu, 10 Dec 2026 09:10:00 GMT", "2026-12-10T09:10:00.000Z"],
      ["Thursday, 10-Dec-26 09:05:00 GMT", "2026-12-10T09:05:00.000Z"],
    ] as const;
    const observed = await Promise.all(
      forms.map(([header]) =>
        staged(
          site(() => throttled({ "retry-after": header })),
          ({ call, origin }) =>
            Effect.gen(function* () {
              const first = yield* call("conversation_read", {});
              const second = yield* call("conversation_read", {});
              return { first, second, sent: origin.sent().length };
            }),
        ),
      ),
    );
    expect(observed).toEqual(forms.map(([, until]) => ({ first: cooldown(until), second: cooldown(until), sent: 1 })));
  });

  test("a throttled write with proof of zero effect is rejected, and without proof its outcome stays unknown", async () => {
    const observed = await Promise.all(
      [{ "retry-after": "120", "x-effect": "none" }, { "retry-after": "120" }].map((headers) =>
        staged(
          site(({ effect }) => (effect === "write" ? throttled(headers) : undefined)),
          ({ call, origin, journal }) =>
            Effect.gen(function* () {
              const result = yield* call("message_send", { text: "hello" });
              const claims = yield* Effect.orDie(journal.claims);
              return { result, outcomes: claims.map(({ outcome }) => outcome), mutations: origin.mutations() };
            }),
        ),
      ),
    );
    expect(observed).toEqual([
      { result: cooldown("2026-12-10T09:02:00.000Z"), outcomes: ["rejected"], mutations: 1 },
      { result: unknownOutcome, outcomes: ["maybe_committed"], mutations: 1 },
    ]);
  });

  test("a redirected write stays maybe committed and returns Redirected, and a write the page refuses for its origin is rejected", async () => {
    const observed = await Promise.all(
      [new Redirected({ operation: "message.send" }), new OriginDenied({ operation: "message.send" })].map((failure) =>
        staged(
          site(({ effect }) => (effect === "write" ? failure : undefined)),
          ({ call, origin, journal }) =>
            Effect.gen(function* () {
              const result = yield* call("message_send", { text: "hello" });
              const again = yield* call("message_send", { text: "hello" });
              const claims = yield* Effect.orDie(journal.claims);
              return { result, again, outcomes: claims.map(({ outcome }) => outcome), mutations: origin.mutations() };
            }),
        ),
      ),
    );
    const redirected = { error: { class: "Redirected", code: "redirected", nextAction: { kind: "repair_integration" } } };
    const denied = { error: { class: "OriginDenied", code: "origin_denied", nextAction: { kind: "repair_integration" } } };
    expect(observed).toEqual([
      { result: redirected, again: unknownOutcome, outcomes: ["maybe_committed"], mutations: 1 },
      { result: denied, again: denied, outcomes: ["rejected", "rejected"], mutations: 2 },
    ]);
  });

  test("a balance exhausted mid-stream stops at the ceiling and sends nothing past it", async () => {
    const run = (allowance: Allowance, length: number) =>
      staged(
        site(({ request }) => (request.operation === "conversation.list" ? ok(keys(length)) : undefined)),
        ({ call, origin }) => Effect.map(call("conversation_list", {}), (outcome) => ({ outcome, sent: origin.sent().length })),
        { list: allowance },
      );
    const observed = await Promise.all([
      run({ invocation: 4, roles: { "conversation.list": 1, "conversation.read": 10 } }, 5),
      run({ invocation: 10, roles: { "conversation.list": 1, "conversation.read": 2 } }, 5),
      run({ invocation: 4, roles: { "conversation.list": 1, "conversation.read": 3 } }, 3),
    ]);
    expect(observed).toEqual([
      { outcome: tooLarge, sent: 4 },
      { outcome: tooLarge, sent: 3 },
      { outcome: { result: [{ id: "c" }, { id: "c" }, { id: "c" }] }, sent: 4 },
    ]);
  });

  test("a write whose roles cannot all send within their allowance asks the user, with no reset, claim or request", async () => {
    const run = (allowance: Allowance) =>
      staged(site(), ({ call, origin, journal }) =>
        Effect.gen(function* () {
          const outcome = yield* call("message_send", { text: "hello" });
          return { outcome, sent: origin.sent().length, claims: (yield* Effect.orDie(journal.claims)).length };
        }),
        { send: allowance },
      );
    const limited = { error: { class: "RateLimited", code: "rate_limited", nextAction: { kind: "ask_the_user" } } };
    const observed = await Promise.all([
      run({ invocation: 3, roles: { "conversation.live": 1, "csrf.token": 1, "message.send": 0 } }),
      run({ invocation: 2, roles: { "conversation.live": 1, "csrf.token": 1, "message.send": 1 } }),
      run({ invocation: 3, roles: { "conversation.live": 1, "csrf.token": 1, "message.send": 1 } }),
    ]);
    expect(observed).toEqual([
      { outcome: limited, sent: 0, claims: 0 },
      { outcome: limited, sent: 0, claims: 0 },
      { outcome: { result: { text: "sent" } }, sent: 3, claims: 1 },
    ]);
  });

  test("a resumed claim dispatches once while the caller's grant and account are unchanged", async () => {
    expect(await resumed(granted)).toEqual({ outcome: { result: { text: "sent" } }, sent: 3, mutations: 1, states: ["settled"] });
  });

  test("a resumed claim after the grant was withdrawn is refused, sends nothing and stays claimed", async () => {
    expect(await resumed({ ...granted, grant: { ...granted.grant, tools: { kind: "allExcept", names: ["message_send"] } } })).toEqual({ outcome: denied, sent: 0, mutations: 0, states: ["claimed"] });
  });

  test("a resumed claim whose account changed owner is refused, sends nothing and stays claimed", async () => {
    expect(await resumed({ ...granted, accounts: [{ account: "account-b", integration: "fixture" }] })).toEqual({ outcome: denied, sent: 0, mutations: 0, states: ["claimed"] });
  });

  test("a reply body at the byte ceiling passes and one byte more is too large", async () => {
    const run = (bytes: number) =>
      staged(
        site(() => ok(JSON.stringify("x".repeat(bytes - 2)))),
        ({ call }) => Effect.map(call("conversation_read", {}), (outcome) => ("result" in outcome && typeof outcome.result === "string" ? outcome.result.length + 2 : outcome)),
      );
    expect(await Promise.all([run(ceilings.bodyBytes), run(ceilings.bodyBytes + 1)])).toEqual([ceilings.bodyBytes, tooLarge]);
  });

  test("a result of 5,000 rows passes and 5,001 rows are too large", async () => {
    const run = (rows: number) =>
      staged(
        site(() => ok(JSON.stringify(Array.from({ length: rows }, () => 0)))),
        ({ call }) => Effect.map(call("conversation_read", {}), (outcome) => ("result" in outcome && Array.isArray(outcome.result) ? outcome.result.length : outcome)),
      );
    expect(await Promise.all([run(ceilings.rows), run(ceilings.rows + 1)])).toEqual([ceilings.rows, tooLarge]);
  });

  test("details that add up to the result byte ceiling pass and one byte more is too large", async () => {
    const first = 600_000;
    const run = (bytes: number) =>
      staged(
        site(({ request }) => {
          if (request.operation === "conversation.list") return ok(keys(2));
          if (request.operation !== "conversation.read") return undefined;
          const length = request.url.endsWith(encodeURIComponent(JSON.stringify("c0"))) ? first : bytes - first - 7;
          return ok(JSON.stringify("x".repeat(length)));
        }),
        ({ call }) => Effect.map(call("conversation_list", {}), (outcome) => ("result" in outcome ? new TextEncoder().encode(JSON.stringify(outcome.result)).length : outcome)),
      );
    expect(await Promise.all([run(ceilings.resultBytes), run(ceilings.resultBytes + 1)])).toEqual([ceilings.resultBytes, tooLarge]);
  });

  test("a throttled reply above the body ceiling still stores its cooldown, so the next read sends nothing and a write keeps its evidence", async () => {
    const huge = "x".repeat(ceilings.bodyBytes + 1);
    const until = "2026-12-10T09:02:00.000Z";
    const reads = await staged(
      site(() => throttled({ "retry-after": "120" }, huge)),
      ({ call, origin }) => Effect.map(Effect.all([call("conversation_read", {}), call("conversation_read", {})]), (calls) => ({ calls, sent: origin.sent().length })),
    );
    const writes = await Promise.all(
      [{ "retry-after": "120", "x-effect": "none" }, { "retry-after": "120" }].map((headers) =>
        staged(
          site(({ effect }) => (effect === "write" ? throttled(headers, huge) : undefined)),
          ({ call, origin, journal }) =>
            Effect.gen(function* () {
              const first = yield* call("message_send", { text: "hello" });
              const next = yield* call("message_send", { text: "other" });
              const claims = yield* Effect.orDie(journal.claims);
              return { first, next, outcomes: claims.map(({ outcome }) => outcome), sent: origin.sent().length };
            }),
        ),
      ),
    );
    expect({ reads, writes }).toEqual({
      reads: { calls: [cooldown(until), cooldown(until)], sent: 1 },
      writes: [
        { first: cooldown(until), next: cooldown(until), outcomes: ["rejected"], sent: 3 },
        { first: unknownOutcome, next: cooldown(until), outcomes: ["maybe_committed"], sent: 3 },
      ],
    });
  });

  test("a write proved unsent after a live read keeps that request charged and in the history, and releases the rest", async () => {
    const observed = await staged(
      site(({ request }) => (request.operation === "conversation.live" ? ok("c2") : undefined)),
      ({ call, origin, journal }) =>
        Effect.gen(function* () {
          const outcome = yield* call("message_send", { text: "hello" });
          const balances = yield* Effect.orDie(journal.balances(session.account, budgetOf(), { class: "message", route: "send" }));
          const history = yield* Effect.orDie(journal.extract(session.account));
          const claims = yield* Effect.orDie(journal.claims);
          return { outcome, sent: origin.sent().length, spent: { class: balances.class.spent, route: balances.route.spent, day: balances.day.spent }, history: history.map(({ requests }) => requests), claims: claims.map(({ state, outcome }) => [state, outcome]) };
        }),
    );
    expect(observed).toMatchObject({ outcome: { error: { class: "UpstreamChanged" } }, sent: 1, spent: { class: 0, route: 1, day: 1 }, history: [1], claims: [["released", "not_sent"]] });
  });

  test("a retry of a write another call still holds sends nothing and reports an unknown outcome, and a lost marker race returns the receipt", async () => {
    const observed = await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const origin = makeOrigin(site());
              const held = yield* pausing(origin.executor);
              const one = callOf(yield* dispatcherOf(journal, held.executor));
              const first = yield* Effect.forkChild(one("message_send", { text: "hello", intentId: "i" }));
              yield* held.reached;
              const retry = yield* one("message_send", { text: "hello", intentId: "i" });
              yield* held.open;
              const same = { first: yield* Fiber.join(first), retry, sent: origin.sent().length };
              const earlier = (yield* Effect.orDie(journal.claims)).map(({ id }) => id);
              const racing = yield* pausing(origin.executor);
              const slow = callOf(yield* dispatcherOf(journal, racing.executor));
              const fast = callOf(yield* dispatcherOf(journal, origin.executor));
              const lost = yield* Effect.forkChild(slow("message_send", { text: "hello", intentId: "j" }));
              yield* racing.reached;
              const won = yield* fast("message_send", { text: "hello", intentId: "j" });
              yield* racing.open;
              const result = yield* Fiber.join(lost);
              const claim = (yield* Effect.orDie(journal.claims)).find(({ id }) => !earlier.includes(id));
              return { same, other: { lost: result, won, claim: claim?.id ?? "" }, mutations: origin.mutations() };
            }),
          { generation: "fresh" },
        ),
      ),
    );
    expect(observed).toEqual({
      same: { first: { result: { text: "sent" } }, retry: unknownOutcome, sent: 3 },
      other: { lost: { result: { duplicateOf: observed.other.claim, outcome: "committed" } }, won: { result: { text: "sent" } }, claim: observed.other.claim },
      mutations: 2,
    });
  });
});
