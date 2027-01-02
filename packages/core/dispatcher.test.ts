import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorMeta, toToolResult, type ToolResult, type ToolResultError } from "@ownmcp.dev/contracts/errors";
import { Cause, Clock, DateTime, Deferred, Duration, Effect, Exit, Fiber, Layer, Logger, Option, Result, Schema, type Scope } from "effect";
import { Digest } from "effect/crypto";
import { Reactivity } from "effect/reactivity";
import { SqlError } from "effect/sql";
import { TestClock } from "effect/testing";
import { type Allowance, type Bindings, ceilings, type ActionReceipt, type AuthorAction, type AuthorChain, type CaptureDisposition, type Dispatcher, type Limits, makeDispatcher, openSchedule, type ReadBinding, type Session, type Settlement, settingsOf, type WhileOpen, type WriteBinding } from "./dispatcher.ts";
import { AccountMarked, AccountPaused, CeilingReached, CommittedUnreadable, ConnectionReplaced, type Executor, type ExecutorFailure, ExecutorLease, fixedLease, type LeaseCheck, type LeaseFailure, OriginDenied, ProofFailed, Redirected, Rejected, RecipeWithdrawn, ReplyLost, RequestTooLarge, SessionChanged, type SessionReply, type SessionRequest, SessionUnavailable, Throttled, UpstreamChanged } from "./executor.ts";
import { type Journal as AttemptJournal, type Authorities, readAttempt, recordOf } from "./attempt.ts";
import { owner, principalOf, profileOf, scopeOf } from "./grant.ts";
import { identityOf } from "./identity.ts";
import { Carrier } from "../mirror/carrier.ts";
import { open } from "../mirror/store.ts";
import { type Admission, Admitted, type Budgets, type ClaimState, type CoolingDown, historySpan, type Journal, journalMigrations, makeJournal, type Outcome } from "./journal.ts";
import { author, authorRights, chainOf, click, makeRunner, withStore } from "./test/author-chain.ts";
import { always, fencedBy, fixture, granted, jsonRole, keys, limitsOf, requestOf, send, session, site, writeBinding } from "./test/dispatch.ts";
import { MirrorAnswers } from "./mirror-answers.ts";
import { layerZones, type Schedule } from "./schedule.ts";
import type { TimeZone } from "./time.ts";
import { periodWindow } from "./windows.ts";
import { advance, budgetOf, carrier, day, hour, journalKey, runAt, sealed, start, withJournal, withSql } from "./test/journal-store.ts";
import { type Answer, makeOrigin, ok, type Sent } from "./test/origin.ts";
import type { ReadTool, ToolDefinition } from "./tool.ts";
import type { RoleSummary, ToolSummary } from "@ownmcp.dev/format/summary";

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

type WriteReplyFailure = Effect.Error<ReturnType<WriteBinding["task"]["write"]["decode"]>>;

export type AWriteReplyCannotEndAsStoppedBeforeTheSite = Holds<[Extract<WriteReplyFailure, OriginDenied | RequestTooLarge | SessionUnavailable | AccountPaused | ConnectionReplaced | AccountMarked | CoolingDown | ProofFailed>] extends [never] ? true : false>;

type Bound<T> = [T] extends [Session] ? true : false;

export type ASessionWithAPlainStringScopeFailsTheTypeCheck = Holds<Bound<Omit<Session, "scope"> & { readonly scope: "profile-1" }> extends false ? true : false>;
export type ASessionWithTheScopeOfAPrincipalIsAccepted = Holds<Bound<typeof session>>;

const readBinding = (allowance: Allowance): ReadBinding => ({ output: read.output, operation: "conversation.read", origin: fixture, class: "read", route: "read", weight: 1, allowance, task: { kind: "single", read: jsonRole("conversation.read") } });

const listRole = { request: requestOf("conversation.list"), decode: (reply: SessionReply) => Effect.mapError(parseList(reply.body), () => new UpstreamChanged({ operation: "conversation.list" })) };

const listBinding = (allowance: Allowance): ReadBinding => ({
  output: list.output,
  operation: "conversation.list",
  origin: fixture,
  class: "read",
  route: "read",
  weight: 1,
  allowance,
  task: { kind: "listThenDetail", list: listRole, detail: jsonRole("conversation.read"), cap: 20 },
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

const dispatcherOf = (
  journal: Journal,
  executor: Executor,
  allowances: Allowances = {},
  bound: Session & { readonly zone?: TimeZone } = session,
  limits: Limits = limitsOf(),
  schedule: Effect.Effect<Schedule> = always,
  lease: ExecutorLease["Service"] = fixedLease(executor),
) =>
  makeDispatcher<Tools>(
    journal,
    settingsOf(limits, schedule, bound.zone),
    {
      message_send: { ...writeBinding, allowance: allowances.send ?? writeBinding.allowance },
      conversation_list: listBinding(allowances.list ?? { invocation: 4, roles: { "conversation.list": 1, "conversation.read": 3 } }),
      conversation_read: readBinding(allowances.read ?? { invocation: 1, roles: { "conversation.read": 1 } }),
    },
    bound,
  ).pipe(Effect.provideService(ExecutorLease, lease), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)));

const callOf =
  (dispatcher: Dispatcher) =>
  (tool: Tools["name"], input: Json): Effect.Effect<Called> =>
    Effect.map(Effect.result(Effect.map(dispatcher.dispatch({ tool, input }), ({ value }) => value)), (result) => (Result.isSuccess(result) ? { result: result.success } : { error: toToolResult(result.failure)._meta[errorMeta] }));

const sending = (journal: Journal, executor: Executor, decode: WriteBinding["task"]["write"]["decode"], bound: Session = session, output: WriteBinding["output"] = send.output) =>
  makeDispatcher<typeof send>(journal, settingsOf(limitsOf(), always), { message_send: { ...writeBinding, output, task: { ...writeBinding.task, write: { ...writeBinding.task.write, decode } } } }, bound).pipe(
    Effect.map((dispatcher) => (input: Json) => callOf(dispatcher)("message_send", input)),
    Effect.provideService(ExecutorLease, fixedLease(executor)),
    Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
  );

const staged = <A, E>(answer: (sent: Sent) => Answer, use: (stage: Stage) => Effect.Effect<A, E>, allowances: Allowances = {}, bound: Session = session) =>
  scratch((file) =>
    runAt(
      withJournal(
        file,
        (journal) =>
          Effect.gen(function* () {
            const origin = makeOrigin(answer);
            const dispatcher = yield* dispatcherOf(journal, origin.executor, allowances, bound);
            return yield* use({ call: callOf(dispatcher), origin, journal });
          }),
        { generation: "fresh" },
      ),
    ),
  );

const pausing = (inner: Executor, operation = "conversation.live", delivered = false) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const opened = yield* Deferred.make<void>();
    let seen = 0;
    const waits = Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened));
    const paused =
      <R>(send: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure, R>) =>
      (request: SessionRequest) =>
        Effect.suspend(() => {
          if (request.operation !== operation) return send(request);
          seen += 1;
          if (seen !== 1) return send(request);
          return delivered ? Effect.tap(send(request), () => waits) : Effect.andThen(waits, send(request));
        });
    const executor: Executor = { prepare: inner.prepare, read: paused(inner.read), write: paused(inner.write) };
    return { executor, reached: Deferred.await(reached), open: Deferred.succeed(opened, undefined) };
  });

const counted = budgetOf({ classWindow: periodWindow("utcDay") });

const ledger = (journal: Journal, names: { readonly class: string; readonly route: string }) =>
  Effect.orDie(
    Effect.gen(function* () {
      const balances = yield* journal.balances(session.account, counted, names);
      const history = yield* journal.extract(session.account);
      const claims = yield* journal.claims;
      return {
        spent: { class: balances.class.spent, route: balances.route.spent, day: balances.day.spent },
        history: history.map(({ requests }) => requests),
        claims: claims.map(({ state, outcome }) => [state, outcome]),
      };
    }),
  );

const sends = { class: "message", route: "send" } as const;

const crossingAdmission = (real: Journal) => {
  let armed = false;
  const arm = Effect.sync(() => {
    armed = true;
  });
  const crossed =
    <G>(opened: (now: number) => Effect.Effect<void, G>) =>
    (now: number) =>
      Effect.suspend(() => {
        const passes = armed;
        armed = false;
        return Effect.andThen(passes ? advance(1) : Effect.void, opened(now));
      });
  const journal: Journal = {
    ...real,
    admit: <G = never>(budget: Budgets, admission: Admission, opened: (now: number) => Effect.Effect<void, G> = () => Effect.void) => real.admit(budget, admission, crossed(opened)),
    resume: <G = never>(claim: string, budget: Budgets, requests: number, opened: (now: number) => Effect.Effect<void, G> = () => Effect.void) => real.resume(claim, budget, requests, crossed(opened)),
  };
  return { arm, journal };
};

const tagOf = (defect: unknown) => (typeof defect === "object" && defect !== null && "_tag" in defect ? String(defect._tag) : String(defect));

const fresh = <A, E>(use: (journal: Journal) => Effect.Effect<A, E, Scope.Scope>) => scratch((file) => runAt(withJournal(file, use, { generation: "fresh" })));

const storedHistory = (file: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open({ path: file, key: journalKey, identity: "dispatch", generation: "retained", migrations: journalMigrations });
      return (yield* sql<{ readonly at: number }>`SELECT at FROM history ORDER BY id`).map(({ at }) => at);
    }),
  ).pipe(Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer));

const cooldown = (until: string) => ({ error: { class: "Cooldown", code: "cooldown", nextAction: { kind: "wait_until", until, untilOrigin: "provider" } } });
const throttledWrite = (until: string) => ({ error: { class: "Cooldown", code: "cooldown", nextAction: { kind: "ask_before_new_attempt", after: until } } });
const tooLarge = { error: { class: "ResultTooLarge", code: "result_too_large", nextAction: { kind: "correct_input" } } };
const unknownOutcome = { error: { class: "OutcomeUnknown", code: "outcome_unknown", nextAction: { kind: "check_outcome" } } };
const denied = { error: { class: "GrantDenied", code: "grant_denied", nextAction: { kind: "ask_the_user" } } };
const noAnswer = { error: { class: "NetworkUnavailable", code: "network_unavailable", nextAction: { kind: "call_again" } } };

const resumedUnder = (current: Authorities) => {
  let live: Authorities = granted;
  return staged(
    site(),
    ({ call, origin, journal }) =>
      Effect.gen(function* () {
        const identity = yield* identityOf({ text: "hello" }).pipe(Effect.provide(Digest.layerWebCrypto));
        yield* Effect.orDie(
          journal.admit(counted, { ...session, tool: "message_send", operation: "message.send", effect: "write", origin: fixture, class: "message", route: "send", weight: 1, requests: 3, identity, intent: "intent-1" }),
        );
        yield* advance(day);
        live = current;
        const before = yield* ledger(journal, sends);
        const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
        const after = yield* ledger(journal, sends);
        return { outcome, sent: origin.sent().length, mutations: origin.mutations(), claims: after.claims, untouched: JSON.stringify(after) === JSON.stringify(before) };
      }),
    {},
    { ...session, authorities: fencedBy(Effect.sync(() => live)) },
  );
};

const revoked: Authorities = { ...granted, tools: [] };

const claimsOf = (journal: Journal) => Effect.map(Effect.orDie(journal.claims), (claims) => claims.map(({ state, outcome }) => [state, outcome]));

const revoking = (revokeAt: (sent: Sent) => boolean, answer: (sent: Sent) => Answer = site()) => {
  let live: Authorities = granted;
  return {
    answer: (sent: Sent) => {
      const reply = answer(sent);
      if (revokeAt(sent)) live = revoked;
      return reply;
    },
    bound: { ...session, authorities: fencedBy(Effect.sync(() => live)) },
    revoke: Effect.sync(() => {
      live = revoked;
    }),
  };
};

describe("the current authority at the four points of a dispatch", () => {
  test("D1: a grant revoked between two writes refuses the replay of the first, a second write and a read", async () => {
    const { answer, bound, revoke } = revoking(() => false);
    const observed = await staged(
      answer,
      ({ call, origin, journal }) =>
        Effect.gen(function* () {
          const first = yield* call("message_send", { text: "hello", intentId: "intent-1" });
          yield* revoke;
          const replay = yield* call("message_send", { text: "hello", intentId: "intent-1" });
          const second = yield* call("message_send", { text: "bye", intentId: "intent-2" });
          const reading = yield* call("conversation_read", {});
          return { first, replay, second, reading, mutations: origin.mutations(), claims: yield* claimsOf(journal) };
        }),
      {},
      bound,
    );
    expect(observed).toEqual({ first: { result: { text: "sent" } }, replay: denied, second: denied, reading: denied, mutations: 1, claims: [["settled", "committed"]] });
  });

  test("D2: a grant revoked in the reply of the token read stops the write before its marker and releases the claim as not sent", async () => {
    const { answer, bound } = revoking(({ request }) => request.operation === "csrf.token");
    const observed = await staged(
      answer,
      ({ call, origin, journal }) =>
        Effect.gen(function* () {
          const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
          return { outcome, operations: origin.sent().map(({ request }) => request.operation), mutations: origin.mutations(), claims: yield* claimsOf(journal) };
        }),
      {},
      bound,
    );
    expect(observed).toEqual({ outcome: denied, operations: ["conversation.live", "csrf.token"], mutations: 0, claims: [["released", "not_sent"]] });
  });

  test.each([
    ["conversation_read", {}, "conversation.read"],
    ["message_send", { text: "hello" }, "csrf.token"],
  ] as const)("a sign-out or a check that %s finds names the account, and a grant revoked in the same reply hides it", async (tool, input, operation) => {
    const found = (error: "SignedOut" | "AccountCheckpoint", revokes: boolean) => {
      const { answer, bound } = revoking(
        ({ request }) => revokes && request.operation === operation,
        site(({ request }) => (request.operation === operation ? new ProofFailed({ failure: new Rejected({ operation: "session", error }) }) : undefined)),
      );
      return fresh((journal) =>
        Effect.gen(function* () {
          const dispatcher = yield* dispatcherOf(journal, makeOrigin(answer).executor, {}, bound);
          return yield* Effect.flip(dispatcher.dispatch({ tool, input }));
        }),
      );
    };
    expect([await found("SignedOut", false), await found("AccountCheckpoint", false), await found("SignedOut", true), await found("AccountCheckpoint", true)]).toEqual([
      { _tag: "SignedOut", account: session.account },
      { _tag: "AccountCheckpoint", account: session.account },
      { _tag: "GrantDenied" },
      { _tag: "GrantDenied" },
    ]);
  });

  test("D3: a grant revoked in the reply of the write keeps the settlement, withholds the result and answers that the outcome is unknown", async () => {
    const { answer, bound } = revoking(({ effect }) => effect === "write");
    const observed = await staged(
      answer,
      ({ call, origin, journal }) =>
        Effect.gen(function* () {
          const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
          return { outcome, mutations: origin.mutations(), claims: yield* claimsOf(journal) };
        }),
      {},
      bound,
    );
    expect(observed).toEqual({ outcome: unknownOutcome, mutations: 1, claims: [["settled", "committed"]] });
  });

  test("an account that leaves in the reply gives a write its result as long as the grant covers it, and withholds that of a read", async () => {
    const leaving = (left: Authorities, tool: Tools["name"], input: Json) => {
      const { answer, bound } = revoking(({ effect }) => tool === "conversation_read" || effect === "write");
      return staged(answer, ({ call }) => call(tool, input), {}, { ...bound, afterSend: fencedBy(Effect.succeed(left)) });
    };
    const written = { text: "hello", intentId: "intent-1" };
    expect([await leaving(granted, "message_send", written), await leaving(revoked, "message_send", written), await leaving(granted, "conversation_read", {})]).toEqual([{ result: { text: "sent" } }, unknownOutcome, denied]);
  });

  test("D4: the owner writes in the owner scope with no grant", async () => {
    const owned: Authorities = { principal: owner, accounts: granted.accounts, tools: granted.tools };
    const observed = await staged(
      site(),
      ({ call, journal }) =>
        Effect.gen(function* () {
          const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
          return { outcome, scopes: (yield* Effect.orDie(journal.claims)).map(({ scope }) => scope) };
        }),
      {},
      { ...session, scope: scopeOf(owner), authorities: fencedBy(Effect.succeed(owned)) },
    );
    expect(observed).toEqual({ outcome: { result: { text: "sent" } }, scopes: ["local-user/local"] });
  });

  test("D5: a grant revoked between the policy check and the admission leaves no claim", async () => {
    let calls = 0;
    const fence = fencedBy(
      Effect.sync(() => {
        calls += 1;
        return calls === 1 ? granted : revoked;
      }),
    );
    const observed = await staged(
      site(),
      ({ call, origin, journal }) =>
        Effect.gen(function* () {
          const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
          return { outcome, sent: origin.sent().length, claims: yield* claimsOf(journal) };
        }),
      {},
      { ...session, authorities: fence },
    );
    expect(observed).toEqual({ outcome: denied, sent: 0, claims: [] });
  });

  test("D6: a denied read whose mirror holds a fresh answer looks up no stored answer", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        let lookups = 0;
        const answers = MirrorAnswers.of({
          get: () =>
            Effect.sync(() => {
              lookups += 1;
              return Option.some({ digest: "d", body: { id: "stored" }, readAt: start, epoch: 0 });
            }),
          update: () => Effect.void,
        });
        const dispatcher = yield* makeDispatcher<Tools>(
          journal,
          settingsOf(limitsOf(), always),
          {
            message_send: writeBinding,
            conversation_read: { ...readBinding({ invocation: 1, roles: { "conversation.read": 1 } }), mirror: { entity: "conversation", digest: "d", key: () => "c", maxAgeMs: 60_000, owns: () => true, scope: "conversation", text: () => "", attribution: () => ({ author: null }) } },
          },
          { ...session, authorities: fencedBy(Effect.succeed(revoked)) },
        ).pipe(Effect.provideService(ExecutorLease, fixedLease(origin.executor)), Effect.provideService(MirrorAnswers, answers), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)));
        const outcome = yield* callOf(dispatcher)("conversation_read", {});
        return { outcome, lookups, sent: origin.sent().length, claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ outcome: denied, lookups: 0, sent: 0, claims: [] });
  });

  test("D7: the authorities of another profile on a session of one scope are refused before any claim", async () => {
    const local = Result.getOrThrow(profileOf("local"));
    const elsewhere: Authorities = { ...granted, principal: local, grant: { ...granted.grant, principal: { entry: "stdio", profile: local.profile } } };
    const observed = await staged(
      site(),
      ({ call, origin, journal }) =>
        Effect.gen(function* () {
          const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
          return { outcome, sent: origin.sent().length, claims: yield* claimsOf(journal) };
        }),
      {},
      { ...session, scope: scopeOf(Result.getOrThrow(profileOf("default"))), authorities: fencedBy(Effect.succeed(elsewhere)) },
    );
    expect(observed).toEqual({ outcome: denied, sent: 0, claims: [] });
  });

  test("D9: a grant revoked in the reply of a live read settles the read and withholds its result", async () => {
    const { answer, bound } = revoking(({ request }) => request.operation === "conversation.read");
    const observed = await staged(
      answer,
      ({ call, journal }) =>
        Effect.gen(function* () {
          const outcome = yield* call("conversation_read", {});
          return { outcome, claims: yield* claimsOf(journal) };
        }),
      {},
      bound,
    );
    expect(observed).toEqual({ outcome: denied, claims: [["settled", "committed"]] });
  });

  test("D10: a retry admitted while the original runs and resumed after it settled returns the original's receipt", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const paused = yield* pausing(origin.executor, "message.send", true);
        const admitted = yield* Deferred.make<void>();
        const settled = yield* Deferred.make<void>();
        let admissions = 0;
        const store: Journal = {
          ...journal,
          admit: (...args) =>
            Effect.tap(journal.admit(...args), () => {
              admissions += 1;
              return admissions === 2 ? Effect.andThen(Deferred.succeed(admitted, undefined), Deferred.await(settled)) : Effect.void;
            }),
        };
        const call = callOf(yield* dispatcherOf(store, paused.executor));
        const invoke = call("message_send", { text: "hello", intentId: "intent-1" });
        const first = yield* Effect.forkChild(invoke);
        yield* paused.reached;
        const retry = yield* Effect.forkChild(invoke);
        yield* Deferred.await(admitted);
        yield* paused.open;
        const original = yield* Fiber.join(first);
        yield* Deferred.succeed(settled, undefined);
        const [claim] = yield* Effect.orDie(journal.claims);
        return { original, retry: yield* Fiber.join(retry), id: claim?.id ?? "", mutations: origin.mutations() };
      }),
    );
    expect(observed).toEqual({ original: { result: { text: "sent" } }, retry: { result: { duplicateOf: observed.id, outcome: "committed" } }, id: observed.id, mutations: 1 });
  });

  test("D11: a duplicate held on the running original is unknown with it when the grant is revoked while it waits", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const paused = yield* pausing(origin.executor, "message.send", true);
        const admitted = yield* Deferred.make<void>();
        let admissions = 0;
        const store: Journal = { ...journal, admit: (...args) => Effect.tap(journal.admit(...args), () => (++admissions === 2 ? Deferred.succeed(admitted, undefined) : Effect.void)) };
        let live: Authorities = granted;
        const call = callOf(yield* dispatcherOf(store, paused.executor, {}, { ...session, authorities: fencedBy(Effect.sync(() => live)) }));
        const invoke = call("message_send", { text: "hello", intentId: "intent-1" });
        const first = yield* Effect.forkChild(invoke);
        yield* paused.reached;
        const retry = yield* Effect.forkChild(invoke);
        yield* Deferred.await(admitted);
        for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
        live = revoked;
        yield* paused.open;
        return { original: yield* Fiber.join(first), retry: yield* Fiber.join(retry), mutations: origin.mutations(), claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ original: unknownOutcome, retry: unknownOutcome, mutations: 1, claims: [["settled", "committed"]] });
  });

  test("D12: a lost reply of a write whose grant was revoked meanwhile is unknown and leaves the claim uncertain", async () => {
    const { answer, bound } = revoking(
      ({ effect }) => effect === "write",
      site(({ effect }) => (effect === "write" ? "lost" : undefined)),
    );
    const observed = await staged(
      answer,
      ({ call, origin, journal }) =>
        Effect.gen(function* () {
          const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
          return { outcome, mutations: origin.mutations(), claims: yield* claimsOf(journal) };
        }),
      {},
      bound,
    );
    expect(observed).toEqual({ outcome: unknownOutcome, mutations: 1, claims: [["dispatched", "maybe_committed"]] });
  });

  test("D15: the write carries a send deadline 60,000 ms after the entry of its marker region, and the reads and the preparation carry none", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const deadlines: Array<readonly [string, number | undefined]> = [];
        const noted = (step: string, request: SessionRequest) => Effect.sync(() => void deadlines.push([step, request.notAfter]));
        const executor: Executor = {
          prepare: (request) => Effect.andThen(noted("prepare", request), origin.executor.prepare(request)),
          read: (request) => Effect.andThen(noted(request.operation, request), origin.executor.read(request)),
          write: (request) => Effect.andThen(noted(request.operation, request), origin.executor.write(request)),
        };
        yield* advance(5_000);
        let entered = 0;
        const store: Journal = {
          ...journal,
          handoff: (...args) =>
            Effect.andThen(
              Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => void (entered = now))),
              journal.handoff(...args),
            ),
        };
        const outcome = yield* callOf(yield* dispatcherOf(store, executor))("message_send", { text: "hello" });
        return { outcome, deadlines, entered };
      }),
    );
    expect(observed).toEqual({
      outcome: { result: { text: "sent" } },
      deadlines: [
        ["conversation.live", undefined],
        ["csrf.token", undefined],
        ["prepare", undefined],
        ["message.send", start + 5_000 + ceilings.timeMs],
      ],
      entered: start + 5_000,
    });
  });

  test("D16: a grant revoked in the reply of a write is answered as unknown while the change may be on the site, and as refused once the journal holds its rejection", async () => {
    const operation = "message.send";
    const text = "x".repeat(ceilings.resultBytes);
    const decoded: ReadonlyArray<readonly [string, WriteBinding["task"]["write"]["decode"]]> = [
      ["unreadable commit", () => Effect.fail(new CommittedUnreadable({ operation }))],
      ["result too large", () => Effect.succeed({ text })],
      ["redirect", () => Effect.fail(new Redirected({ operation }))],
      ["throttled without proof", () => Effect.fail(new Throttled({ operation, until: start + 1_000, untilOrigin: "provider", zeroEffect: false }))],
      ["throttled with zero effect", () => Effect.fail(new Throttled({ operation, until: start + 1_000, untilOrigin: "provider", zeroEffect: true }))],
      ["rejected", () => Effect.fail(new Rejected({ operation, error: "RequestDenied" }))],
    ];
    const run = (decode: WriteBinding["task"]["write"]["decode"]) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const { answer, bound } = revoking(({ effect }) => effect === "write");
          const outcome = yield* (yield* sending(journal, makeOrigin(answer).executor, decode, bound))({ text: "hello" });
          return { outcome, claims: yield* claimsOf(journal) };
        }).pipe(Effect.provide(Logger.layer([]))),
      );
    const observed = Object.fromEntries(await Promise.all(decoded.map(async ([name, decode]) => [name, await run(decode)] as const)));
    const held = (outcome: Called, state: ClaimState, kept: Outcome) => ({ outcome, claims: [[state, kept]] });
    const committed = held(unknownOutcome, "settled", "committed");
    const uncertain = held(unknownOutcome, "dispatched", "maybe_committed");
    const rejected = held(denied, "settled", "rejected");
    expect(observed).toEqual({ "unreadable commit": committed, "result too large": committed, redirect: uncertain, "throttled without proof": uncertain, "throttled with zero effect": rejected, rejected });
  });

  test("D17: a duplicate that waited for an original cut off after its send is unknown when the grant is revoked, and refused when the original was cut off before", async () => {
    const run = (operation: string) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const { answer, bound, revoke } = revoking(() => false);
          const paused = yield* pausing(makeOrigin(answer).executor, operation, true);
          const call = callOf(yield* dispatcherOf(journal, paused.executor, {}, bound));
          const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "intent-1" }));
          yield* paused.reached;
          const retry = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "intent-1" }));
          for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
          yield* revoke;
          yield* Fiber.interrupt(first);
          return { retry: yield* Fiber.join(retry), claims: yield* claimsOf(journal) };
        }),
      );
    expect({ sent: await run("message.send"), unsent: await run("csrf.token") }).toEqual({ sent: { retry: unknownOutcome, claims: [["dispatched", null]] }, unsent: { retry: denied, claims: [["claimed", null]] } });
  });

  test("D18: a last check that runs out of time is unknown after a write that arrived, and StoreLocked after an unsent write or a read", async () => {
    const run = (tool: Tools["name"], operation: string) =>
      fresh((journal) =>
        Effect.gen(function* () {
          let stuck = false;
          const reached = yield* Deferred.make<void>();
          const origin = makeOrigin(
            site(({ request }) => {
              if (request.operation === operation) stuck = true;
              return operation === "conversation.live" ? ok("c2") : undefined;
            }),
          );
          const authorities = fencedBy(Effect.suspend(() => (stuck ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.never) : Effect.succeed(granted))));
          const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, { ...session, authorities }));
          const running = yield* Effect.forkChild(call(tool, tool === "message_send" ? { text: "hello" } : {}));
          yield* Deferred.await(reached);
          for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
          yield* advance(ceilings.timeMs + 1);
          return yield* Fiber.join(running);
        }),
      );
    const locked = { error: { class: "StoreLocked", code: "store_locked", nextAction: { kind: "ask_the_user" } } };
    expect({ arrived: await run("message_send", "message.send"), unsent: await run("message_send", "conversation.live"), read: await run("conversation_read", "conversation.read") }).toEqual({ arrived: unknownOutcome, unsent: locked, read: locked });
  });

  test("D19: a grant revoked in the reply of a write is answered as unknown when the journal cannot be read at that moment", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const { answer, bound } = revoking(({ effect }) => effect === "write");
        const closed = new SqlError.SqlError({ reason: SqlError.classifySqliteError(new Error("The database connection is not open"), { message: "The database connection is not open", operation: "execute" }) });
        const store: Journal = { ...journal, find: () => Effect.fail(closed) };
        const outcome = yield* callOf(yield* dispatcherOf(store, makeOrigin(answer).executor, {}, bound))("message_send", { text: "hello" });
        return { outcome, claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ outcome: unknownOutcome, claims: [["settled", "committed"]] });
  });
});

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
      second: { error: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: [], reason: "intentConflict" } } },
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
    const intentId = "Ab-1_z";
    const observed = await staged(site(), ({ call, journal }) =>
      Effect.gen(function* () {
        yield* call("message_send", { text: "hello", intentId });
        const [claim] = yield* Effect.orDie(journal.claims);
        const identity = yield* identityOf({ text: "hello" }).pipe(Effect.provide(Digest.layerWebCrypto));
        const entry = yield* Effect.orDie(
          journal.admit(counted, { ...session, tool: "message_send", operation: "message.send", effect: "write", origin: fixture, class: "message", route: "send", weight: 1, requests: 3, identity, intent: intentId }),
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
      { result: throttledWrite("2026-12-10T09:02:00.000Z"), outcomes: ["rejected"], mutations: 1 },
      { result: unknownOutcome, outcomes: ["maybe_committed"], mutations: 1 },
    ]);
  });

  test("a failed proof releases a write before the dispatch marker and rejects it after, and the caller gets the class the proof found", async () => {
    const failures: ReadonlyArray<readonly [string, ProofFailed]> = [
      ["cooldown", new ProofFailed({ failure: new Throttled({ operation: "session", until: start + 2_000, untilOrigin: "provider", zeroEffect: true }) })],
      ["declared cooldown", new ProofFailed({ failure: new Throttled({ operation: "session", until: start + 2_000, untilOrigin: "provider", zeroEffect: false }) })],
      ["checkpoint", new ProofFailed({ failure: new Rejected({ operation: "session", error: "AccountCheckpoint" }) })],
      ["signed out", new ProofFailed({ failure: new Rejected({ operation: "session", error: "SignedOut" }) })],
      ["redirect", new ProofFailed({ failure: new Redirected({ operation: "session" }) })],
      ["missing cookie", new ProofFailed({ failure: new UpstreamChanged({ operation: "session", derived: "x-csrf-token" }) })],
      ["no answer", new ProofFailed({ failure: new ReplyLost({ operation: "session" }) })],
    ];
    const stages = ["conversation.live", "csrf.token", "prepare", "message.send"] as const;
    const proved = (failure: ProofFailed, stage: (typeof stages)[number]) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site(({ request }) => (stage !== "prepare" && request.operation === stage ? failure : undefined)));
          const executor: Executor = stage === "prepare" ? { ...origin.executor, prepare: () => Effect.fail(failure) } : origin.executor;
          const dispatcher = yield* dispatcherOf(journal, executor);
          const result = yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: "message_send", input: { text: "hello" } }), ({ value }) => value));
          const error = Result.isFailure(result) ? result.failure : undefined;
          const claims = (yield* Effect.orDie(journal.claims)).map(({ state, outcome }) => `${state}/${outcome}`);
          return { error: error === undefined ? undefined : error._tag === "UpstreamChanged" ? `UpstreamChanged ${error.derived}` : error._tag, claims };
        }),
      );
    const observed = Object.fromEntries(await Promise.all(failures.flatMap(([name, failure]) => stages.map(async (stage) => [`${name} at ${stage}`, await proved(failure, stage)] as const))));
    const classes: Record<string, string> = { cooldown: "Cooldown", "declared cooldown": "Cooldown", checkpoint: "AccountCheckpoint", "signed out": "SignedOut", redirect: "Redirected", "missing cookie": "UpstreamChanged x-csrf-token", "no answer": "NetworkUnavailable" };
    expect(observed).toEqual(
      Object.fromEntries(
        failures.flatMap(([name]) => stages.map((stage) => [`${name} at ${stage}`, { error: classes[name], claims: [stage === "message.send" ? "settled/rejected" : "released/not_sent"] }] as const)),
      ),
    );
  });

  test("a cooldown a proof found on a read or a write is stored with its deadline, and the next call is refused locally with no new claim", async () => {
    const throttled = new ProofFailed({ failure: new Throttled({ operation: "session", until: start + 2_000, untilOrigin: "provider", zeroEffect: true }) });
    const twice = (tool: "conversation_read" | "message_send", operation: string) =>
      staged(
        site(({ request }) => (request.operation === operation ? throttled : undefined)),
        ({ call, journal }) =>
          Effect.gen(function* () {
            const first = yield* call(tool, tool === "message_send" ? { text: "hello" } : {});
            const again = yield* call(tool, tool === "message_send" ? { text: "hello" } : {});
            const claims = (yield* Effect.orDie(journal.claims)).map(({ state, outcome }) => `${state}/${outcome}`);
            const history = (yield* Effect.orDie(journal.extract(session.account))).map(({ result }) => result);
            return { first, again, claims, history };
          }),
      );
    const until = cooldown("2026-12-10T09:00:02.000Z");
    expect({ read: await twice("conversation_read", "conversation.read"), beforeMarker: await twice("message_send", "conversation.live"), afterMarker: await twice("message_send", "message.send") }).toEqual({
      read: { first: until, again: until, claims: ["settled/rejected"], history: ["cooldown"] },
      beforeMarker: { first: until, again: until, claims: ["released/not_sent"], history: ["cooldown"] },
      afterMarker: { first: until, again: until, claims: ["settled/rejected"], history: ["cooldown"] },
    });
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
    const denied = { error: { class: "OriginDenied", code: "origin_denied", nextAction: { kind: "repair_integration" } } };
    expect(observed).toEqual([
      { result: unknownOutcome, again: unknownOutcome, outcomes: ["maybe_committed"], mutations: 1 },
      { result: denied, again: denied, outcomes: ["rejected", "rejected"], mutations: 2 },
    ]);
  });

  describe("a request that is too large to send", () => {
    const refusal = { error: { class: "RequestTooLarge", code: "request_too_large", nextAction: { kind: "correct_input" } } };
    const operation = "message.send";
    const hello = { text: "hello", intentId: "intent-1" };
    const long = { text: "hello ".repeat(20), intentId: "intent-1" };
    const fits = ({ body = "" }: SessionRequest, limit = 100) => Buffer.byteLength(body) <= limit;
    const attemptsOf = (journal: Journal) => Effect.flatMap(Effect.orDie(journal.claims), (claims) => Effect.forEach(claims, ({ id }) => Effect.map(Effect.orDie(journal.attemptOf(id)), Option.getOrUndefined)));

    test("releases a write in its preparation, and settles a read as rejected", async () => {
      const observed = await fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site(({ effect, request }) => (effect === "read" && request.operation === "conversation.read" ? new RequestTooLarge({ operation: "conversation.read" }) : undefined)));
          const call = callOf(yield* dispatcherOf(journal, { ...origin.executor, prepare: () => Effect.fail(new RequestTooLarge({ operation })) }));
          const write = yield* call("message_send", hello);
          const read = yield* call("conversation_read", {});
          return { write, read, claims: (yield* claimsOf(journal)).toSorted(), mutations: origin.mutations(), reads: origin.sent().filter(({ request }) => request.operation === "conversation.read").length };
        }),
      );
      expect(observed).toEqual({ write: refusal, read: refusal, claims: [["released", "not_sent"], ["settled", "rejected"]], mutations: 0, reads: 1 });
    });

    test("gives the same refusal to the same call, refuses shorter content under the old intent id, and sends it once under a new one", async () => {
      const observed = await staged(
        site(({ effect, request }) => (effect === "write" && !fits(request) ? new RequestTooLarge({ operation }) : undefined)),
        ({ call, origin, journal }) =>
          Effect.gen(function* () {
            const refused = [yield* call("message_send", long), yield* call("message_send", long)];
            const attempts = yield* attemptsOf(journal);
            const before = origin.mutations();
            const old = yield* call("message_send", hello);
            const unsent = origin.mutations() - before;
            const renewed = yield* call("message_send", { ...hello, intentId: "intent-2" });
            return { refused, attempts, old, unsent, renewed, sent: origin.mutations() - before };
          }),
      );
      const rejected = { state: "rejected", retry: "as_is" } as const;
      expect(observed).toEqual({
        refused: [refusal, refusal],
        attempts: [rejected, rejected],
        old: { error: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: [], reason: "intentConflict" } } },
        unsent: 0,
        renewed: { result: { text: "sent" } },
        sent: 1,
      });
    });

    test("reaches a site with no connection, goes there once when it fits, and a write that lost its reply is never sent again", async () => {
      const reached = { connections: 0, bodies: new Array<string>() };
      let limit = 100;
      let isLosing = false;
      const server = createServer((request, response) => {
        const parts: Array<Buffer> = [];
        request.on("data", (part: Buffer) => parts.push(part));
        request.on("end", () => {
          reached.bodies.push(Buffer.concat(parts).toString());
          if (isLosing) request.socket.destroy();
          else response.end(JSON.stringify({ text: "sent" }));
        });
      }).on("connection", () => reached.connections++);
      await once(server.listen(0, "127.0.0.1"), "listening");
      const { port } = Object(server.address());
      const inner = makeOrigin(site()).executor;
      const post = ({ body = "" }: SessionRequest) =>
        Effect.tryPromise({
          try: async () => ok(await (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body, headers: { connection: "close" } })).text()),
          catch: () => new ReplyLost({ operation }),
        });
      const executor: Executor = { ...inner, write: (request) => (fits(request, limit) ? post(request) : Effect.fail(new RequestTooLarge({ operation }))) };
      const seen = () => ({ connections: reached.connections, bodies: reached.bodies.map((body) => JSON.parse(body).text) });
      try {
        const observed = await fresh((journal) =>
          Effect.gen(function* () {
            const call = callOf(yield* dispatcherOf(journal, executor));
            const refused = { answer: yield* call("message_send", long), ...seen() };
            limit = 1000;
            const taken = { answer: yield* call("message_send", long), ...seen() };
            isLosing = true;
            const next = { ...hello, intentId: "intent-2" };
            const lost = { answer: yield* call("message_send", next), again: yield* call("message_send", next), ...seen() };
            return { refused, taken, lost, claims: (yield* claimsOf(journal)).toSorted() };
          }),
        );
        expect(observed).toEqual({
          refused: { answer: refusal, connections: 0, bodies: [] },
          taken: { answer: { result: { text: "sent" } }, connections: 1, bodies: [long.text] },
          lost: { answer: unknownOutcome, again: unknownOutcome, connections: 2, bodies: [long.text, "hello"] },
          claims: [["dispatched", "maybe_committed"], ["settled", "committed"], ["settled", "rejected"]],
        });
      } finally {
        server.close();
      }
    });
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
      { outcome: { result: { items: [{ id: "c" }, { id: "c" }, { id: "c" }] } }, sent: 4 },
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
          const length = request.url.endsWith(encodeURIComponent(JSON.stringify("c0"))) ? first : bytes - first - 17;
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
        { first: throttledWrite(until), next: cooldown(until), outcomes: ["rejected"], sent: 3 },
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
          const balances = yield* Effect.orDie(journal.balances(session.account, counted, { class: "message", route: "send" }));
          const history = yield* Effect.orDie(journal.extract(session.account));
          const claims = yield* Effect.orDie(journal.claims);
          return { outcome, sent: origin.sent().length, spent: { class: balances.class.spent, route: balances.route.spent, day: balances.day.spent }, history: history.map(({ requests }) => requests), claims: claims.map(({ state, outcome }) => [state, outcome]) };
        }),
    );
    expect(observed).toMatchObject({ outcome: { error: { class: "UpstreamChanged" } }, sent: 1, spent: { class: 0, route: 1, day: 1 }, history: [1], claims: [["released", "not_sent"]] });
  });

  test("a retry of a write another call still holds sends nothing, waits for it and returns its record", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const paused = yield* pausing(origin.executor);
        const call = callOf(yield* dispatcherOf(journal, paused.executor));
        const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* paused.reached;
        const retrying = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
        const sentByRetry = origin.sent().length;
        yield* paused.open;
        const retry = yield* Fiber.join(retrying);
        return { first: yield* Fiber.join(first), retry, sentByRetry, sent: origin.sent().length, ...(yield* ledger(journal, sends)) };
      }),
    );
    expect(observed).toEqual({
      first: { result: { text: "sent" } },
      retry: { result: { duplicateOf: expect.any(String), outcome: "committed" } },
      sentByRetry: 0,
      sent: 3,
      spent: { class: 1, route: 3, day: 3 },
      history: [3],
      claims: [["settled", "committed"]],
    });
  });

  test("a write that has already left keeps its answer when a read on the same origin sets a cooldown, and a retry of it returns its record", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site(({ request }) => (request.operation === "conversation.read" ? throttled({ "retry-after": "120" }) : undefined)));
        const paused = yield* pausing(origin.executor, "message.send");
        const call = callOf(yield* dispatcherOf(journal, paused.executor));
        const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* paused.reached;
        const read = yield* call("conversation_read", {});
        const before = origin.sent().length;
        const retrying = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
        const sentByRetry = origin.sent().length - before;
        yield* paused.open;
        const retry = yield* Fiber.join(retrying);
        return { read, retry, sentByRetry, first: yield* Fiber.join(first) };
      }),
    );
    expect(observed).toEqual({ read: cooldown("2026-12-10T09:02:00.000Z"), retry: { result: { duplicateOf: expect.any(String), outcome: "committed" } }, sentByRetry: 0, first: { result: { text: "sent" } } });
  });

  test("a call outside the active times is refused with the next opening before any request, claim or debit, and a settled duplicate still returns its receipt", async () => {
    const hours: Schedule = { on: true, closedDates: [], rules: [{ weekdays: ["thursday"], start: "10:00", end: "11:00", zone: "Etc/UTC", interval: 1, anchor: "2026-12-07" }] };
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, session, limitsOf(), Effect.succeed(hours)));
        const early = { write: yield* call("message_send", { text: "hello", intentId: "w" }), read: yield* call("conversation_read", {}), sent: origin.sent().length, ...(yield* ledger(journal, sends)) };
        yield* advance(hour);
        const open = yield* call("message_send", { text: "hello", intentId: "w" });
        yield* advance(hour);
        const late = { duplicate: yield* call("message_send", { text: "hello", intentId: "w" }), other: yield* call("message_send", { text: "later", intentId: "x" }) };
        return { early, open, late, sent: origin.sent().length };
      }),
    );
    const closed = () => ({ error: { class: "OutsideSchedule", nextAction: { kind: "wait_until", until: "2026-12-10T10:00:00.000Z" } } });
    expect(observed).toMatchObject({
      early: { write: closed(), read: closed(), sent: 0, spent: { class: 0, route: 0, day: 0 }, history: [], claims: [] },
      open: { result: { text: "sent" } },
      late: { duplicate: { result: { outcome: "committed" } }, other: { error: { class: "OutsideSchedule", nextAction: { kind: "wait_until", until: "2026-12-17T10:00:00.000Z" } } } },
      sent: 3,
    });
  });

  test("a resumed write after the closing time is refused without a request and leaves its claim as it was", async () => {
    const hours: Schedule = { on: true, closedDates: [], rules: [{ weekdays: ["thursday"], start: "09:00", end: "10:00", zone: "Etc/UTC", interval: 1, anchor: "2026-12-07" }] };
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const paused = yield* pausing(origin.executor, "csrf.token");
        const call = callOf(yield* dispatcherOf(journal, paused.executor, {}, session, limitsOf(), Effect.succeed(hours)));
        const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "r" }));
        yield* paused.reached;
        yield* Fiber.interrupt(first);
        yield* advance(hour);
        const before = { sent: origin.sent().length, ...(yield* ledger(journal, sends)) };
        const resumed = yield* call("message_send", { text: "hello", intentId: "r" });
        const after = { sent: origin.sent().length, ...(yield* ledger(journal, sends)) };
        return { resumed, before, after };
      }),
    );
    expect(observed).toMatchObject({ resumed: { error: { class: "OutsideSchedule", nextAction: { kind: "wait_until", until: "2026-12-17T09:00:00.000Z" } } }, after: observed.before });
  });

  test("a call one millisecond before an opening is decided at its admission instant while the clock passes the opening before the schedule check", async () => {
    const hours: Schedule = {
      on: true,
      closedDates: [],
      rules: [
        { weekdays: ["thursday"], start: "20:00", end: "21:00", zone: "Europe/Berlin", interval: 1, anchor: "2026-12-07" },
        { weekdays: ["friday"], start: "00:00", end: "01:00", zone: "Europe/Berlin", interval: 1, anchor: "2026-12-07" },
      ],
    };
    const observed = await fresh((real) =>
      Effect.gen(function* () {
        const clock = crossingAdmission(real);
        const journal = clock.journal;
        const origin = makeOrigin(site());
        const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, { ...session, zone: "Europe/Berlin" }, limitsOf({ dayLimit: 3 }), Effect.succeed(hours)));
        yield* advance(10 * hour + hour / 2);
        const evening = yield* call("message_send", { text: "evening" });
        yield* advance(3 * hour + hour / 2 - 1);
        yield* clock.arm;
        const late = yield* call("message_send", { text: "late" });
        return { evening, late, sent: origin.sent().length, claims: (yield* journal.claims).length };
      }),
    );
    expect(observed).toMatchObject({
      evening: { result: { text: "sent" } },
      late: { error: { class: "OutsideSchedule", nextAction: { kind: "wait_until", until: "2026-12-10T23:00:00.000Z" } } },
      sent: 3,
      claims: 1,
    });
  });

  test("a resumed write one millisecond before the closing time is admitted and keeps its reservation in that day while the clock passes the closing time during the schedule check", async () => {
    const hours: Schedule = { on: true, closedDates: [], rules: [{ weekdays: ["thursday"], start: "23:00", end: "24:00", zone: "Etc/UTC", interval: 1, anchor: "2026-12-07" }] };
    const observed = await fresh((real) =>
      Effect.gen(function* () {
        const clock = crossingAdmission(real);
        const journal = clock.journal;
        const origin = makeOrigin(site());
        const paused = yield* pausing(origin.executor, "csrf.token");
        const call = callOf(yield* dispatcherOf(journal, paused.executor, {}, session, limitsOf(), Effect.succeed(hours)));
        yield* advance(14 * hour + hour / 2);
        const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "n" }));
        yield* paused.reached;
        yield* Fiber.interrupt(first);
        yield* advance(hour / 2 - 1);
        yield* clock.arm;
        const resumed = yield* call("message_send", { text: "hello", intentId: "n" });
        const friday = (yield* ledger(journal, sends)).spent.day;
        yield* TestClock.setTime(start);
        const thursday = (yield* ledger(journal, sends)).spent.day;
        return { resumed, friday, thursday };
      }),
    );
    expect({ resumed: observed.resumed, friday: observed.friday, thursdayBooked: observed.thursday > 0 }).toEqual({ resumed: { result: { text: "sent" } }, friday: 0, thursdayBooked: true });
  });

  test("a debit counts in the account's local day, so a write after local midnight passes on the same UTC day", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, { ...session, zone: "Europe/Berlin" }, limitsOf({ dayLimit: 3 })));
        yield* advance(13 * hour + hour / 2);
        const evening = yield* call("message_send", { text: "evening" });
        const again = yield* call("message_send", { text: "again" });
        yield* advance(hour);
        const night = yield* call("message_send", { text: "night" });
        return { evening, again, night, sent: origin.sent().length };
      }),
    );
    expect(observed).toMatchObject({
      evening: { result: { text: "sent" } },
      again: { error: { class: "RateLimited", nextAction: { kind: "wait_until", until: "2026-12-10T23:00:00.000Z" } } },
      night: { result: { text: "sent" } },
      sent: 6,
    });
  });

  test("each class spends in the window its limits declare, a UTC week from Monday for one and a UTC day for another", async () => {
    const limits: Limits = { classes: { message: { window: "utcWeek", limit: 1 }, read: { window: "utcDay", limit: 1 } }, routes: { send: { perMinute: 10 }, read: { perMinute: 10 } }, accountPerDay: 100 };
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const call = callOf(yield* dispatcherOf(journal, makeOrigin(site()).executor, {}, session, limits));
        const thursday = { write: yield* call("message_send", { text: "one" }), read: yield* call("conversation_read", {}) };
        yield* advance(day);
        const friday = { write: yield* call("message_send", { text: "two" }), read: yield* call("conversation_read", {}) };
        return { thursday, friday };
      }),
    );
    expect(observed).toMatchObject({
      thursday: { write: { result: { text: "sent" } }, read: { result: {} } },
      friday: { write: { error: { class: "RateLimited", nextAction: { kind: "wait_until", until: "2026-12-14T00:00:00.000Z" } } }, read: { result: {} } },
    });
  });

  test("a second dispatcher for the same account and scope on one journal is refused while the first lives", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const built = (bound: Session) => Effect.map(Effect.result(dispatcherOf(journal, origin.executor, {}, bound)), (result) => (Result.isSuccess(result) ? "built" : result.failure._tag));
        const living = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* dispatcherOf(journal, origin.executor);
            return { same: yield* built(session), account: yield* built({ ...session, account: "account-b" }), scope: yield* built({ ...session, scope: scopeOf(Result.getOrThrow(profileOf("profile-2"))) }) };
          }),
        );
        return { ...living, after: yield* built(session) };
      }),
    );
    expect(observed).toEqual({ same: "SessionBound", account: "built", scope: "built", after: "built" });
  });

  test("a resumed write dispatches once while the caller's grant and account are unchanged", async () => {
    expect(await resumedUnder(granted)).toEqual({ outcome: { result: { text: "sent" } }, sent: 3, mutations: 1, claims: [["settled", "committed"]], untouched: false });
  });

  test("a resumed write after the grant was withdrawn is refused, sends nothing and leaves its claim and ledger as they were", async () => {
    expect(await resumedUnder({ ...granted, grant: { ...granted.grant, newTools: "off", known: [] } })).toEqual({
      outcome: denied,
      sent: 0,
      mutations: 0,
      claims: [["claimed", null]],
      untouched: true,
    });
  });

  test("a resumed write whose account no longer belongs to the caller is refused, sends nothing and leaves its claim and ledger as they were", async () => {
    expect(await resumedUnder({ ...granted, accounts: [{ kind: "account", account: "account-b", integration: "fixture" }] })).toEqual({ outcome: denied, sent: 0, mutations: 0, claims: [["claimed", null]], untouched: true });
  });

  test("a write whose claim the journal marked meanwhile returns that claim's receipt and neither settles nor releases it", async () => {
    const run = (live: string) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site(({ request }) => (request.operation === "conversation.live" ? ok(live) : undefined)));
          const paused = yield* pausing(origin.executor);
          const call = callOf(yield* dispatcherOf(journal, paused.executor));
          const fiber = yield* Effect.forkChild(call("message_send", { text: "hello" }));
          yield* paused.reached;
          const id = (yield* Effect.orDie(journal.claims))[0]?.id ?? "";
          yield* Effect.orDie(journal.handoff(id, Effect.void));
          yield* Effect.orDie(journal.settle(id, { outcome: "committed" }, "succeeded"));
          yield* paused.open;
          const outcome = yield* Effect.catchDefect(Fiber.join(fiber), (defect) => Effect.succeed({ defect: tagOf(defect) }));
          const { claims } = yield* ledger(journal, sends);
          return { outcome, id, claims, sent: origin.sent().map(({ request }) => request.operation) };
        }),
      );
    const observed = await Promise.all([run("c1"), run("c2")]);
    const receipt = (index: number) => ({ result: { duplicateOf: observed[index]?.id ?? "", outcome: "committed" } });
    expect(observed).toEqual([
      { outcome: receipt(0), id: observed[0]?.id ?? "", claims: [["settled", "committed"]], sent: ["conversation.live", "csrf.token"] },
      { outcome: receipt(1), id: observed[1]?.id ?? "", claims: [["settled", "committed"]], sent: ["conversation.live"] },
    ]);
  });

  test("a read that is cancelled or dies gives back at once the places and day units of the requests that never went out, and the others count for their 60 s", async () => {
    type Stage = { readonly journal: Journal; readonly executor: Executor; readonly stops: Effect.Effect<never> };
    const run = (cut: (stage: Stage) => Partial<Stage>, ends: "cancelled" | "dies" = "cancelled") =>
      fresh((journal) =>
        Effect.gen(function* () {
          const reached = yield* Deferred.make<void>();
          const stops = Effect.andThen(Deferred.succeed(reached, undefined), ends === "dies" ? Effect.die(new Error("The read broke.")) : Effect.never);
          const { executor } = makeOrigin(site(({ request }) => (request.operation === "conversation.list" ? ok(keys(1)) : undefined)));
          const stage: Stage = { journal, executor, stops };
          const { journal: store, executor: performing } = { ...stage, ...cut(stage) };
          const used = Effect.map(ledger(journal, { class: "read", route: "read" }), ({ spent }) => ({ places: spent.route, day: spent.day }));
          const reading = yield* Effect.forkChild(callOf(yield* dispatcherOf(store, performing))("conversation_list", {}));
          yield* Deferred.await(reached);
          if (ends === "cancelled") yield* Fiber.interrupt(reading);
          yield* Fiber.await(reading);
          const ended = yield* used;
          yield* advance(59_999);
          const waiting = yield* used;
          yield* advance(1);
          return { ended, waiting, over: yield* used };
        }),
      );
    const sending = ({ executor, stops }: Stage) => ({ executor: { ...executor, read: () => stops } });
    const after = (operation: string) => ({ executor, stops }: Stage) => ({ executor: { ...executor, read: (request: SessionRequest) => Effect.tap(executor.read(request), () => (request.operation === operation ? stops : Effect.void)) } });
    const unmarked = ({ journal, stops }: Stage) => ({ journal: { ...journal, handoff: () => stops } });
    const unsettled = ({ journal, stops }: Stage) => {
      let first = true;
      const settle: Journal["settle"] = (...settlement) =>
        Effect.suspend(() => {
          const waits = first;
          first = false;
          return waits ? stops : journal.settle(...settlement);
        });
      return { journal: { ...journal, settle } };
    };
    const counted = (requests: number) => ({ ended: { places: requests, day: requests }, waiting: { places: requests, day: requests }, over: { places: 0, day: requests } });
    expect({
      unmarked: await run(unmarked),
      sending: await run(sending),
      first: await run(after("conversation.list")),
      second: await run(after("conversation.read")),
      unsettled: await run(unsettled),
      died: await run(after("conversation.list"), "dies"),
    }).toEqual({ unmarked: counted(0), sending: counted(1), first: counted(1), second: counted(2), unsettled: counted(2), died: counted(1) });
  });

  test("an interrupted write keeps every request it handed over charged, and a retry of the same intent charges its own requests on top", async () => {
    const run = (delivered: boolean, retried: string) =>
      fresh((journal) =>
        Effect.gen(function* () {
          let lives = 0;
          const origin = makeOrigin(
            site(({ request }) => {
              if (request.operation !== "conversation.live") return undefined;
              lives += 1;
              return ok(lives === 1 ? "c1" : retried);
            }),
          );
          const paused = yield* pausing(origin.executor, "csrf.token", delivered);
          const call = callOf(yield* dispatcherOf(journal, paused.executor));
          const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "k" }));
          yield* paused.reached;
          yield* Fiber.interrupt(first);
          const interrupted = { sent: origin.sent().length, history: (yield* ledger(journal, sends)).history };
          const retry = yield* call("message_send", { text: "hello", intentId: "k" });
          const after = yield* ledger(journal, sends);
          return { interrupted, retry, sent: origin.sent().length, unsentButCharged: after.spent.day - origin.sent().length, ...after };
        }),
      );
    expect(await Promise.all([run(false, "c1"), run(false, "c2"), run(true, "c1")])).toMatchObject([
      { interrupted: { sent: 1, history: [2] }, retry: { result: { text: "sent" } }, sent: 4, unsentButCharged: 1, spent: { class: 1, route: 5, day: 5 }, history: [2, 3], claims: [["settled", "committed"]] },
      { interrupted: { sent: 1, history: [2] }, retry: { error: { class: "UpstreamChanged" } }, sent: 2, unsentButCharged: 1, spent: { class: 0, route: 3, day: 3 }, history: [2, 1], claims: [["released", "not_sent"]] },
      { interrupted: { sent: 2, history: [2] }, retry: { result: { text: "sent" } }, sent: 5, unsentButCharged: 0, spent: { class: 1, route: 5, day: 5 }, history: [2, 3], claims: [["settled", "committed"]] },
    ]);
  });

  test("a write cut off without cleanup after its live read is charged by recovery, and its retry charges its own requests on top", async () => {
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          yield* withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const paused = yield* pausing(origin.executor, "conversation.live", true);
                const call = callOf(yield* dispatcherOf(journal, paused.executor));
                yield* Effect.forkDetach(call("message_send", { text: "hello", intentId: "k" }));
                yield* paused.reached;
              }),
            { generation: "fresh" },
          );
          return yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* Effect.orDie(journal.recover);
              const recovered = (yield* ledger(journal, sends)).history;
              const retry = yield* callOf(yield* dispatcherOf(journal, origin.executor))("message_send", { text: "hello", intentId: "k" });
              return { recovered, retry, sent: origin.sent().length, ...(yield* ledger(journal, sends)) };
            }),
          );
        }),
      ),
    );
    expect(observed).toEqual({ recovered: [1], retry: { result: { text: "sent" } }, sent: 4, spent: { class: 1, route: 4, day: 4 }, history: [1, 3], claims: [["settled", "committed"]] });
  });

  test("engines killed while a read or a write waits for its session leave the route free after the next start, and the repeated write is sent once", async () => {
    const run = (tool: "conversation_read" | "message_send", input: Json) =>
      scratch((file) =>
        runAt(
          Effect.gen(function* () {
            const limits = limitsOf({ routeLimit: 3 });
            yield* withJournal(file, () => Effect.void, { generation: "fresh" });
            const waits = Effect.gen(function* () {
              const reached = yield* Deferred.make<void>();
              const lease: ExecutorLease["Service"] = { acquire: () => Effect.andThen(Deferred.succeed(reached, undefined), Effect.never) };
              return { lease, reached: Deferred.await(reached) };
            });
            const killed = yield* Effect.forEach([1, 2, 3, 4], () =>
              withJournal(file, (journal) =>
                Effect.gen(function* () {
                  yield* Effect.orDie(journal.recover);
                  const { lease, reached } = yield* waits;
                  const call = yield* Effect.forkDetach(callOf(yield* dispatcherOf(journal, makeOrigin(site()).executor, {}, session, limits, always, lease))(tool, input));
                  return yield* Effect.raceFirst(Effect.as(reached, "waited"), Fiber.join(call));
                }),
              ),
            );
            return yield* withJournal(file, (journal) =>
              Effect.gen(function* () {
                yield* Effect.orDie(journal.recover);
                const origin = makeOrigin(site());
                const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, session, limits));
                const answers = [yield* call(tool, input)];
                if (tool === "message_send") answers.push(yield* call(tool, input));
                return { killed, answers, mutations: origin.mutations() };
              }),
            );
          }),
        ),
      );
    const receipt = { result: { duplicateOf: expect.any(String), outcome: "committed" } };
    const killed = ["waited", "waited", "waited", "waited"];
    expect({
      read: await run("conversation_read", {}),
      write: await run("message_send", { text: "hello" }),
      named: await run("message_send", { text: "hello", intentId: "k" }),
    }).toEqual({
      read: { killed, answers: [{ result: { id: "c" } }], mutations: 0 },
      write: { killed, answers: [{ result: { text: "sent" } }, receipt], mutations: 1 },
      named: { killed, answers: [{ result: { text: "sent" } }, receipt], mutations: 1 },
    });
  });

  type Call = { readonly tool: Tools["name"]; readonly input: Json; readonly route: "read" | "send" };
  type Cut = Call & { readonly side: "before" | "after"; readonly operation: string };

  const reads: Call = { tool: "conversation_list", input: {}, route: "read" };
  const writes: Call = { tool: "message_send", input: { text: "hello" }, route: "send" };
  const cuts = {
    "a read before its first request": { ...reads, side: "before", operation: "conversation.list" },
    "a read after its first request": { ...reads, side: "after", operation: "conversation.list" },
    "a write before its first request": { ...writes, side: "before", operation: "conversation.live" },
    "a write after its live read": { ...writes, side: "after", operation: "conversation.live" },
    "a write after its token read": { ...writes, side: "after", operation: "csrf.token" },
    "a write after its handover": { ...writes, side: "after", operation: "message.send" },
  } as const satisfies { readonly [name: string]: Cut };

  const killedAt = (file: string, { tool, input, side, operation }: Cut, limits: Limits, sent: Array<string>) =>
    withJournal(file, (journal) =>
      Effect.gen(function* () {
        yield* Effect.orDie(journal.recover);
        const reached = yield* Deferred.make<void>();
        const stops = Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
        const origin = makeOrigin(site());
        const performed = <R>(send: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure, R>) => (request: SessionRequest) =>
          Effect.tap(send(request), () => Effect.andThen(Effect.sync(() => sent.push(request.operation)), side === "after" && request.operation === operation ? stops : Effect.void));
        const executor: Executor = { ...origin.executor, read: performed(origin.executor.read), write: performed(origin.executor.write) };
        const held: Journal = side === "before" ? { ...journal, spend: () => stops } : journal;
        const clock = yield* Clock.Clock;
        const call = Effect.scoped(Effect.flatMap(dispatcherOf(held, executor, {}, session, limits), (dispatcher) => callOf(dispatcher)(tool, input)));
        yield* Effect.forkDetach(Effect.provideService(call, Clock.Clock, { ...clock, sleep: () => Effect.never }));
        yield* Deferred.await(reached);
      }),
    );

  const usedOn = (file: string, route: Call["route"]) =>
    withJournal(file, (journal) =>
      Effect.gen(function* () {
        yield* Effect.orDie(journal.recover);
        const { route: places, day: units } = yield* Effect.orDie(journal.balances(session.account, budgetOf({ routeLimit: 30 }), { class: "message", route }));
        return { places: places.spent, day: units.spent };
      }),
    );

  test("an engine killed before or after a request leaves the places and day units of the requests that went out taken, those places for 60 s, and frees the rest", async () => {
    const run = (cut: Cut) =>
      scratch((file) =>
        runAt(
          Effect.gen(function* () {
            const sent: Array<string> = [];
            yield* withJournal(file, () => Effect.void, { generation: "fresh" });
            yield* killedAt(file, cut, limitsOf(), sent);
            const started = yield* usedOn(file, cut.route);
            yield* advance(59_999);
            const waiting = yield* usedOn(file, cut.route);
            yield* advance(1);
            const claims = yield* withJournal(file, claimsOf);
            return { sent: sent.length, started, waiting, over: yield* usedOn(file, cut.route), claims };
          }),
        ),
      );
    const observed = Object.fromEntries(await Promise.all(Object.entries(cuts).map(async ([name, cut]) => [name, await run(cut)] as const)));
    const split = (sent: number, claim: Array<ClaimState | Outcome | null>) => ({ sent, started: { places: sent, day: sent }, waiting: { places: sent, day: sent }, over: { places: 0, day: sent }, claims: [claim] });
    expect(observed).toEqual({
      "a read before its first request": split(0, ["dispatched", "maybe_committed"]),
      "a read after its first request": split(1, ["dispatched", "maybe_committed"]),
      "a write before its first request": split(0, ["claimed", null]),
      "a write after its live read": split(1, ["claimed", null]),
      "a write after its token read": split(2, ["claimed", null]),
      "a write after its handover": split(3, ["dispatched", "maybe_committed"]),
    });
  });

  test("engines killed one after another in calls of each kind and in the middle of a start leave exactly the places and day units of the requests that went out taken", async () => {
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const sent: Array<string> = [];
          const limits = limitsOf({ routeLimit: 30 });
          yield* withJournal(file, () => Effect.void, { generation: "fresh" });
          const kills = ["first", "second"].flatMap((text) => Object.values(cuts).map((cut) => (cut.tool === "message_send" ? { ...cut, input: { text } } : cut)));
          const seen: Array<unknown> = [];
          for (const cut of kills) {
            yield* killedAt(file, cut, limits, sent);
            const start = yield* Effect.exit(
              withSql(file, journalMigrations, (sql) =>
                Effect.andThen(sql`CREATE TEMP TRIGGER cut BEFORE UPDATE OF held ON claim WHEN OLD.held > 0 AND NEW.held = 0 BEGIN SELECT RAISE(ABORT, 'cut'); END`, makeJournal(sql, { sealed }).recover),
              ),
            );
            yield* advance(1_000);
            const read = yield* usedOn(file, "read");
            const send = yield* usedOn(file, "send");
            const lists = sent.filter((operation) => operation === "conversation.list").length;
            seen.push({ cut: Exit.isFailure(start), exact: read.places === lists && send.places === sent.length - lists && read.day === sent.length });
          }
          yield* advance(60_000);
          return { seen, sent: sent.length, over: [yield* usedOn(file, "read"), yield* usedOn(file, "send")] };
        }),
      ),
    );
    expect(observed).toEqual({ seen: Array.from({ length: 12 }, () => ({ cut: true, exact: true })), sent: 14, over: [{ places: 0, day: 14 }, { places: 0, day: 14 }] });
  });

  test("a resumed write books the requests an abandoned call left unbooked before it reserves again", async () => {
    const run = (limits: Limits) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          yield* Effect.scoped(
            Effect.gen(function* () {
              const paused = yield* pausing(origin.executor, "conversation.live", true);
              const call = callOf(yield* dispatcherOf(journal, paused.executor, {}, session, limits));
              yield* Effect.forkDetach(call("message_send", { text: "hello", intentId: "a" }));
              yield* paused.reached;
            }),
          );
          const abandoned = origin.sent().length;
          const retry = yield* callOf(yield* dispatcherOf(journal, origin.executor, {}, session, limits))("message_send", { text: "hello", intentId: "a" });
          return { abandoned, retry, sentByRetry: origin.sent().length - abandoned, ...(yield* ledger(journal, sends)) };
        }),
      );
    const observed = await Promise.all([run(limitsOf()), run(limitsOf({ routeLimit: 3, dayLimit: 3 }))]);
    expect(observed).toMatchObject([
      { abandoned: 1, retry: { result: { text: "sent" } }, sentByRetry: 3, spent: { class: 1, route: 4, day: 4 }, history: [1, 3], claims: [["settled", "committed"]] },
      { abandoned: 1, retry: { error: { class: "RateLimited" } }, sentByRetry: 0, spent: { class: 1, route: 3, day: 3 }, history: [1], claims: [["claimed", null]] },
    ]);
  });

  test("a write interrupted after its mutation reached the origin keeps all its requests in the history and never sends again", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const paused = yield* pausing(origin.executor, "message.send", true);
        const call = callOf(yield* dispatcherOf(journal, paused.executor));
        const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "m" }));
        yield* paused.reached;
        yield* Fiber.interrupt(first);
        yield* Effect.orDie(journal.recover);
        const recovered = yield* ledger(journal, sends);
        const results = (yield* Effect.orDie(journal.extract(session.account))).map(({ result }) => result);
        const before = origin.sent().length;
        const retry = yield* call("message_send", { text: "hello", intentId: "m" });
        return { recovered, results, retry, sentByRetry: origin.sent().length - before };
      }),
    );
    expect(observed).toEqual({
      recovered: { spent: { class: 1, route: 3, day: 3 }, history: [3], claims: [["dispatched", "maybe_committed"]] },
      results: ["outcomeUnknown"],
      retry: unknownOutcome,
      sentByRetry: 0,
    });
  });

  test("a write recovered unsent, resumed and cut again before or after its mutation reached the origin carries the time of the second recovery", async () => {
    const run = (operation: string) =>
      scratch((file) =>
        runAt(
          Effect.gen(function* () {
            const origin = makeOrigin(site());
            const cut = (at: string, recover: boolean) =>
              withJournal(file, (journal) =>
                Effect.gen(function* () {
                  if (recover) yield* Effect.orDie(journal.recover);
                  const paused = yield* pausing(origin.executor, at, true);
                  yield* Effect.forkDetach(callOf(yield* dispatcherOf(journal, paused.executor))("message_send", { text: "hello", intentId: "k" }));
                  yield* paused.reached;
                }),
              );
            const attempt = withJournal(file, (journal) => Effect.map(journal.attemptByIntent(session.account, session.scope, "k"), Option.getOrUndefined));
            yield* withJournal(file, () => Effect.void, { generation: "fresh" });
            yield* cut("conversation.live", false);
            yield* advance(1000);
            yield* cut(operation, true);
            const resumed = yield* attempt;
            yield* advance(1000);
            yield* withJournal(file, (journal) => Effect.orDie(journal.recover));
            return { resumed, recovered: yield* attempt };
          }),
        ),
      );
    expect(await Promise.all([run("message.send"), run("conversation.live")])).toEqual([
      { resumed: { id: expect.any(String), tool: "message_send", attempt: { state: "pending" }, settledAt: null }, recovered: { id: expect.any(String), tool: "message_send", attempt: { state: "maybe_committed", retry: "check_first" }, settledAt: start + 2000 } },
      { resumed: { id: expect.any(String), tool: "message_send", attempt: { state: "pending" }, settledAt: null }, recovered: { id: expect.any(String), tool: "message_send", attempt: { state: "not_sent", retry: "as_is" }, settledAt: start + 2000 } },
    ]);
  });

  test("a write resumed on a later day moves its reservation into that day", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const paused = yield* pausing(origin.executor, "csrf.token");
        const call = callOf(yield* dispatcherOf(journal, paused.executor));
        const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "k" }));
        yield* paused.reached;
        yield* Fiber.interrupt(first);
        const before = (yield* ledger(journal, sends)).spent.day;
        yield* advance(day);
        const retry = yield* call("message_send", { text: "hello", intentId: "k" });
        return { before, retry, sent: origin.sent().length, after: (yield* ledger(journal, sends)).spent };
      }),
    );
    expect(observed).toEqual({ before: 3, retry: { result: { text: "sent" } }, sent: 4, after: { class: 0, route: 3, day: 3 } });
  });

  test("a retry of a held write across the day boundary leaves its reservation in the first day", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const reached = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const lease: ExecutorLease["Service"] = { acquire: () => Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(gate)), Effect.succeed(origin.executor)) };
        const paused = { reached: Deferred.await(reached), open: Deferred.succeed(gate, undefined) };
        const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, session, limitsOf(), always, lease));
        const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "d" }));
        yield* paused.reached;
        const dayOf = Effect.map(ledger(journal, sends), ({ spent }) => spent.day);
        const before = yield* dayOf;
        yield* advance(day);
        const retrying = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "d" }));
        for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
        const retried = yield* dayOf;
        yield* paused.open;
        const finished = { first: yield* Fiber.join(first), retry: yield* Fiber.join(retrying), day: yield* dayOf };
        yield* TestClock.setTime(start);
        return { retry: finished.retry, days: { before, retried, finished: finished.day, first: yield* dayOf }, first: finished.first, sent: origin.sent().length };
      }),
    );
    expect(observed).toEqual({
      retry: { result: { duplicateOf: expect.any(String), outcome: "committed" } },
      days: { before: 3, retried: 0, finished: 0, first: 3 },
      first: { result: { text: "sent" } },
      sent: 3,
    });
  });

  test("a call completed more than 30 days after another leaves only its own row in the stored history", async () => {
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const call = callOf(yield* dispatcherOf(journal, makeOrigin(site()).executor));
                yield* call("conversation_read", {});
                yield* advance(historySpan + 1);
                yield* call("conversation_read", {});
              }),
            { generation: "fresh" },
          );
          return yield* Effect.orDie(storedHistory(file));
        }),
      ),
    );
    expect(observed).toEqual([start + historySpan + 1]);
  });

  test("a resumed write waits out an active cooldown with no request and no change to its claim, and a settled duplicate still returns its receipt", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const paused = yield* pausing(origin.executor, "csrf.token");
        const call = callOf(yield* dispatcherOf(journal, paused.executor));
        const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "r" }));
        yield* paused.reached;
        yield* Fiber.interrupt(first);
        const done = yield* call("message_send", { text: "done", intentId: "s" });
        yield* Effect.orDie(journal.coolDown(session.account, fixture, { until: start + 120_000, untilOrigin: "provider" }));
        const before = { sent: origin.sent().length, ...(yield* ledger(journal, sends)) };
        const resumed = yield* call("message_send", { text: "hello", intentId: "r" });
        const duplicate = yield* call("message_send", { text: "done", intentId: "s" });
        const after = { sent: origin.sent().length, ...(yield* ledger(journal, sends)) };
        const settled = (yield* Effect.orDie(journal.claims)).find(({ state }) => state === "settled")?.id ?? "";
        return { done, resumed, duplicate, settled, before, after };
      }),
    );
    expect(observed).toEqual({
      done: { result: { text: "sent" } },
      resumed: cooldown("2026-12-10T09:02:00.000Z"),
      duplicate: { result: { duplicateOf: observed.settled, outcome: "committed" } },
      settled: observed.settled,
      before: observed.before,
      after: observed.before,
    });
    expect(observed.before.claims.map((claim) => claim.join(" ")).toSorted()).toEqual(["claimed ", "settled committed"]);
  });

  test("a settled call charges only the requests it sent and returns the rest of its reservation", async () => {
    const short = await staged(
      site(({ request }) => (request.operation === "conversation.list" ? ok(keys(5)) : undefined)),
      ({ call, origin, journal }) => Effect.gen(function* () {
        const outcome = yield* call("conversation_list", {});
        return { outcome, sent: origin.sent().length, ...(yield* ledger(journal, { class: "read", route: "read" })) };
      }),
      { list: { invocation: 10, roles: { "conversation.list": 1, "conversation.read": 2 } } },
    );
    const full = await staged(site(), ({ call, origin, journal }) =>
      Effect.gen(function* () {
        const outcome = yield* call("message_send", { text: "hello" });
        return { outcome, sent: origin.sent().length, ...(yield* ledger(journal, sends)) };
      }),
    );
    expect({ short, full }).toEqual({
      short: { outcome: tooLarge, sent: 3, spent: { class: 1, route: 3, day: 3 }, history: [3], claims: [["settled", "rejected"]] },
      full: { outcome: { result: { text: "sent" } }, sent: 3, spent: { class: 1, route: 3, day: 3 }, history: [3], claims: [["settled", "committed"]] },
    });
  });
});

const leasing = (executor: Executor) => {
  let acquired = 0;
  let failing = false;
  const service: ExecutorLease["Service"] = {
    acquire: () =>
      Effect.suspend(() => {
        acquired += 1;
        return failing ? Effect.fail(new SessionUnavailable({ account: session.account })) : Effect.succeed(executor);
      }),
  };
  return {
    service,
    acquired: () => acquired,
    fail: Effect.sync(() => {
      failing = true;
    }),
  };
};

const leasedStage = <A, E>(answer: (sent: Sent) => Answer, use: (stage: Stage & { readonly lease: ReturnType<typeof leasing> }) => Effect.Effect<A, E>) =>
  scratch((file) =>
    runAt(
      withJournal(
        file,
        (journal) =>
          Effect.gen(function* () {
            const origin = makeOrigin(answer);
            const lease = leasing(origin.executor);
            const dispatcher = yield* dispatcherOf(journal, origin.executor, {}, session, limitsOf(), always, lease.service);
            return yield* use({ call: callOf(dispatcher), origin, journal, lease });
          }),
        { generation: "fresh" },
      ),
    ),
  );

const pausedAt = (pauseAt: (sent: Sent) => boolean, answer: (sent: Sent) => Answer = site()) => {
  let paused = false;
  const pause = Effect.sync(() => {
    paused = true;
  });
  const whileOpen: WhileOpen = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.suspend((): Effect.Effect<A, E | AccountPaused, R> => (paused ? Effect.fail(new AccountPaused({ account: session.account })) : work));
  return {
    pause,
    bound: { ...session, whileOpen },
    answer: (sent: Sent) => {
      const reply = answer(sent);
      if (pauseAt(sent)) paused = true;
      return reply;
    },
  };
};

const markedAt = () => {
  let marked = false;
  const unmarked = Effect.suspend(() => (marked ? Effect.fail(new AccountMarked({ account: session.account, mark: "AccountCheckpoint" })) : Effect.void));
  return { mark: Effect.sync(() => void (marked = true)), bound: { ...session, unmarked } };
};

const atCheckpoint = { error: { class: "AccountCheckpoint", code: "account_checkpoint", nextAction: { kind: "ask_the_user" } } };

const accountPaused = { error: { class: "AccountPaused", code: "account_paused", nextAction: { kind: "ask_the_user" } } };

describe("the check that a lease gets", () => {
  const cooldown = { until: start + 120_000, untilOrigin: "provider" } as const;
  const changes = {
    pause: () => {
      const { bound, pause } = pausedAt(() => false);
      return { bound, change: pause };
    },
    mark: () => {
      const { mark, bound } = markedAt();
      return { bound, change: mark };
    },
    withdrawal: () => {
      let withdrawn = false;
      const unmarked = Effect.suspend(() => (withdrawn ? Effect.fail(new RecipeWithdrawn({ account: session.account })) : Effect.void));
      return { bound: { ...session, unmarked }, change: Effect.sync(() => void (withdrawn = true)) };
    },
    cooldown: (journal: Journal) => ({ bound: session, change: Effect.orDie(journal.coolDown(session.account, fixture, cooldown)) }),
  };

  test.each([
    ["pause", "AccountPaused", "AccountPaused"],
    ["mark", "AccountMarked", "AccountCheckpoint"],
    ["withdrawal", "RecipeWithdrawn", "RecipeRemoved"],
    ["cooldown", "CoolingDown", "Cooldown"],
  ] as const)("fails after a %s that comes while the lease is taken, and the write stays unsent and repeatable", async (kind, failure, error) => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const { bound, change } = changes[kind](journal);
        const checked: Array<string> = [];
        const noting = ({ unpaused }: LeaseCheck) => Effect.tapError(Effect.tap(unpaused, () => Effect.sync(() => void checked.push("open"))), ({ _tag }) => Effect.sync(() => void checked.push(_tag)));
        const lease: ExecutorLease["Service"] = { acquire: (_, check) => Effect.as(Effect.andThen(noting(check), Effect.andThen(change, noting(check))), origin.executor) };
        const answer = yield* callOf(yield* dispatcherOf(journal, origin.executor, {}, bound, limitsOf(), always, lease))("message_send", { text: "hello" });
        return { checked, answer, sent: origin.sent().length, claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ checked: ["open", failure], answer: { error: expect.objectContaining({ class: error }) }, sent: 0, claims: [["released", "not_sent"]] });
  });

  test("a lease that may not reach the origin leaves the write unsent and repeatable", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const lease: ExecutorLease["Service"] = { acquire: () => Effect.fail(new OriginDenied({ operation: "message.send" })) };
        const answer = yield* callOf(yield* dispatcherOf(journal, origin.executor, {}, session, limitsOf(), always, lease))("message_send", { text: "hello" });
        return { answer, sent: origin.sent().length, claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ answer: { error: expect.objectContaining({ class: "OriginDenied" }) }, sent: 0, claims: [["released", "not_sent"]] });
  });
});

describe("a pause of the account during a dispatch", () => {
  test("D13: a paused account answers no read, neither from a stored answer nor from the site, and leaves no claim", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const lease = leasing(origin.executor);
        const readAt = yield* Clock.currentTimeMillis;
        const answers = MirrorAnswers.of({ get: () => Effect.succeed(Option.some({ digest: "d", body: { id: "stored" }, readAt, epoch: 0 })), update: () => Effect.void });
        const { bound, pause } = pausedAt(() => false);
        const dispatcher = yield* makeDispatcher<Tools>(
          journal,
          settingsOf(limitsOf(), always),
          {
            message_send: writeBinding,
            conversation_read: { ...readBinding({ invocation: 1, roles: { "conversation.read": 1 } }), mirror: { entity: "conversation", digest: "d", key: () => "c", maxAgeMs: 60_000, owns: () => true, scope: "conversation", text: () => "", attribution: () => ({ author: null }) } },
          },
          bound,
        ).pipe(Effect.provideService(ExecutorLease, lease.service), Effect.provideService(MirrorAnswers, answers), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)));
        const open = yield* callOf(dispatcher)("conversation_read", {});
        yield* pause;
        const stored = yield* callOf(dispatcher)("conversation_read", {});
        const live = yield* callOf(dispatcher)("conversation_read", { fresh: true });
        return { open, stored, live, acquired: lease.acquired(), sent: origin.sent().length, claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ open: { result: { id: "stored" } }, stored: accountPaused, live: accountPaused, acquired: 0, sent: 0, claims: [] });
  });

  test("a pause in the reply of the token read stops the write before its preparation, and one in the preparation stops it before its marker", async () => {
    const written = (at: "token" | "preparation") =>
      fresh((journal) =>
        Effect.gen(function* () {
          const { answer, bound, pause } = pausedAt(({ request }) => at === "token" && request.operation === "csrf.token");
          const origin = makeOrigin(answer);
          let prepared = 0;
          const executor: Executor = {
            ...origin.executor,
            prepare: () =>
              Effect.andThen(
                Effect.sync(() => {
                  prepared += 1;
                }),
                pause,
              ),
          };
          const outcome = yield* callOf(yield* dispatcherOf(journal, executor, {}, bound))("message_send", { text: "hello", intentId: "intent-1" });
          return { outcome, prepared, operations: origin.sent().map(({ request }) => request.operation), mutations: origin.mutations(), claims: yield* claimsOf(journal) };
        }),
      );
    const stopped = (prepared: number): Awaited<ReturnType<typeof written>> => ({ outcome: accountPaused, prepared, operations: ["conversation.live", "csrf.token"], mutations: 0, claims: [["released", "not_sent"]] });
    expect([await written("token"), await written("preparation")]).toEqual([stopped(0), stopped(1)]);
  });

  test("a write that nobody wants any more right before its send is not sent, and the same call goes out once later", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        let isWanted = true;
        let wants = false;
        const executor: Executor = { ...origin.executor, prepare: () => Effect.sync(() => void (isWanted = wants)) };
        const call = callOf(yield* dispatcherOf(journal, executor, {}, { ...session, wanted: Effect.sync(() => isWanted) }));
        const send = call("message_send", { text: "hello", intentId: "intent-1" });
        const left = { outcome: yield* send, mutations: origin.mutations(), claims: yield* claimsOf(journal) };
        wants = true;
        return { left, later: yield* send, mutations: origin.mutations() };
      }),
    );
    expect(observed).toEqual({
      left: { outcome: expect.objectContaining({ error: expect.objectContaining({ class: "CallerLeft" }) }), mutations: 0, claims: [["released", "not_sent"]] },
      later: { result: { text: "sent" } },
      mutations: 1,
    });
  });

  test("a running read that a hold reaches right before its request waits for the hold, and names the pause when the account is paused too", async () => {
    const reached = (paused: boolean) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          const { bound, pause } = pausedAt(() => false);
          const held = Effect.orDie(journal.coolDown(session.account, fixture, { until: start + 120_000, untilOrigin: "provider" }));
          const stopping = Effect.andThen(held, paused ? pause : Effect.void);
          const executor: Executor = { ...origin.executor, read: (request) => Effect.andThen(stopping, Effect.andThen(request.unpaused ?? Effect.void, origin.executor.read(request))) };
          return { outcome: yield* callOf(yield* dispatcherOf(journal, executor, {}, bound))("conversation_read", {}), sent: origin.sent().length };
        }),
      );
    expect({ held: await reached(false), both: await reached(true) }).toEqual({ held: { outcome: cooldown("2026-12-10T09:02:00.000Z"), sent: 0 }, both: { outcome: accountPaused, sent: 0 } });
  });

  test("a pause in the reply of the first request of a read sends none of the others and counts the one", async () => {
    const { answer, bound } = pausedAt(({ request }) => request.operation === "conversation.list");
    const observed = await staged(
      answer,
      ({ call, origin, journal }) =>
        Effect.gen(function* () {
          const outcome = yield* call("conversation_list", {});
          return { outcome, operations: origin.sent().map(({ request }) => request.operation), claims: yield* claimsOf(journal) };
        }),
      {},
      bound,
    );
    expect(observed).toEqual({ outcome: accountPaused, operations: ["conversation.list"], claims: [["settled", "rejected"]] });
  });

  test("a new write on a paused account names the pause, not the limit that is used up", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const { bound, pause } = pausedAt(() => false);
        const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, bound, limitsOf({ classLimit: 0 })));
        const open = yield* call("message_send", { text: "hello" });
        yield* pause;
        return { open, paused: yield* call("message_send", { text: "hello" }), sent: origin.sent().length };
      }),
    );
    expect(observed).toMatchObject({ open: { error: { class: "RateLimited" } }, paused: accountPaused, sent: 0 });
  });

  test("a pause after the admission starts no browser and releases the claim", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const lease = leasing(origin.executor);
        const { bound, pause } = pausedAt(() => false);
        const store: Journal = { ...journal, admit: (...args) => Effect.tap(journal.admit(...args), () => pause) };
        const call = callOf(yield* dispatcherOf(store, origin.executor, {}, bound, limitsOf(), always, lease.service));
        return { outcome: yield* call("conversation_read", {}), acquired: lease.acquired(), sent: origin.sent().length, claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ outcome: accountPaused, acquired: 0, sent: 0, claims: [["released", "not_sent"]] });
  });

  test("a write that a mark stops before anything has left gives back its unit, and a read whose probe has left keeps it", async () => {
    const stopped = (tool: "message_send" | "conversation_read", performing: (inner: Executor, mark: Effect.Effect<void>) => Executor, names: Parameters<typeof ledger>[1]) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          const { mark, bound } = markedAt();
          const outcome = yield* callOf(yield* dispatcherOf(journal, performing(origin.executor, mark), {}, bound))(tool, tool === "message_send" ? { text: "hello" } : {});
          const { spent } = yield* ledger(journal, names);
          return { outcome, spent, sent: origin.sent().map(({ request }) => request.operation) };
        }),
      );
    const looks = ({ unpaused = Effect.void }: SessionRequest) => unpaused;
    const write = await stopped("message_send", (inner, mark) => ({ ...inner, write: (request) => Effect.andThen(Effect.andThen(mark, looks(request)), inner.write(request)) }), sends);
    const read = await stopped("conversation_read", (inner, mark) => ({ ...inner, read: (request) => Effect.andThen(Effect.andThen(Effect.andThen(looks(request), mark), looks(request)), inner.read(request)) }), { class: "read", route: "read" });
    expect({ write, read }).toEqual({
      write: { outcome: atCheckpoint, spent: { class: 1, route: 2, day: 2 }, sent: ["conversation.live", "csrf.token"] },
      read: { outcome: atCheckpoint, spent: { class: 1, route: 1, day: 1 }, sent: [] },
    });
  });

  test("a mark and a hold that come while the browser starts name the mark, and nothing is sent", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const { mark, bound } = markedAt();
        const held = Effect.orDie(journal.coolDown(session.account, fixture, { until: start + 120_000, untilOrigin: "provider" }));
        const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, bound, limitsOf(), always, { acquire: () => Effect.as(Effect.andThen(mark, held), origin.executor) }));
        return { outcome: yield* call("conversation_read", {}), sent: origin.sent().length };
      }),
    );
    expect(observed).toEqual({ outcome: atCheckpoint, sent: 0 });
  });

  test("a browser that a mark ends before a read or before the preparation of a write names the mark, and the write stays repeatable", async () => {
    const lost = new SessionUnavailable({ account: session.account });
    const reading = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const { mark, bound } = markedAt();
        const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, bound, limitsOf(), always, { acquire: () => Effect.andThen(mark, Effect.fail(lost)) }));
        return { outcome: yield* call("conversation_read", {}), sent: origin.sent().length, claims: yield* claimsOf(journal) };
      }),
    );
    const writing = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const { mark, bound } = markedAt();
        const executor: Executor = {
          ...origin.executor,
          read: (request) => Effect.tap(origin.executor.read(request), () => (request.operation === "csrf.token" ? mark : Effect.void)),
          prepare: () => Effect.fail(lost),
        };
        const outcome = yield* callOf(yield* dispatcherOf(journal, executor, {}, bound))("message_send", { text: "hello" });
        return { outcome, mutations: origin.mutations(), claims: yield* claimsOf(journal) };
      }),
    );
    expect({ reading, writing }).toEqual({
      reading: { outcome: atCheckpoint, sent: 0, claims: [["released", "not_sent"]] },
      writing: { outcome: atCheckpoint, mutations: 0, claims: [["released", "not_sent"]] },
    });
  });

  test("a mark after the admission starts no browser and releases the claim, and a hold or a pause beside it gives way to the mark or hides it", async () => {
    const marked = (beside: "nothing" | "hold" | "pause") =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          const lease = leasing(origin.executor);
          const { bound, pause } = pausedAt(() => false);
          let mark = false;
          const unmarked = Effect.suspend(() => (mark ? Effect.fail(new AccountMarked({ account: session.account, mark: "AccountCheckpoint" })) : Effect.void));
          const stopping = Effect.gen(function* () {
            mark = true;
            if (beside === "hold") yield* Effect.orDie(journal.coolDown(session.account, fixture, { until: start + 120_000, untilOrigin: "provider" }));
            if (beside === "pause") yield* pause;
          });
          const store: Journal = { ...journal, admit: (...args) => Effect.tap(journal.admit(...args), () => stopping) };
          const call = callOf(yield* dispatcherOf(store, origin.executor, {}, { ...bound, unmarked }, limitsOf(), always, lease.service));
          const outcome = yield* call("conversation_read", {});
          return { outcome: "error" in outcome ? outcome.error : outcome, acquired: lease.acquired(), sent: origin.sent().length, ...(yield* ledger(journal, { class: "read", route: "read" })) };
        }),
      );
    const stopped = (mark: string): Awaited<ReturnType<typeof marked>> => ({ outcome: expect.objectContaining({ class: mark }), acquired: 0, sent: 0, spent: { class: 0, route: 0, day: 0 }, history: [], claims: [["released", "not_sent"]] });
    expect([await marked("nothing"), await marked("hold"), await marked("pause")]).toEqual([stopped("AccountCheckpoint"), stopped("AccountCheckpoint"), stopped("AccountPaused")]);
  });

  test.each([
    ["its result and its receipt", undefined, { result: { text: "sent" } }, (id: string) => ({ result: { duplicateOf: id, outcome: "committed" } }), ["settled", "committed"]],
    ["its unknown outcome after a lost reply", "lost", unknownOutcome, () => unknownOutcome, ["dispatched", "maybe_committed"]],
  ] as const)("a pause between the marker of a write and its reply leaves the write %s, and a new write ends as not sent and uses up nothing", async (_, reply, outcome, again, claim) => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site(({ effect }) => (effect === "write" ? reply : undefined)));
        const { bound, pause } = pausedAt(() => false);
        const atSite = yield* pausing(origin.executor, "message.send");
        const lease = leasing(atSite.executor);
        const call = callOf(yield* dispatcherOf(journal, atSite.executor, {}, bound, limitsOf(), always, lease.service));
        const writing = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "intent-1" }));
        yield* atSite.reached;
        yield* pause;
        yield* advance(1);
        const before = (yield* ledger(journal, sends)).spent;
        const others = [yield* call("message_send", { text: "bye", intentId: "intent-2" }), yield* call("conversation_read", {})];
        const after = (yield* ledger(journal, sends)).spent;
        yield* atSite.open;
        const first = yield* Fiber.join(writing);
        const repeated = yield* call("message_send", { text: "hello", intentId: "intent-1" });
        const [written, refused] = yield* Effect.orDie(journal.claims);
        const attempt = Option.getOrUndefined(yield* Effect.orDie(journal.attemptOf(refused?.id ?? "")));
        return { first, others, repeated, id: written?.id ?? "", attempt, used: JSON.stringify(after) === JSON.stringify(before) ? "nothing" : { before, after }, acquired: lease.acquired(), operations: origin.sent().map(({ request }) => request.operation), claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({
      first: outcome,
      others: [accountPaused, accountPaused],
      repeated: again(observed.id),
      id: observed.id,
      attempt: { state: "not_sent", retry: "as_is" },
      used: "nothing",
      acquired: 1,
      operations: ["conversation.live", "csrf.token", "message.send"],
      claims: [[...claim], ["released", "not_sent"]],
    });
  });
});

describe("the executor lease", () => {
  const breaking = (journal: Journal, limits: Limits) =>
    Effect.gen(function* () {
      const origin = makeOrigin(site());
      let broken = true;
      const lease: ExecutorLease["Service"] = { acquire: () => Effect.suspend(() => (broken ? Effect.die(new Error("The session broke.")) : Effect.succeed(origin.executor))) };
      const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, session, limits, always, lease));
      const repair = Effect.sync(() => {
        broken = false;
      });
      return { call, repair, origin };
    });

  test("a duplicate and a recorded unknown answer while the lease fails on use, with no acquisition and no request", async () => {
    const observed = await leasedStage(
      site(({ request }) => (request.operation === "message.send" && request.body?.includes("lost") === true ? "lost" : undefined)),
      ({ call, origin, lease }) =>
        Effect.gen(function* () {
          const first = yield* call("message_send", { text: "hello" });
          yield* call("message_send", { text: "lost" });
          const before = { acquired: lease.acquired(), sent: origin.sent().length };
          yield* lease.fail;
          const duplicate = yield* call("message_send", { text: "hello" });
          const unknown = yield* call("message_send", { text: "lost" });
          return { first, duplicate, unknown, acquired: lease.acquired() - before.acquired, sent: origin.sent().length - before.sent };
        }),
    );
    expect(observed).toMatchObject({ first: { result: { text: "sent" } }, duplicate: { result: { outcome: "committed" } }, unknown: unknownOutcome, acquired: 0, sent: 0 });
  });

  test("a lease failure after the claim releases the markerless claim as not_sent, refunds its units and sends no prerequisite", async () => {
    const observed = await leasedStage(site(), ({ call, origin, journal, lease }) =>
      Effect.gen(function* () {
        yield* lease.fail;
        const write = yield* call("message_send", { text: "hello" });
        const read = yield* call("conversation_read", {});
        const claims = yield* Effect.orDie(journal.claims);
        const attempts = yield* Effect.forEach(claims, ({ id }) => Effect.map(Effect.orDie(journal.attemptOf(id)), Option.getOrUndefined));
        return { write, read, sent: origin.sent().length, sends: yield* ledger(journal, sends), reads: yield* ledger(journal, { class: "read", route: "read" }), attempts };
      }),
    );
    expect(observed).toMatchObject({
      write: { error: { class: "SessionUnavailable" } },
      read: { error: { class: "SessionUnavailable" } },
      sent: 0,
      sends: { spent: { class: 0, route: 0, day: 0 }, claims: [["released", "not_sent"], ["released", "not_sent"]] },
      reads: { spent: { class: 0, route: 0, day: 0 } },
      attempts: [{ state: "not_sent", retry: "as_is" }, { state: "not_sent", retry: "as_is" }],
    });
  });

  test("a read whose session broke with a defect gives its places back at once", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const { call, repair } = yield* breaking(journal, limitsOf({ routeLimit: 1 }));
        const first = yield* Effect.exit(call("conversation_read", {}));
        const claims = yield* claimsOf(journal);
        yield* repair;
        return { died: Exit.isFailure(first) && Cause.hasDies(first.cause), claims, next: yield* call("conversation_read", {}) };
      }),
    );
    expect(observed).toEqual({ died: true, claims: [["released", "not_sent"]], next: { result: { id: "c" } } });
  });

  test("a write whose session broke with a defect keeps its attempt, and its repeat with or without an intent id sends it once", async () => {
    const run = (input: Json) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const { call, repair, origin } = yield* breaking(journal, limitsOf());
          const first = yield* Effect.exit(call("message_send", input));
          const [attempt] = yield* Effect.orDie(journal.claims);
          yield* repair;
          const repeats = [yield* call("message_send", input), yield* call("message_send", input)];
          return { died: Exit.isFailure(first) && Cause.hasDies(first.cause), repeats, kept: { result: { duplicateOf: attempt?.id ?? "", outcome: "committed" } }, mutations: origin.mutations(), claims: yield* claimsOf(journal) };
        }),
      );
    for (const input of [{ text: "hello" }, { text: "hello", intentId: "k" }]) {
      const { kept, ...observed } = await run(input);
      expect(observed).toEqual({ died: true, repeats: [{ result: { text: "sent" } }, kept], mutations: 1, claims: [["settled", "committed"]] });
    }
  });

  test("an equal write during a running one waits for it and returns its record without a second send", async () => {
    const observed = await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const origin = makeOrigin(site());
              const pause = yield* pausing(origin.executor, "message.send", true);
              const dispatcher = yield* dispatcherOf(journal, pause.executor);
              const call = callOf(dispatcher);
              const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "k1" }));
              yield* pause.reached;
              const second = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "k1" }));
              for (let turn = 0; turn < 200; turn += 1) yield* Effect.yieldNow;
              yield* pause.open;
              return { first: yield* Fiber.join(first), second: yield* Fiber.join(second), mutations: origin.mutations() };
            }),
          { generation: "fresh" },
        ),
      ),
    );
    expect(observed).toMatchObject({ first: { result: { text: "sent" } }, second: { result: { outcome: "committed" } }, mutations: 1 });
  });
});

describe("the repeat of a write that never left", () => {
  const hello = { text: "hello", intentId: "intent-1" };
  const sent = { result: { text: "sent" } };
  const receipt = { result: { duplicateOf: expect.any(String), outcome: "committed" } };
  const noSession = new SessionUnavailable({ account: session.account });

  type Circumstances = { readonly lease?: LeaseFailure; readonly schedule: Schedule; readonly authorities: Authorities };

  const calm: Circumstances = { schedule: openSchedule, authorities: granted };

  const changing = (journal: Journal, first: Circumstances, limits: Limits = limitsOf()) =>
    Effect.gen(function* () {
      let current = first;
      const origin = makeOrigin(site());
      const lease: ExecutorLease["Service"] = { acquire: () => Effect.suspend(() => (current.lease === undefined ? Effect.succeed(origin.executor) : Effect.fail(current.lease))) };
      const bound = { ...session, authorities: fencedBy(Effect.sync(() => current.authorities)) };
      const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, bound, limits, Effect.sync(() => current.schedule), lease));
      const become = (next: Circumstances) =>
        Effect.sync(() => {
          current = next;
        });
      const delivered = () => origin.sent().flatMap(({ effect, request }) => (effect === "write" ? [request.body] : []));
      return { call, become, delivered };
    });

  const kinds = (journal: Journal) => Effect.map(claimsOf(journal), (claims) => claims.map((claim) => claim.join(" ")).toSorted());

  test("a read and a write whose Chrome cannot load the site give NetworkUnavailable and send nothing, and the same calls answer once the site is back", async () => {
    const seen = await fresh((journal) =>
      Effect.gen(function* () {
        const { call, become, delivered } = yield* changing(journal, { ...calm, lease: new ReplyLost({ operation: "page" }) });
        const both = Effect.all([call("conversation_read", {}), call("message_send", hello)]);
        const away = (yield* both).map((outcome) => ("error" in outcome ? outcome.error : outcome));
        const claims = yield* Effect.orDie(journal.claims);
        const attempts = yield* Effect.forEach(claims, ({ id }) => Effect.map(Effect.orDie(journal.attemptOf(id)), Option.getOrUndefined));
        const stored = yield* claimsOf(journal);
        const unsent = delivered().length;
        yield* become(calm);
        return { away, stored, attempts, unsent, back: yield* both, last: yield* call("message_send", hello), sent: delivered().length };
      }),
    );
    const away = expect.objectContaining({ class: "NetworkUnavailable" });
    const notSent = { state: "not_sent", retry: "as_is" } as const;
    expect(seen).toEqual({ away: [away, away], stored: [["released", "not_sent"], ["released", "not_sent"]], attempts: [notSent, notSent], unsent: 0, back: [{ result: { id: "c" } }, sent], last: receipt, sent: 1 });
  });

  test("a repeat gets the reason that still holds, sends nothing while it holds, sends once after it ends and then gets the receipt", async () => {
    const closed: Schedule = { on: true, closedDates: [], rules: [{ weekdays: ["friday"], start: "09:00", end: "10:00", zone: "Etc/UTC", interval: 1, anchor: "2026-12-07" }] };
    const run = (reason: Circumstances, before: (stage: { readonly journal: Journal; readonly call: Stage["call"] }) => Effect.Effect<unknown> = () => Effect.void) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const { call, become, delivered } = yield* changing(journal, { ...calm, lease: noSession }, limitsOf({ routeLimit: 3 }));
          const first = yield* call("message_send", hello);
          yield* become(calm);
          yield* before({ journal, call });
          yield* become(reason);
          const others = delivered().length;
          const repeats = [yield* call("message_send", hello), yield* call("message_send", hello)].map((outcome) => ("error" in outcome ? outcome.error : outcome));
          const meanwhile = delivered().length - others;
          yield* become(calm);
          yield* advance(60_000);
          return { first, repeats, meanwhile, after: yield* call("message_send", hello), last: yield* call("message_send", hello), sent: delivered().length - others };
        }),
      );
    const observed = {
      SessionUnavailable: await run({ ...calm, lease: noSession }),
      AccountPaused: await run({ ...calm, lease: new AccountPaused({ account: session.account }) }),
      GrantDenied: await run({ ...calm, authorities: revoked }),
      OutsideSchedule: await run({ ...calm, schedule: closed }),
      Cooldown: await run(calm, ({ journal }) => Effect.orDie(journal.coolDown(session.account, fixture, { until: start + 60_000, untilOrigin: "provider" }))),
      RateLimited: await run(calm, ({ call }) => call("message_send", { text: "another" })),
    };
    const expected = (reason: string) => ({
      first: { error: expect.objectContaining({ class: "SessionUnavailable" }) },
      repeats: [expect.objectContaining({ class: reason }), expect.objectContaining({ class: reason })],
      meanwhile: 0,
      after: sent,
      last: receipt,
      sent: 1,
    });
    expect(observed).toEqual({
      SessionUnavailable: expected("SessionUnavailable"),
      AccountPaused: expected("AccountPaused"),
      GrantDenied: expected("GrantDenied"),
      OutsideSchedule: expected("OutsideSchedule"),
      Cooldown: expected("Cooldown"),
      RateLimited: expected("RateLimited"),
    });
  });

  test("a repeat with changed text is refused and sends nothing, and the first text still goes out once", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const { call, become, delivered } = yield* changing(journal, { ...calm, lease: noSession });
        yield* call("message_send", hello);
        yield* become(calm);
        const changed = yield* call("message_send", { ...hello, text: "bye" });
        const before = delivered().length;
        return { changed, before, same: yield* call("message_send", hello), delivered: delivered() };
      }),
    );
    expect(observed).toEqual({ changed: { error: expect.objectContaining({ class: "InputInvalid", details: { paths: [], reason: "intentConflict" } }) }, before: 0, same: sent, delivered: ['{"text":"hello"}'] });
  });

  test("a write sent at its third attempt is counted like one write, plus the read an unsent attempt had made", async () => {
    const run = (failed: string) =>
      fresh((journal) =>
        Effect.gen(function* () {
          let failing = true;
          const origin = makeOrigin(site(({ request }) => (failing && request.operation === failed ? new SessionUnavailable({ account: session.account }) : undefined)));
          const lease: ExecutorLease["Service"] = { acquire: () => Effect.suspend(() => (failing && failed === "lease" ? Effect.fail(noSession) : Effect.succeed(origin.executor))) };
          const call = callOf(yield* dispatcherOf(journal, origin.executor, {}, session, limitsOf(), always, lease));
          yield* call("message_send", hello);
          yield* call("message_send", hello);
          const unsent = (yield* ledger(journal, sends)).spent;
          failing = false;
          yield* call("message_send", hello);
          return { unsent, spent: (yield* ledger(journal, sends)).spent, mutations: origin.mutations() };
        }),
      );
    expect({ lease: await run("lease"), live: await run("conversation.live") }).toEqual({
      lease: { unsent: { class: 0, route: 0, day: 0 }, spent: { class: 1, route: 3, day: 3 }, mutations: 1 },
      live: { unsent: { class: 0, route: 2, day: 2 }, spent: { class: 1, route: 5, day: 5 }, mutations: 1 },
    });
  });

  test("two repeats at once after a restart send once, and the second gets the receipt of the first", async () => {
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* withJournal(file, (journal) => Effect.flatMap(changing(journal, { ...calm, lease: noSession }), ({ call }) => call("message_send", hello)), { generation: "fresh" });
          return yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* Effect.orDie(journal.recover);
              const { call, delivered } = yield* changing(journal, calm);
              const repeats = yield* Effect.all([call("message_send", hello), call("message_send", hello)], { concurrency: 2 });
              return { repeats, delivered: delivered().length, claims: yield* kinds(journal), spent: (yield* ledger(journal, sends)).spent };
            }),
          );
        }),
      ),
    );
    expect(observed).toEqual({ repeats: [sent, receipt], delivered: 1, claims: ["released not_sent", "settled committed"], spent: { class: 1, route: 3, day: 3 } });
  });

  test("a repeat that arrives after the first call gave its claim back, and before the first call ends, sends once", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const released = yield* Deferred.make<void>();
        const opened = yield* Deferred.make<void>();
        const admitted = yield* Deferred.make<void>();
        let admissions = 0;
        let releases = 0;
        const store: Journal = {
          ...journal,
          admit: (...args) => Effect.tap(journal.admit(...args), () => (++admissions === 2 ? Deferred.succeed(admitted, undefined) : Effect.void)),
          release: (...args) => Effect.tap(journal.release(...args), () => (++releases === 1 ? Effect.andThen(Deferred.succeed(released, undefined), Deferred.await(opened)) : Effect.void)),
        };
        let acquisitions = 0;
        const lease: ExecutorLease["Service"] = { acquire: () => Effect.suspend(() => (++acquisitions === 1 ? Effect.fail(noSession) : Effect.succeed(origin.executor))) };
        const call = callOf(yield* dispatcherOf(store, origin.executor, {}, session, limitsOf(), always, lease));
        const first = yield* Effect.forkChild(call("message_send", hello));
        yield* Deferred.await(released);
        const second = yield* Effect.forkChild(call("message_send", hello));
        yield* Deferred.await(admitted);
        for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
        yield* Deferred.succeed(opened, undefined);
        return { first: yield* Fiber.join(first), second: yield* Fiber.join(second), third: yield* call("message_send", hello), mutations: origin.mutations(), claims: yield* kinds(journal) };
      }),
    );
    expect(observed).toEqual({ first: { error: expect.objectContaining({ class: "SessionUnavailable" }) }, second: sent, third: receipt, mutations: 1, claims: ["released not_sent", "settled committed"] });
  });

  test("a repeat that waited for a call which ends unsent makes its own attempt, whether the call failed or was interrupted", async () => {
    const run = (ending: "still failing" | "failed once" | "interrupted") =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          const paused = yield* pausing(origin.executor, "csrf.token");
          const reached = yield* Deferred.make<void>();
          const opened = yield* Deferred.make<void>();
          const admitted = yield* Deferred.make<void>();
          let admissions = 0;
          let acquisitions = 0;
          const store: Journal = { ...journal, admit: (...args) => Effect.tap(journal.admit(...args), () => (++admissions === 2 ? Deferred.succeed(admitted, undefined) : Effect.void)) };
          const lease: ExecutorLease["Service"] = {
            acquire: () =>
              Effect.suspend(() => {
                acquisitions += 1;
                if (ending === "interrupted") return Effect.succeed(paused.executor);
                if (acquisitions === 1) return Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened)), Effect.fail(noSession));
                return ending === "still failing" ? Effect.fail(noSession) : Effect.succeed(origin.executor);
              }),
          };
          const call = callOf(yield* dispatcherOf(store, origin.executor, {}, session, limitsOf(), always, lease));
          const first = yield* Effect.forkChild(call("message_send", hello));
          yield* ending === "interrupted" ? paused.reached : Deferred.await(reached);
          const second = yield* Effect.forkChild(call("message_send", hello));
          yield* Deferred.await(admitted);
          for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
          yield* ending === "interrupted" ? Fiber.interrupt(first) : Deferred.succeed(opened, undefined);
          return { second: yield* Fiber.join(second), mutations: origin.mutations() };
        }),
      );
    expect({ failing: await run("still failing"), failed: await run("failed once"), interrupted: await run("interrupted") }).toEqual({
      failing: { second: { error: expect.objectContaining({ class: "SessionUnavailable" }) }, mutations: 0 },
      failed: { second: sent, mutations: 1 },
      interrupted: { second: sent, mutations: 1 },
    });
  });

  test("a repeat admitted while the first call runs and continued after that call ended unsent makes its own attempt", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const reached = yield* Deferred.make<void>();
        const opened = yield* Deferred.make<void>();
        const admitted = yield* Deferred.make<void>();
        const ended = yield* Deferred.make<void>();
        let admissions = 0;
        let acquisitions = 0;
        const store: Journal = {
          ...journal,
          admit: (...args) => Effect.tap(journal.admit(...args), () => (++admissions === 2 ? Effect.andThen(Deferred.succeed(admitted, undefined), Deferred.await(ended)) : Effect.void)),
        };
        const lease: ExecutorLease["Service"] = {
          acquire: () => Effect.suspend(() => (++acquisitions === 1 ? Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened)), Effect.fail(noSession)) : Effect.succeed(origin.executor))),
        };
        const call = callOf(yield* dispatcherOf(store, origin.executor, {}, session, limitsOf(), always, lease));
        const first = yield* Effect.forkChild(call("message_send", hello));
        yield* Deferred.await(reached);
        const second = yield* Effect.forkChild(call("message_send", hello));
        yield* Deferred.await(admitted);
        yield* Deferred.succeed(opened, undefined);
        yield* Fiber.join(first);
        yield* Deferred.succeed(ended, undefined);
        return { second: yield* Fiber.join(second), third: yield* call("message_send", hello), mutations: origin.mutations(), claims: yield* kinds(journal) };
      }),
    );
    expect(observed).toEqual({ second: sent, third: receipt, mutations: 1, claims: ["released not_sent", "settled committed"] });
  });
});

describe("the repeat of a write that ended after its dispatch marker", () => {
  const hello = { text: "hello", intentId: "intent-1" };
  const sent = { result: { text: "sent" } };
  const receipt = { result: { duplicateOf: expect.any(String), outcome: "committed" } };
  const attemptRejected = { error: { class: "AttemptRejected", code: "attempt_rejected", nextAction: { kind: "ask_before_new_attempt" } } };
  const operation = "message.send";

  const once = (failure: ExecutorFailure | SessionReply) => {
    let failing = true;
    return makeOrigin(
      site(({ effect }) => {
        if (effect !== "write" || !failing) return undefined;
        failing = false;
        return failure;
      }),
    );
  };

  const refusing = (reply: Rejected | Throttled): WriteBinding["task"]["write"]["decode"] => (received) => (received.status === 403 ? Effect.fail(reply) : Effect.succeed({ text: "sent" }));

  const repeated = (origin: ReturnType<typeof makeOrigin>, input: Json, decode: WriteBinding["task"]["write"]["decode"] = writeBinding.task.write.decode) =>
    fresh((journal) =>
      Effect.gen(function* () {
        const call = yield* sending(journal, origin.executor, decode);
        const first = yield* call(input);
        const [claim] = yield* Effect.orDie(journal.claims);
        const attempt = Option.getOrUndefined(yield* Effect.orDie(journal.attemptOf(claim?.id ?? "")));
        yield* advance(60_000);
        const calls = origin.mutations();
        const second = yield* call(input);
        return { failed: "error" in first, attempt, second, third: yield* call(input), sentAgain: origin.mutations() - calls };
      }),
    );

  type Repeated = Awaited<ReturnType<typeof repeated>>;

  test("a write stopped before it reached the site is sent once by the same call, and the next one gets its receipt", async () => {
    const proofs = [
      new Throttled({ operation, until: start + 2_000, untilOrigin: "provider", zeroEffect: false }),
      new Rejected({ operation, error: "SignedOut" }),
      new Rejected({ operation, error: "AccountCheckpoint" }),
      new Redirected({ operation }),
      new UpstreamChanged({ operation, derived: "x-csrf-token" }),
      new ReplyLost({ operation: "session" }),
    ].map((failure) => new ProofFailed({ failure }));
    const failures = [...proofs, new AccountPaused({ account: session.account }), new ConnectionReplaced({ account: session.account }), new OriginDenied({ operation }), new RequestTooLarge({ operation }), new SessionUnavailable({ account: session.account })];
    const observed = await Promise.all(failures.map((failure) => repeated(once(failure), hello)));
    expect(observed).toEqual(failures.map((): Repeated => ({ failed: true, attempt: { state: "rejected", retry: "as_is" }, second: sent, third: receipt, sentAgain: 1 })));
  });

  test("a write the site refused is never sent again, and each repeat says that the first attempt was refused", async () => {
    const refused: SessionReply = { status: 403, headers: {}, body: "" };
    const replies = [new Rejected({ operation, error: "RequestDenied" }), new Throttled({ operation, until: start + 2_000, untilOrigin: "provider", zeroEffect: true })];
    const byReply = await Promise.all(replies.map((reply) => repeated(once(refused), hello, refusing(reply))));
    const byExecutor = await repeated(once(new SessionChanged({ account: session.account })), hello);
    const expected: Repeated = { failed: true, attempt: { state: "rejected", retry: "never" }, second: attemptRejected, third: attemptRejected, sentAgain: 0 };
    expect([...byReply, byExecutor]).toEqual([expected, expected, expected]);
  });

  test("a write whose own reply was throttled names the time and asks for the user, and each repeat before and after that time is refused and sends nothing", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = once(throttled({ "retry-after": "120", "x-effect": "none" }));
        const call = yield* sending(journal, origin.executor, writeBinding.task.write.decode);
        const first = yield* call(hello);
        const requests = origin.sent().length;
        const early = yield* call(hello);
        yield* advance(120_000);
        return { first, early, late: yield* call(hello), sentAgain: origin.sent().length - requests };
      }),
    );
    expect(observed).toEqual({ first: throttledWrite("2026-12-10T09:02:00.000Z"), early: attemptRejected, late: attemptRejected, sentAgain: 0 });
  });

  const limited = () => once(throttled({ "retry-after": "120", "x-effect": "none" }));
  const unclear = () => once(throttled({ "retry-after": "120" }));
  const until = "2026-12-10T09:02:00.000Z";
  const decode = writeBinding.task.write.decode;

  test("equal calls at once get the same advice after one request, whether the cooldown runs, lasts 0 s or lies in the past, and a call after both ends sends once", async () => {
    const plain = { text: "hello" };
    const run = (header: string) => together(once(throttled({ "retry-after": header, "x-effect": "none" })), [plain, plain], decode, [plain]);
    const at = "2026-12-10T09:00:00.000Z";
    const both = (time: string) => [throttledWrite(time), throttledWrite(time)];
    expect({ running: await run("120"), zero: await run("0"), past: await run("Thu, 10 Dec 2026 08:00:00 GMT") }).toEqual({
      running: { answers: both(until), mutations: 1, later: [throttledWrite(until)], sentLater: 0 },
      zero: { answers: both(at), mutations: 1, later: [sent], sentLater: 1 },
      past: { answers: both(at), mutations: 1, later: [sent], sentLater: 1 },
    });
  });

  test("an equal write with a new intent id gets the advice of the throttled one while the cooldown runs, other content waits, and after it the write is sent once", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = limited();
        const call = yield* sending(journal, origin.executor, decode);
        yield* call(hello);
        const requests = origin.sent().length;
        const during = { newId: yield* call({ ...hello, intentId: "intent-2" }), other: yield* call({ text: "bye" }) };
        const sentDuring = origin.sent().length - requests;
        yield* advance(120_000);
        const again = { ...hello, intentId: "intent-3" };
        return { during, sentDuring, after: yield* call(again), last: yield* call(again), mutations: origin.mutations() };
      }),
    );
    expect(observed).toEqual({ during: { newId: throttledWrite(until), other: cooldown(until) }, sentDuring: 0, after: sent, last: receipt, mutations: 2 });
  });

  test("an equal write with a new intent id after a restart during the cooldown gets the advice of a throttled one, refused or unknown, and sends nothing", async () => {
    const restarted = (origin: ReturnType<typeof makeOrigin>) => {
      const calling = (input: Json) => (journal: Journal) => Effect.andThen(Effect.orDie(journal.recover), Effect.scoped(Effect.flatMap(sending(journal, origin.executor, decode), (call) => call(input))));
      return scratch((file) =>
        runAt(
          Effect.gen(function* () {
            yield* withJournal(file, calling(hello), { generation: "fresh" });
            const requests = origin.sent().length;
            return { again: yield* withJournal(file, calling({ ...hello, intentId: "intent-2" })), sentAgain: origin.sent().length - requests };
          }),
        ),
      );
    };
    const expected = { again: throttledWrite(until), sentAgain: 0 };
    expect({ refused: await restarted(limited()), unknown: await restarted(unclear()) }).toEqual({ refused: expected, unknown: expected });
  });

  const cutBefore = (origin: ReturnType<typeof makeOrigin>, input: Json, meanwhile: Json) =>
    fresh((journal) =>
      Effect.gen(function* () {
        const paused = yield* pausing(origin.executor, "csrf.token", true);
        const call = yield* sending(journal, paused.executor, decode);
        const first = yield* Effect.forkChild(call(input));
        yield* paused.reached;
        yield* Fiber.interrupt(first);
        yield* advance(1);
        yield* call(meanwhile);
        const requests = origin.sent().length;
        const during = yield* call(input);
        const sentDuring = origin.sent().length - requests;
        yield* advance(120_000);
        return { during, sentDuring, after: yield* call(input), mutations: origin.mutations() };
      }),
    );
  const throttledAt = "2026-12-10T09:02:00.001Z";

  test("a write without an intent id, cut off before its send, gets the advice of an equal one that was throttled meanwhile, and is sent once after the cooldown", async () => {
    expect(await cutBefore(limited(), { text: "hello" }, { ...hello, intentId: "intent-2" })).toEqual({ during: throttledWrite(throttledAt), sentDuring: 0, after: sent, mutations: 2 });
  });

  test("a write with an intent id, cut off before its send, gets the advice of an equal one that was throttled meanwhile, and after the cooldown is sent once if that one was refused, and asks first if it is unknown", async () => {
    const run = (origin: ReturnType<typeof makeOrigin>) => cutBefore(origin, { ...hello, intentId: "intent-0" }, { ...hello, intentId: "intent-2" });
    const expected = { during: throttledWrite(throttledAt), sentDuring: 0, after: sent, mutations: 2 };
    expect({ refused: await run(limited()), unknown: await run(unclear()) }).toEqual({ refused: expected, unknown: { ...expected, after: { error: expect.objectContaining({ class: "AttemptOpen" }) }, mutations: 1 } });
  });

  test("a write cut off before its send is only told to wait when other content was throttled meanwhile", async () => {
    expect(await cutBefore(limited(), hello, { text: "bye" })).toEqual({ during: cooldown(throttledAt), sentDuring: 0, after: sent, mutations: 2 });
  });

  test("an equal write of another profile or on another account gets the advice to wait", async () => {
    const other = Result.getOrThrow(profileOf("profile-2"));
    const otherProfile: Session = { ...session, scope: scopeOf(other), authorities: fencedBy(Effect.succeed({ ...granted, principal: other, grant: { ...granted.grant, principal: { entry: "stdio", profile: other.profile } } })) };
    const otherAccount: Session = { ...session, account: "account-b", authorities: fencedBy(Effect.succeed({ ...granted, accounts: [{ kind: "account", account: "account-b", integration: "fixture" }] })) };
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = limited();
        yield* (yield* sending(journal, origin.executor, decode))(hello);
        yield* Effect.orDie(journal.coolDown("account-b", fixture, { until: start + 120_000, untilOrigin: "provider" }));
        const profile = yield* (yield* sending(journal, origin.executor, decode, otherProfile))(hello);
        const account = yield* (yield* sending(journal, origin.executor, decode, otherAccount))(hello);
        return { profile, account, mutations: origin.mutations() };
      }),
    );
    expect(observed).toEqual({ profile: cooldown(until), account: cooldown(until), mutations: 1 });
  });

  test("a write refused for another reason gets the advice to wait in a cooldown that a read set afterwards", async () => {
    const observed = await staged(
      site(({ effect, request }) => (effect === "write" ? new SessionChanged({ account: session.account }) : request.operation === "conversation.read" ? throttled({ "retry-after": "120" }) : undefined)),
      ({ call, origin }) =>
        Effect.gen(function* () {
          const refused = yield* call("message_send", hello);
          yield* call("conversation_read", {});
          const requests = origin.sent().length;
          return { refused: "error" in refused, again: yield* call("message_send", { ...hello, intentId: "intent-2" }), sentAgain: origin.sent().length - requests };
        }),
    );
    expect(observed).toEqual({ refused: true, again: cooldown(until), sentAgain: 0 });
  });

  test("a cooldown at the admission, at a read before the write or at a proof keeps the advice to wait, and the same call sends once after it", async () => {
    const deadline = start + 120_000;
    const run = (where: "admission" | "csrf.token" | "conversation.live" | "message.send", failure?: Answer) =>
      fresh((journal) =>
        Effect.gen(function* () {
          let failing = failure !== undefined;
          const origin = makeOrigin(
            site(({ request }) => {
              if (!failing || request.operation !== where) return undefined;
              failing = false;
              return failure;
            }),
          );
          const call = yield* sending(journal, origin.executor, writeBinding.task.write.decode);
          if (where === "admission") yield* Effect.orDie(journal.coolDown(session.account, fixture, { until: deadline, untilOrigin: "provider" }));
          const first = yield* call(hello);
          const requests = origin.sent().length;
          const early = yield* call(hello);
          const equal = yield* call({ text: "hello" });
          const sentEarly = origin.sent().length - requests;
          yield* advance(120_000);
          const mutations = origin.mutations();
          return { first, early, equal, sentEarly, second: yield* call(hello), third: yield* call(hello), sentAgain: origin.mutations() - mutations };
        }),
      );
    const proof = new ProofFailed({ failure: new Throttled({ operation: "session", until: deadline, untilOrigin: "provider", zeroEffect: true }) });
    const waiting = cooldown(until);
    const expected = { first: waiting, early: waiting, equal: waiting, sentEarly: 0, second: sent, third: receipt, sentAgain: 1 };
    expect({ admission: await run("admission"), token: await run("csrf.token", throttled({ "retry-after": "120" })), proof: await run("conversation.live", proof), proofInWrite: await run("message.send", proof) }).toEqual({
      admission: expected,
      token: expected,
      proof: expected,
      proofInWrite: expected,
    });
  });

  test("a write the site throttled without a word about its effect stays unknown after the cooldown and is never sent again", async () => {
    const observed = await repeated(once(throttled({ "retry-after": "30" })), hello);
    expect(observed).toEqual({ failed: true, attempt: { state: "maybe_committed", retry: "check_first" }, second: unknownOutcome, third: unknownOutcome, sentAgain: 0 });
  });

  test("after a throttled reply that leaves the effect open, equal calls at once and each repeat stay unknown, and only a call with a new intent id is told to look at the site first", async () => {
    const observed = await together(unclear(), [hello, hello], decode, [hello, { text: "hello" }, { ...hello, intentId: "intent-2" }]);
    expect(observed).toEqual({ answers: [unknownOutcome, unknownOutcome], mutations: 1, later: [unknownOutcome, unknownOutcome, throttledWrite(until)], sentLater: 0 });
  });

  test("a write whose outcome is unknown stays unknown and is never sent again", async () => {
    const observed = await Promise.all([new CeilingReached({ operation, ceiling: "body" }), new Redirected({ operation })].map((failure) => repeated(once(failure), hello)));
    const expected: Repeated = { failed: true, attempt: { state: "maybe_committed", retry: "check_first" }, second: unknownOutcome, third: unknownOutcome, sentAgain: 0 };
    expect(observed).toEqual([expected, expected]);
  });

  const denied403: SessionReply = { status: 403, headers: {}, body: "" };
  const requestDenied = { error: { class: "RequestDenied", code: "request_denied", nextAction: { kind: "ask_the_user" } } };
  const sessionChanged = { error: { class: "SessionChanged", code: "session_changed", nextAction: { kind: "ask_the_user" } } };
  const refusal = new Rejected({ operation, error: "RequestDenied" });

  const together = (origin: ReturnType<typeof makeOrigin>, inputs: readonly [Json, ...Array<Json>], decode: WriteBinding["task"]["write"]["decode"], later: ReadonlyArray<Json> = [], held = operation, delivered = true) =>
    fresh((journal) =>
      Effect.gen(function* () {
        const paused = yield* pausing(origin.executor, held, delivered);
        const call = yield* sending(journal, paused.executor, decode);
        const [input, ...others] = inputs;
        const first = yield* Effect.forkChild(call(input));
        yield* paused.reached;
        const waiting = yield* Effect.forEach(others, (other) => Effect.forkChild(call(other)));
        for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
        yield* paused.open;
        const answers = yield* Effect.forEach([first, ...waiting], Fiber.join);
        const mutations = origin.mutations();
        return { answers, mutations, later: yield* Effect.forEach(later, call), sentLater: origin.mutations() - mutations };
      }),
    );

  test("five equal calls at once without an intent id at a site that refuses send one request and get the same error, also when the proof before the send names another account", async () => {
    const plain = { text: "hello" };
    const five = [plain, plain, plain, plain, plain] as const;
    const refusing403 = () => makeOrigin(site(({ effect }) => (effect === "write" ? denied403 : undefined)));
    const observed = { denied: await together(refusing403(), five, refusing(refusal)), changed: await together(makeOrigin(site(({ effect }) => (effect === "write" ? new SessionChanged({ account: session.account }) : undefined))), five, writeBinding.task.write.decode, [], operation, false) };
    const all = (error: Called) => ({ answers: [error, error, error, error, error], mutations: 1, later: [], sentLater: 0 });
    expect(observed).toEqual({ denied: all(requestDenied), changed: all(sessionChanged) });
  });

  test("a call that waited for a refused write under its intent id gets the same error, and a later one with that id learns that the first attempt was refused", async () => {
    expect(await together(once(denied403), [hello, hello], refusing(refusal), [hello])).toEqual({ answers: [requestDenied, requestDenied], mutations: 1, later: [attemptRejected], sentLater: 0 });
  });

  test("a call that waited for a write stopped by its proof makes its own attempt", async () => {
    const stopped = once(new ProofFailed({ failure: new Rejected({ operation, error: "SignedOut" }) }));
    const { answers, mutations } = await together(stopped, [{ text: "hello" }, { text: "hello" }], writeBinding.task.write.decode, [], "csrf.token");
    expect({ answers, mutations }).toEqual({ answers: [{ error: expect.objectContaining({ class: "SignedOut" }) }, sent], mutations: 2 });
  });

  test("a call that waited for one the caller interrupted sends by itself before the send, stays unknown after it, and is refused without a send once the refusal is stored", async () => {
    const run = (at: "csrf.token" | "message.send" | "settled") =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = once(denied403);
          const stored = yield* Deferred.make<void>();
          const paused = yield* pausing(origin.executor, at === "csrf.token" ? at : operation, true);
          const store: Journal = at === "settled" ? { ...journal, settle: (...args) => Effect.tap(journal.settle(...args), () => Effect.andThen(Deferred.succeed(stored, undefined), Effect.never)) } : journal;
          const call = yield* sending(store, paused.executor, refusing(refusal));
          const first = yield* Effect.forkChild(call({ text: "hello" }));
          yield* paused.reached;
          const waiting = yield* Effect.forkChild(call({ text: "hello" }));
          for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
          if (at === "settled") yield* Effect.andThen(paused.open, Deferred.await(stored));
          const mutations = origin.mutations();
          yield* Fiber.interrupt(first);
          return { waiting: yield* Fiber.join(waiting), sentByWaiting: origin.mutations() - mutations };
        }),
      );
    expect({ before: await run("csrf.token"), sent: await run("message.send"), stored: await run("settled") }).toEqual({
      before: { waiting: requestDenied, sentByWaiting: 1 },
      sent: { waiting: unknownOutcome, sentByWaiting: 0 },
      stored: { waiting: attemptRejected, sentByWaiting: 0 },
    });
  });

  test("a repeatOf sends until one copy arrives, so a refused one leaves it open and the next one ends it", async () => {
    const onPurpose = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site(({ effect }) => (effect === "write" && origin.mutations() === 2 ? denied403 : undefined)));
        const call = yield* sending(journal, origin.executor, refusing(refusal));
        yield* call({ text: "hello" });
        const [claim] = yield* Effect.orDie(journal.claims);
        const again = { text: "hello", repeatOf: claim?.id ?? "" };
        return { refused: yield* call(again), next: yield* call(again), last: yield* call(again), mutations: origin.mutations() };
      }),
    );
    expect(onPurpose).toEqual({ refused: requestDenied, next: { result: { text: "sent" } }, last: { result: expect.objectContaining({ outcome: "committed" }) }, mutations: 3 });
  });
});

describe("a repeat of an attempt that is still open", () => {
  const hello = { text: "hello" };
  const sent = { result: { text: "sent" } };

  const resultOf = (dispatcher: Dispatcher) => (input: Json) =>
    Effect.map(Effect.result(dispatcher.dispatch({ tool: "message_send", input })), (result) => (Result.isSuccess(result) ? "sent" : toToolResult(result.failure)));

  const aMinuteLater = new Date(start + 60_000).toISOString();
  const stillOpen = (attempt: string, until?: string): ToolResult => ({
    isError: true,
    content: [
      {
        type: "text",
        text: [
          "AttemptOpen (attempt_open): An earlier attempt at this write is still open.",
          `Engine diagnostic: "Attempt ${attempt} may have reached the site. Nothing was sent now. Ask the person before you send it again; after a yes${until === undefined ? "" : ` and not before ${until}`}, call again with repeatOf ${attempt} in place of intentId."`,
          until === undefined
            ? `Engine advice: Ask the user. Call again only if they clearly want a new attempt.`
            : `Engine advice: Wait until ${until}. Then check whether the change is already on the site. Call again only if the change is missing and the user clearly agrees.`,
        ].join("\n"),
      },
    ],
    _meta: { [errorMeta]: { class: "AttemptOpen", code: "attempt_open", nextAction: { kind: "ask_before_new_attempt", repeatOf: attempt, ...(until === undefined ? {} : { after: until }) } } },
  });

  const inTime = <A, E>(work: Effect.Effect<A, E>) => Effect.raceFirst(work, Effect.as(Effect.promise(() => Bun.sleep(10_000)), "still waiting" as const));

  const idOf = (journal: Journal) => Effect.map(Effect.orDie(journal.claims), ([claim]) => claim?.id ?? "");

  test.each([
    ["claimed", "conversation.live", ["claimed", null]],
    ["on its way", "message.send", ["dispatched", null]],
  ] as const)("is refused at once while the attempt is %s, books and sends nothing, and the running call ends as it would alone", async (_, operation, state) => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const paused = yield* pausing(origin.executor, operation, true);
        const dispatcher = yield* dispatcherOf(journal, paused.executor);
        const first = yield* Effect.forkChild(callOf(dispatcher)("message_send", hello));
        yield* paused.reached;
        const attempt = yield* idOf(journal);
        const before = { ledger: yield* ledger(journal, sends), requests: origin.sent().length };
        const answer = yield* inTime(resultOf(dispatcher)({ ...hello, repeatOf: attempt }));
        const after = { ledger: yield* ledger(journal, sends), requests: origin.sent().length };
        yield* paused.open;
        return { attempt, before, answer, after, first: yield* Fiber.join(first), end: yield* ledger(journal, sends), mutations: origin.mutations() };
      }),
    );
    expect(observed.before.ledger.claims).toEqual([[...state]]);
    expect(observed.answer).toEqual(stillOpen(observed.attempt, state[0] === "claimed" ? undefined : aMinuteLater));
    expect(observed.after).toEqual(observed.before);
    expect({ first: observed.first, end: observed.end, mutations: observed.mutations }).toEqual({ first: sent, end: { spent: { class: 1, route: 3, day: 3 }, history: [3], claims: [["settled", "committed"]] }, mutations: 1 });
  });

  test("is refused after a lost reply, books and sends nothing, and a yes that names it sends the content once", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site(({ effect }) => (effect === "write" && origin.mutations() === 1 ? "lost" : undefined)));
        const dispatcher = yield* dispatcherOf(journal, origin.executor);
        const call = callOf(dispatcher);
        const first = yield* call("message_send", hello);
        const attempt = yield* idOf(journal);
        const before = { ledger: yield* ledger(journal, sends), requests: origin.sent().length };
        const answer = yield* resultOf(dispatcher)({ ...hello, repeatOf: attempt });
        const after = { ledger: yield* ledger(journal, sends), requests: origin.sent().length };
        yield* advance(60_000);
        const agreed = [yield* call("message_send", { ...hello, repeatOf: attempt }), yield* call("message_send", { ...hello, repeatOf: attempt })];
        return { first, attempt, before, answer, after, agreed, mutations: origin.mutations() };
      }),
    );
    expect(observed.before.ledger.claims).toEqual([["dispatched", "maybe_committed"]]);
    expect(observed.answer).toEqual(stillOpen(observed.attempt, aMinuteLater));
    expect(observed.after).toEqual(observed.before);
    expect({ first: observed.first, agreed: observed.agreed, mutations: observed.mutations }).toEqual({ first: unknownOutcome, agreed: [sent, { result: { duplicateOf: expect.any(String), outcome: "committed" } }], mutations: 2 });
  });

  test("is refused when the first attempt arrived and its repeat has a lost reply: names the open repeat, books and sends nothing, and a yes that names it sends the content once", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site(({ effect }) => (effect === "write" && origin.mutations() === 2 ? "lost" : undefined)));
        const dispatcher = yield* dispatcherOf(journal, origin.executor);
        const call = callOf(dispatcher);
        yield* call("message_send", hello);
        const first = yield* idOf(journal);
        const repeated = yield* call("message_send", { ...hello, repeatOf: first });
        const open = (yield* Effect.orDie(journal.claims)).find(({ repeatOf }) => repeatOf === first)?.id ?? "";
        const before = { ledger: yield* ledger(journal, sends), requests: origin.sent().length };
        const answers = [yield* resultOf(dispatcher)({ ...hello, repeatOf: first }), yield* resultOf(dispatcher)({ ...hello, repeatOf: open })];
        const after = { ledger: yield* ledger(journal, sends), requests: origin.sent().length };
        yield* advance(60_000);
        return { repeated, open, before, answers, after, agreed: yield* call("message_send", { ...hello, repeatOf: open }), mutations: origin.mutations() };
      }),
    );
    expect(observed.answers).toEqual([stillOpen(observed.open, aMinuteLater), stillOpen(observed.open, aMinuteLater)]);
    expect(observed.after).toEqual(observed.before);
    expect({ repeated: observed.repeated, agreed: observed.agreed, mutations: observed.mutations }).toEqual({ repeated: unknownOutcome, agreed: sent, mutations: 3 });
  });

  test.each([
    ["claimed", "conversation.live"],
    ["on its way", "message.send"],
  ] as const)("waits when the first attempt arrived and its repeat is still %s, and both calls get the one answer", async (_, operation) => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        yield* Effect.scoped(Effect.flatMap(dispatcherOf(journal, origin.executor), (dispatcher) => callOf(dispatcher)("message_send", hello)));
        const again = { ...hello, repeatOf: yield* idOf(journal) };
        const paused = yield* pausing(origin.executor, operation);
        const call = callOf(yield* dispatcherOf(journal, paused.executor));
        const running = yield* Effect.forkChild(call("message_send", again));
        yield* paused.reached;
        const second = yield* Effect.forkChild(call("message_send", again));
        const meanwhile = yield* Effect.raceFirst(Fiber.join(second), Effect.as(Effect.promise(() => Bun.sleep(200)), "still waiting" as const));
        yield* paused.open;
        return { meanwhile, running: yield* Fiber.join(running), second: yield* Fiber.join(second), mutations: origin.mutations() };
      }),
    );
    expect(observed).toEqual({ meanwhile: "still waiting", running: sent, second: { result: { duplicateOf: expect.any(String), outcome: "committed" } }, mutations: 2 });
  });

  test("goes out when the first attempt ended without an effect", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site(({ effect }) => (effect === "write" && origin.mutations() === 1 ? new SessionChanged({ account: session.account }) : undefined)));
        const call = callOf(yield* dispatcherOf(journal, origin.executor));
        yield* call("message_send", hello);
        const { claims } = yield* ledger(journal, sends);
        return { claims, answer: yield* call("message_send", { ...hello, repeatOf: yield* idOf(journal) }), mutations: origin.mutations() };
      }),
    );
    expect(observed).toEqual({ claims: [["settled", "rejected"]], answer: sent, mutations: 2 });
  });

  test("is refused after a restart that cut the attempt off on its way, and books and sends nothing", async () => {
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          yield* withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const paused = yield* pausing(origin.executor, "message.send", true);
                yield* Effect.forkDetach(callOf(yield* dispatcherOf(journal, paused.executor))("message_send", hello));
                yield* paused.reached;
              }),
            { generation: "fresh" },
          );
          return yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* Effect.orDie(journal.recover);
              const attempt = yield* idOf(journal);
              const before = yield* ledger(journal, sends);
              const answer = yield* resultOf(yield* dispatcherOf(journal, origin.executor))({ ...hello, repeatOf: attempt });
              return { attempt, before, answer, after: yield* ledger(journal, sends), mutations: origin.mutations() };
            }),
          );
        }),
      ),
    );
    expect(observed.before.claims).toEqual([["dispatched", "maybe_committed"]]);
    expect({ answer: observed.answer, after: observed.after, mutations: observed.mutations }).toEqual({ answer: stillOpen(observed.attempt, aMinuteLater), after: observed.before, mutations: 1 });
  });

  test("answers an open attempt of another scope, account, tool or content as an invented one, and books and sends nothing", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const repeat = resultOf(yield* dispatcherOf(journal, origin.executor));
        const identity = yield* identityOf(hello).pipe(Effect.provide(Digest.layerWebCrypto));
        const own: Admission = { account: session.account, scope: session.scope, tool: "message_send", operation: "message.send", effect: "write", origin: fixture, class: "message", route: "send", weight: 1, requests: 1, identity };
        const others: ReadonlyArray<Partial<Admission>> = [{ scope: "profile-2" }, { account: "account-b" }, { tool: "post_create", operation: "post.create" }, { identity: "other content" }];
        const targets = yield* Effect.orDie(Effect.forEach([...others, {}], (other) => Effect.map(journal.admit(counted, { ...own, ...other }), ({ claim }) => claim.id)));
        const round = Effect.gen(function* () {
          const before = yield* ledger(journal, sends);
          const answers = yield* Effect.forEach([...targets, "invented"], (repeatOf) => repeat({ ...hello, repeatOf }));
          return { answers, unchanged: Bun.deepEquals(yield* ledger(journal, sends), before) };
        });
        const claimed = yield* round;
        yield* Effect.forEach(targets, (id) => Effect.orDie(journal.handoff(id, Effect.void)));
        const onItsWay = yield* round;
        yield* Effect.forEach(targets, (id) => Effect.orDie(journal.settle(id, { outcome: "maybe_committed" }, "outcomeUnknown")));
        return { rounds: [claimed, onItsWay, yield* round], own: targets.at(-1) ?? "", requests: origin.sent().length };
      }),
    );
    const invented: ToolResult = {
      isError: true,
      content: [{ type: "text", text: 'InputInvalid (input_invalid): The input is invalid.\nEngine diagnostic: "The repeated call names no earlier write of this account and action with the same content."\nEngine advice: Correct the input, then call again.' }],
      _meta: { [errorMeta]: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: ["/repeatOf"] } } },
    };
    const round = (until?: string) => ({ answers: [invented, invented, invented, invented, stillOpen(observed.own, until), invented], unchanged: true });
    expect(observed).toEqual({ rounds: [round(), round(aMinuteLater), round(aMinuteLater)], own: expect.any(String), requests: 0 });
  });
});

type RoleShape = Pick<RoleSummary, "role" | "operation" | "class" | "route" | "weight" | "multiplicity" | "maxHandoffs" | "maxOriginRequests">;

const summaryOf = (tool: string, kind: ToolSummary["kind"], shapes: ReadonlyArray<RoleShape>): ToolSummary => {
  const roles = shapes.map((shape): RoleSummary => ({ ...shape, origin: fixture, method: "GET", routeTemplate: `/${shape.operation}`, effect: "read", classUnits: shape.weight * shape.multiplicity }));
  const summed = (keyOf: (role: RoleSummary) => string, amountOf: (role: RoleSummary) => number) => {
    const sums = new Map<string, number>();
    for (const role of roles) sums.set(keyOf(role), (sums.get(keyOf(role)) ?? 0) + amountOf(role));
    return Object.fromEntries(sums);
  };
  const total = (amountOf: (role: RoleSummary) => number) => roles.reduce((sum, role) => sum + amountOf(role), 0);
  return {
    tool,
    kind,
    effect: "read",
    entities: [],
    operations: roles.map((role) => role.operation),
    origins: [fixture],
    methods: ["GET"],
    routeTemplates: roles.map((role) => role.routeTemplate),
    roles,
    maxHandoffs: total((role) => role.maxHandoffs),
    maxOriginRequests: total((role) => role.maxOriginRequests),
    maxMutationHandoffs: 0,
    cost: { classes: summed((role) => role.class, (role) => role.classUnits), routes: summed((role) => role.route, (role) => role.maxOriginRequests), day: total((role) => role.maxOriginRequests) },
  };
};

const detailed: ReadBinding = {
  output: list.output,
  operation: "conversation.list",
  origin: fixture,
  class: "read",
  route: "read",
  weight: 1,
  allowance: { invocation: 4, roles: { "conversation.list": 1, "conversation.read": 3 } },
  task: { kind: "listThenDetail", list: listRole, detail: jsonRole("conversation.read"), cap: 3 },
  summary: summaryOf("conversation_list", "listThenDetail", [
    { role: "list", operation: "conversation.list", class: "read", route: "read", weight: 1, multiplicity: 1, maxHandoffs: 1, maxOriginRequests: 1 },
    { role: "detail", operation: "conversation.read", class: "read", route: "detail", weight: 1, multiplicity: 3, maxHandoffs: 3, maxOriginRequests: 6 },
  ]),
};

const detailedOf = (journal: Journal, executor: Executor) =>
  makeDispatcher<Tools>(journal, settingsOf({ ...limitsOf(), routes: { ...limitsOf().routes, detail: { perMinute: 10 } } }, always), { message_send: writeBinding, conversation_list: detailed }, session).pipe(
    Effect.provideService(ExecutorLease, fixedLease(executor)),
    Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
  );

const vectorLedger = (journal: Journal) =>
  Effect.orDie(
    Effect.map(
      Effect.all([journal.balances(session.account, counted, { class: "read", route: "read" }), journal.balances(session.account, counted, { class: "read", route: "detail" })]),
      ([read, detail]) => ({ class: read.class.spent, read: read.route.spent, detail: detail.route.spent, day: read.day.spent }),
    ),
  );

const oneKey = site(({ request }) => (request.operation === "conversation.list" ? ok(keys(1)) : undefined));

describe("the role vector in the dispatcher", () => {
  test("a detail role with cap 3 and one transport retry reserves 3 class weights and 6 detail attempts, and one detail read keeps one weight and its 2 attempts", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(oneKey);
        const paused = yield* pausing(origin.executor, "conversation.read");
        const call = callOf(yield* detailedOf(journal, paused.executor));
        const listed = yield* Effect.forkChild(call("conversation_list", {}));
        yield* paused.reached;
        const reserved = yield* vectorLedger(journal);
        yield* paused.open;
        const outcome = yield* Fiber.join(listed);
        return { outcome, reserved, settled: yield* vectorLedger(journal), sent: origin.sent().length };
      }),
    );
    expect(observed).toEqual({
      outcome: { result: { items: [{ id: "c" }] } },
      reserved: { class: 4, read: 1, detail: 6, day: 7 },
      settled: { class: 2, read: 1, detail: 2, day: 3 },
      sent: 2,
    });
  });

  test("a lost detail reply keeps both of its reserved origin attempts on the route and the day, and one class weight", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site(({ request }) => (request.operation === "conversation.list" ? ok(keys(1)) : request.operation === "conversation.read" ? "lost" : undefined)));
        const call = callOf(yield* detailedOf(journal, origin.executor));
        const outcome = yield* call("conversation_list", {});
        return { outcome, settled: yield* vectorLedger(journal), sent: origin.sent().length };
      }),
    );
    expect(observed).toEqual({ outcome: noAnswer, settled: { class: 2, read: 1, detail: 2, day: 3 }, sent: 2 });
  });
});

describe("an operation that counts in a daily and a weekly class", () => {
  const weekly: ReadBinding = { ...detailed, ...(detailed.summary === undefined ? {} : { summary: { ...detailed.summary, roles: detailed.summary.roles.map((role) => (role.role === "detail" ? { ...role, furtherClasses: ["weekly"] } : role)) } }) };
  const inBoth = (limit: number, items: number) =>
    fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site(({ request }) => (request.operation === "conversation.list" ? ok(keys(items)) : undefined)));
        const { classes, routes, ...rest } = limitsOf();
        const dispatcher = yield* makeDispatcher<Tools>(journal, settingsOf({ ...rest, classes: { ...classes, weekly: { window: "utcWeek", limit } }, routes: { ...routes, detail: { perMinute: 10 } } }, always), { message_send: writeBinding, conversation_list: weekly }, session).pipe(
          Effect.provideService(ExecutorLease, fixedLease(origin.executor)),
          Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
        );
        const outcome = yield* callOf(dispatcher)("conversation_list", {});
        const spent = (name: string, period: "utcDay" | "utcWeek") => Effect.map(journal.balances(session.account, budgetOf({ classWindow: periodWindow(period) }), { class: name, route: "detail" }), (balances) => balances.class.spent);
        const { detail, day } = yield* vectorLedger(journal);
        return { outcome, daily: yield* spent("read", "utcDay"), weekly: yield* spent("weekly", "utcWeek"), detail, day, sent: origin.sent().length };
      }),
    );

  test("spends both for each read that was sent, and one request", async () => {
    expect(await inBoth(3, 2)).toEqual({ outcome: { result: { items: [{ id: "c" }, { id: "c" }] } }, daily: 3, weekly: 2, detail: 4, day: 5, sent: 3 });
  });

  test("is refused without a request if the weekly class has too little room", async () => {
    expect(await inBoth(2, 1)).toEqual({ outcome: { error: expect.objectContaining({ class: "RateLimited" }) }, daily: 0, weekly: 0, detail: 0, day: 0, sent: 0 });
  });
});

const failingAt = (operation: string) => site(({ request }) => (request.operation === operation ? "lost" : undefined));

const silentAt = (inner: Executor, operation: string) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const silent =
      <R>(send: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure, R>) =>
      (request: SessionRequest) =>
        request.operation === operation ? Effect.andThen(send(request), Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)) : send(request);
    const executor: Executor = { prepare: inner.prepare, read: silent(inner.read), write: silent(inner.write) };
    return { executor, reached: Deferred.await(reached) };
  });

const claimed = (state: ClaimState, outcome: Outcome) => [[state, outcome]];

const unanswered = (tool: Tools["name"], input: Json, operation: string) => {
  const seen = (outcome: Called, origin: ReturnType<typeof makeOrigin>, journal: Journal) =>
    Effect.map(claimsOf(journal), (claims) => ({ outcome, operations: origin.sent().map(({ request }) => request.operation), claims }));
  const connection = fresh((journal) =>
    Effect.gen(function* () {
      const origin = makeOrigin(failingAt(operation));
      return yield* seen(yield* callOf(yield* dispatcherOf(journal, origin.executor))(tool, input), origin, journal);
    }),
  );
  const timeLimit = fresh((journal) =>
    Effect.gen(function* () {
      const origin = makeOrigin(site());
      const { executor, reached } = yield* silentAt(origin.executor, operation);
      const running = yield* Effect.forkChild(callOf(yield* dispatcherOf(journal, executor))(tool, input));
      yield* reached;
      for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
      yield* advance(ceilings.timeMs + 1);
      return yield* seen(yield* Fiber.join(running), origin, journal);
    }),
  );
  return Promise.all([connection, timeLimit]);
};

describe("a reply that never comes", () => {
  test("a read without a reply, by a failed connection or by the time limit, has no answer from the site and is sent once", async () => {
    const expected = { outcome: noAnswer, operations: ["conversation.read"], claims: claimed("settled", "rejected") };
    expect(await unanswered("conversation_read", {}, "conversation.read")).toEqual([expected, expected]);
  });

  test("a read without a reply counts in the history as one request of unknown outcome, because the site may have seen it", async () => {
    const observed = await staged(failingAt("conversation.read"), ({ call, journal }) =>
      Effect.gen(function* () {
        const outcome = yield* call("conversation_read", {});
        const history = yield* Effect.orDie(journal.extract(session.account));
        return { outcome, history: history.map(({ operation, requests, result }) => ({ operation, requests, result })) };
      }),
    );
    expect(observed).toEqual({ outcome: noAnswer, history: [{ operation: "conversation.read", requests: 1, result: "outcomeUnknown" }] });
  });

  test("a write whose live read or token read gets no reply has no answer from the site, sends no mutation and is not sent in the journal", async () => {
    const claims = claimed("released", "not_sent");
    const live = { outcome: noAnswer, operations: ["conversation.live"], claims };
    const token = { outcome: noAnswer, operations: ["conversation.live", "csrf.token"], claims };
    expect({ live: await unanswered("message_send", { text: "hello" }, "conversation.live"), token: await unanswered("message_send", { text: "hello" }, "csrf.token") }).toEqual({ live: [live, live], token: [token, token] });
  });

  test("a write that sent its mutation and gets no reply stays unknown", async () => {
    const expected = { outcome: unknownOutcome, operations: ["conversation.live", "csrf.token", "message.send"], claims: claimed("dispatched", "maybe_committed") };
    expect(await unanswered("message_send", { text: "hello" }, "message.send")).toEqual([expected, expected]);
  });

  test("a write whose live read gets no reply is unknown when the journal already holds it as handed over", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(failingAt("conversation.live"));
        const paused = yield* pausing(origin.executor);
        const call = callOf(yield* dispatcherOf(journal, paused.executor));
        const running = yield* Effect.forkChild(call("message_send", { text: "hello" }));
        yield* paused.reached;
        const [claim] = yield* Effect.orDie(journal.claims);
        yield* Effect.orDie(journal.handoff(claim?.id ?? "", Effect.void));
        yield* paused.open;
        return { outcome: yield* Fiber.join(running), claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ outcome: unknownOutcome, claims: [["dispatched", null]] });
  });

  test("a read without a reply is refused when its grant is revoked meanwhile", async () => {
    const { answer, bound } = revoking(({ request }) => request.operation === "conversation.read", failingAt("conversation.read"));
    const observed = await staged(answer, ({ call, journal }) => Effect.gen(function* () {
      const outcome = yield* call("conversation_read", {});
      return { outcome, claims: yield* claimsOf(journal) };
    }), {}, bound);
    expect(observed).toEqual({ outcome: denied, claims: [["settled", "rejected"]] });
  });

  test("a stored answer returns with no request while the site gives no reply, and a forced live read has no answer from the site", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(failingAt("conversation.read"));
        const answers = MirrorAnswers.of({ get: () => Effect.succeedSome({ digest: "d", body: { id: "stored" }, readAt: start, epoch: 0 }), update: () => Effect.void });
        const dispatcher = yield* makeDispatcher<Tools>(
          journal,
          settingsOf(limitsOf(), always),
          {
            message_send: writeBinding,
            conversation_read: { ...readBinding({ invocation: 1, roles: { "conversation.read": 1 } }), mirror: { entity: "conversation", digest: "d", key: () => "c", maxAgeMs: 60_000, owns: () => true, scope: "conversation", text: () => "", attribution: () => ({ author: null }) } },
          },
          session,
        ).pipe(Effect.provideService(ExecutorLease, fixedLease(origin.executor)), Effect.provideService(MirrorAnswers, answers), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)));
        const call = callOf(dispatcher);
        const stored = yield* call("conversation_read", {});
        const requests = origin.sent().length;
        return { stored, requests, live: yield* call("conversation_read", { fresh: true }) };
      }),
    );
    expect(observed).toEqual({ stored: { result: { id: "stored" } }, requests: 0, live: noAnswer });
  });
});

describe("the time ceiling", () => {
  test("a reply after exactly 60,000 ms passes and one after 60,001 ms is lost", async () => {
    const replied = (millis: number) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          const reached = yield* Deferred.make<void>();
          const slow: Executor = {
            prepare: origin.executor.prepare,
            read: (request) => Effect.andThen(Deferred.succeed(reached, undefined), Effect.andThen(Effect.sleep(Duration.millis(millis)), origin.executor.read(request))),
            write: origin.executor.write,
          };
          const call = callOf(yield* dispatcherOf(journal, slow));
          const reading = yield* Effect.forkChild(call("conversation_read", {}));
          yield* Deferred.await(reached);
          for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
          yield* TestClock.adjust(millis);
          return yield* Fiber.join(reading);
        }),
      );
    expect({ exact: await replied(ceilings.timeMs), over: await replied(ceilings.timeMs + 1) }).toEqual({ exact: { result: { id: "c" } }, over: noAnswer });
  });

  test("a write has 60,000 ms for its preparation and then 60,000 ms for its send, and a longer preparation had no effect, so the next try sends once", async () => {
    const written = (preparing: Duration.Input, isInTime: boolean) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          const [prepares, sends] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
          let slow = true;
          const executor: Executor = {
            prepare: (request) => (slow ? Effect.andThen(Deferred.succeed(prepares, undefined), Effect.andThen(Effect.sleep(preparing), origin.executor.prepare(request))) : origin.executor.prepare(request)),
            read: origin.executor.read,
            write: (request) => (slow ? Effect.andThen(Deferred.succeed(sends, undefined), Effect.andThen(Effect.sleep(ceilings.timeMs), origin.executor.write(request))) : origin.executor.write(request)),
          };
          const call = callOf(yield* dispatcherOf(journal, executor));
          const settles = Effect.replicateEffect(Effect.yieldNow, 20, { discard: true });
          const running = yield* Effect.forkChild(call("message_send", { text: "hello" }));
          yield* Deferred.await(prepares);
          yield* settles;
          yield* TestClock.adjust(ceilings.timeMs);
          if (isInTime) yield* Deferred.await(sends);
          yield* settles;
          yield* TestClock.adjust(isInTime ? ceilings.timeMs : 1);
          const outcome = yield* Fiber.join(running);
          const first = { outcome, claims: yield* claimsOf(journal), mutations: origin.mutations() };
          slow = false;
          return { first, next: yield* call("message_send", { text: "hello" }), mutations: origin.mutations() };
        }),
      );
    const sent = { result: { text: "sent" } };
    const unsent = { first: { outcome: noAnswer, claims: claimed("released", "not_sent"), mutations: 0 }, next: sent, mutations: 1 };
    expect({ over: await written(ceilings.timeMs + 1, false), never: await written(Duration.infinity, false) }).toEqual({ over: unsent, never: unsent });
    expect((await written(ceilings.timeMs, true)).first).toEqual({ outcome: sent, claims: claimed("settled", "committed"), mutations: 1 });
  });
});

type CommitFailure = "before" | "after";

const switchedJournal = <A, E>(file: string, use: (journal: Journal, arm: (failure: CommitFailure) => void) => Effect.Effect<A, E, Scope.Scope>) => {
  const texts = new Map<Parameters<Carrier["Service"]["run"]>[0], string>();
  let armed: CommitFailure | undefined;
  const executed = <B>(statement: Parameters<Carrier["Service"]["run"]>[0], run: () => B): B => {
    const failure = texts.get(statement) === "COMMIT" ? armed : undefined;
    if (failure === undefined) return run();
    armed = undefined;
    if (failure === "before") throw new Error("The test carrier failed before the COMMIT ran.");
    run();
    throw new Error("The test carrier lost the result of the COMMIT.");
  };
  const switched: Carrier["Service"] = {
    ...carrier,
    prepare: (connection, text) => {
      const statement = carrier.prepare(connection, text);
      texts.set(statement, text);
      return statement;
    },
    run: (statement, params) => executed(statement, () => carrier.run(statement, params)),
    all: (statement, params) => executed(statement, () => carrier.all(statement, params)),
    values: (statement, params) => executed(statement, () => carrier.values(statement, params)),
  };
  return Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open({ path: file, key: journalKey, identity: "dispatch", generation: "fresh", migrations: journalMigrations });
      const journal = makeJournal(sql, { sealed });
      let failure: CommitFailure | undefined;
      const marking: Journal = {
        ...journal,
        handoff: (claim, send, mark) =>
          Effect.andThen(
            Effect.sync(() => {
              armed = failure;
              failure = undefined;
            }),
            journal.handoff(claim, send, mark),
          ),
      };
      return yield* use(marking, (next) => {
        failure = next;
      });
    }),
  ).pipe(Effect.provideService(Carrier, switched), Effect.provide(Reactivity.layer));
};

const attemptsIn = (journal: Journal): AttemptJournal => ({
  find: () => Effect.succeedNone,
  list: () => Effect.succeed([]),
  renewedAt: Effect.succeed(undefined),
  emptiedAt: () => Effect.succeed(undefined),
  resolve: (scope, attemptId) =>
    Effect.flatMap(Effect.orDie(journal.attemptInScope(scope, attemptId)), (row) =>
      Option.match(row, {
        onNone: () => Effect.succeedNone,
        onSome: ({ attempt, ...rest }) => Effect.map(recordOf(Option.some(attempt)), Option.map((record) => ({ ...rest, record }))),
      }),
    ),
});

describe("the browser that an attempt names", () => {
  const operation = "message.send";
  const shownIn = (journal: Journal) =>
    Effect.gen(function* () {
      const [claim] = yield* Effect.orDie(journal.claims);
      const state = yield* readAttempt(session.authorities, { attemptId: claim?.id ?? "" }, attemptsIn(journal));
      return [state.state, "executor" in state ? state.executor : undefined];
    });
  const sendingThrough = (executor: Executor) => (journal: Journal) => Effect.flatMap(dispatcherOf(journal, executor), (made) => callOf(made)("message_send", { text: "hello", intentId: "k" }));

  test.each([
    ["committed", undefined],
    ["rejected", new OriginDenied({ operation })],
  ] as const)("is the one that sent it, while it is open and once it is %s", async (state, failure) => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const { executor, reached, open } = yield* pausing(makeOrigin(site(({ effect }) => (effect === "write" ? failure : undefined))).executor, operation);
        const running = yield* Effect.forkChild(sendingThrough({ ...executor, name: "companion" })(journal));
        yield* reached;
        const during = yield* shownIn(journal);
        yield* open;
        yield* Fiber.join(running);
        return [during, yield* shownIn(journal)];
      }),
    );
    expect(observed).toEqual([["pending", "companion"], [state, "companion"]]);
  });

  test("survives a restart after a lost reply and after a cut before the settlement", async () => {
    const restarted = (first: (journal: Journal) => Effect.Effect<unknown, unknown, Scope.Scope>) =>
      scratch((file) =>
        runAt(
          Effect.gen(function* () {
            yield* withJournal(file, first, { generation: "fresh" });
            return yield* withJournal(file, (journal) => Effect.andThen(Effect.orDie(journal.recover), shownIn(journal)));
          }),
        ),
      );
    const lost = sendingThrough({ ...makeOrigin(site(({ effect }) => (effect === "write" ? new ReplyLost({ operation }) : undefined))).executor, name: "companion" });
    const cut = (journal: Journal) =>
      Effect.gen(function* () {
        const { executor, reached } = yield* pausing(makeOrigin(site()).executor, operation, true);
        yield* Effect.forkDetach(sendingThrough({ ...executor, name: "desktop" })(journal));
        yield* reached;
      });
    expect({ lost: await restarted(lost), cut: await restarted(cut) }).toEqual({ lost: ["maybe_committed", "companion"], cut: ["maybe_committed", "desktop"] });
  });

  test("is missing on an attempt that was never sent, and when the executor has no name", async () => {
    const { executor } = makeOrigin(site());
    const shown = (through: Executor) => fresh((journal) => Effect.andThen(sendingThrough(through)(journal), shownIn(journal)));
    expect({
      unsent: await shown({ ...executor, name: "companion", prepare: () => Effect.fail(new OriginDenied({ operation })) }),
      unnamed: await shown(executor),
    }).toEqual({ unsent: ["not_sent", undefined], unnamed: ["committed", undefined] });
  });
});

describe("a marker commit that fails and a committed value outside the output", () => {
  for (const [failure, state, outcome] of [
    ["before", "released", "not_sent"],
    ["after", "dispatched", "maybe_committed"],
  ] as const)
    test(`a read claim whose marker commit fails ${failure} it ran is refused as unknown, keeps the state the journal reads back and sends nothing`, () =>
      scratch((file) =>
        runAt(
          switchedJournal(file, (journal, arm) =>
            Effect.gen(function* () {
              const origin = makeOrigin(site());
              const call = callOf(yield* dispatcherOf(journal, origin.executor));
              arm(failure);
              const outcome = yield* call("conversation_read", {});
              const sent = origin.sent().length;
              const claims = yield* claimsOf(journal);
              return { outcome, sent, claims, after: yield* call("conversation_read", {}) };
            }),
          ),
        ),
      ).then((observed) => expect(observed).toEqual({ outcome: unknownOutcome, sent: 0, claims: [[state, outcome]], after: { result: { id: "c" } } })));

  for (const [failure, state, outcome] of [
    ["before", "released", "not_sent"],
    ["after", "dispatched", null],
  ] as const)
    test(`a write without invalidated entities whose marker commit fails ${failure} it ran is refused as unknown, keeps the state the journal reads back and sends no mutation`, () =>
      scratch((file) =>
        runAt(
          switchedJournal(file, (journal, arm) =>
            Effect.gen(function* () {
              const origin = makeOrigin(site());
              const call = callOf(yield* dispatcherOf(journal, origin.executor));
              arm(failure);
              const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
              return { outcome, mutations: origin.mutations(), claims: yield* claimsOf(journal) };
            }),
          ),
        ),
      ).then((observed) => expect(observed).toEqual({ outcome: unknownOutcome, mutations: 0, claims: [[state, outcome]] })));

  test("a write whose grant is revoked at its marker commit is refused when the commit rolled back and unknown when it ran, with no mutation either way", async () => {
    const run = (failure: CommitFailure) =>
      scratch((file) =>
        runAt(
          switchedJournal(file, (journal, arm) =>
            Effect.gen(function* () {
              const { answer, bound, revoke } = revoking(() => false);
              const origin = makeOrigin(answer);
              const store: Journal = { ...journal, handoff: (...args) => Effect.andThen(revoke, journal.handoff(...args)) };
              const call = callOf(yield* dispatcherOf(store, origin.executor, {}, bound));
              arm(failure);
              const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
              return { outcome, mutations: origin.mutations(), claims: yield* claimsOf(journal) };
            }),
          ),
        ),
      );
    expect({ before: await run("before"), after: await run("after") }).toEqual({
      before: { outcome: denied, mutations: 0, claims: [["released", "not_sent"]] },
      after: { outcome: unknownOutcome, mutations: 0, claims: [["dispatched", null]] },
    });
  });

  test("a write that arrived with a result of one byte or one row above its ceiling is unknown to the caller, a repeat gets its receipt, and a result at the ceiling is returned", async () => {
    const Rows = Schema.Struct({ items: Schema.Array(Schema.Json) });
    const bare = JSON.stringify({ text: "" }).length;
    const run = (value: Json, output: WriteBinding["output"] = send.output) =>
      fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          const call = yield* sending(journal, origin.executor, () => Effect.succeed(value), session, output);
          const outcome = yield* call({ text: "hello", intentId: "intent-1" });
          const repeat = yield* call({ text: "hello", intentId: "intent-1" });
          return { outcome: "result" in outcome ? "result" : outcome, repeat: "result" in repeat ? repeat.result : repeat, mutations: origin.mutations(), claims: yield* claimsOf(journal) };
        }),
      );
    const items = (count: number) => ({ items: Array.from({ length: count }, () => 0) });
    const observed = {
      bytes: await run({ text: "x".repeat(ceilings.resultBytes - bare) }),
      byteAbove: await run({ text: "x".repeat(ceilings.resultBytes - bare + 1) }),
      rows: await run(items(ceilings.rows), Rows),
      rowAbove: await run(items(ceilings.rows + 1), Rows),
    };
    const claims: Array<[ClaimState, Outcome]> = [["settled", "committed"]];
    const arrived = (outcome: "result" | typeof unknownOutcome) => ({ outcome, repeat: { duplicateOf: expect.any(String), outcome: "committed" }, mutations: 1, claims });
    expect(observed).toEqual({ bytes: arrived("result"), byteAbove: arrived(unknownOutcome), rows: arrived("result"), rowAbove: arrived(unknownOutcome) });
  });

  test("a write that arrived and whose settlement cannot be stored is unknown to the caller and leaves one error in the log, and a defect before the send stays a defect", async () => {
    const locked = new SqlError.SqlError({ reason: SqlError.classifySqliteError(new Error("database is locked"), { message: "database is locked", operation: "execute" }) });
    const run = (broken: Partial<Journal>) => {
      const logged: Array<string> = [];
      return fresh((journal) =>
        Effect.gen(function* () {
          const origin = makeOrigin(site());
          const call = callOf(yield* dispatcherOf({ ...journal, ...broken }, origin.executor));
          const exit = yield* Effect.exit(call("message_send", { text: "hello", intentId: "intent-1" }));
          return { outcome: Exit.isSuccess(exit) ? exit.value : Cause.hasDies(exit.cause) ? "defect" : "interrupted", logged, mutations: origin.mutations(), claims: yield* claimsOf(journal) };
        }).pipe(Effect.provide(Logger.layer([Logger.make(({ logLevel }) => void logged.push(logLevel))]))),
      );
    };
    expect({ settlement: await run({ settle: () => Effect.fail(locked) }), beforeSend: await run({ spend: () => Effect.fail(locked) }) }).toEqual({
      settlement: { outcome: unknownOutcome, logged: ["Error"], mutations: 1, claims: [["dispatched", null]] },
      beforeSend: { outcome: "defect", logged: [], mutations: 0, claims: [["claimed", null]] },
    });
  });

  test("a write that commits with a value outside its output is unknown to the caller, and its attempt reads committed with its receipt and no value", async () => {
    const observed = await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const origin = makeOrigin(site((sent) => (sent.request.operation === "message.send" ? ok(JSON.stringify({ text: ["outside-output"] })) : undefined)));
              const call = callOf(yield* dispatcherOf(journal, origin.executor));
              const outcome = yield* call("message_send", { text: "hello", intentId: "intent-1" });
              const [claim] = yield* Effect.orDie(journal.claims);
              const attemptId = claim?.id ?? "";
              const shown = yield* Effect.result(readAttempt(session.authorities, { attemptId }, attemptsIn(journal)));
              const stored = yield* Effect.orDie(journal.attemptOf(attemptId));
              return {
                outcome,
                mutations: origin.mutations(),
                shown: Result.map(shown, (state) => (state.state === "committed" ? { state: state.state, receipt: state.receipt === attemptId, value: state.value } : state)),
                stored: JSON.stringify(stored).includes("outside-output"),
              };
            }),
          { generation: "fresh" },
        ),
      ),
    );
    expect(observed).toEqual({ outcome: unknownOutcome, mutations: 1, shown: Result.succeed({ state: "committed", receipt: true, value: null }), stored: false });
  });
});

describe("a write without a sign-in", () => {
  test("ends as not sent before any browser, names the sign-in before a used-up limit and uses up nothing, and a repeated write still has its receipt", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const lease = leasing(origin.executor);
        const writing = <A>(signedOut: boolean, limits: Limits, use: (write: (input: Json) => Effect.Effect<Called>) => Effect.Effect<A>) =>
          Effect.scoped(
            Effect.flatMap(
              makeDispatcher<typeof send>(journal, settingsOf(limits, always), { message_send: { ...writeBinding, signedOut } }, session).pipe(Effect.provideService(ExecutorLease, lease.service), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones))),
              (dispatcher) => use((input) => callOf(dispatcher)("message_send", input)),
            ),
          );
        const first = yield* writing(false, limitsOf(), (write) => write({ text: "hello", intentId: "intent-1" }));
        const before = (yield* ledger(journal, sends)).spent;
        yield* advance(1);
        const [repeated, unsent] = yield* writing(true, limitsOf(), (write) => Effect.all([write({ text: "hello", intentId: "intent-1" }), write({ text: "bye", intentId: "intent-2" })]));
        const after = (yield* ledger(journal, sends)).spent;
        const limited = yield* writing(true, limitsOf({ classLimit: 0 }), (write) => write({ text: "later" }));
        const [written] = yield* Effect.orDie(journal.claims);
        return { first, repeated, id: written?.id ?? "", unsent, limited, used: JSON.stringify(after) === JSON.stringify(before) ? "nothing" : { before, after }, acquired: lease.acquired(), claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toMatchObject({
      first: { result: { text: "sent" } },
      repeated: { result: { duplicateOf: observed.id, outcome: "committed" } },
      unsent: { error: { class: "SignedOut" } },
      limited: { error: { class: "SignedOut" } },
      used: "nothing",
      acquired: 1,
      claims: [
        ["settled", "committed"],
        ["released", "not_sent"],
      ],
    });
  });
});

describe("one intent of two registrations and of a stdio profile", () => {
  const issuer = "https://studio.tail1234.ts.net";
  const holders = {
    first: { entry: "tailscale", issuer, clientId: "A".repeat(22) },
    second: { entry: "tailscale", issuer, clientId: "B".repeat(22) },
    named: { entry: "stdio", profile: "claude" },
  } as const;
  type Name = keyof typeof holders;
  const hello = { text: "hello", intentId: "intent-1" };
  const other = { ...hello, text: "other" };
  const reply = (at: number) => ({ result: { text: `reply ${at}` } });
  const receiptOf = (duplicateOf = "") => ({ result: { duplicateOf, outcome: "committed" } });
  const repeatRefused = { error: expect.objectContaining({ class: "InputInvalid" }) };

  const boundTo = (name: Name): Session => {
    const principal = Result.getOrThrow(principalOf(holders[name]));
    return { ...session, scope: scopeOf(principal), authorities: fencedBy(Effect.succeed({ ...granted, principal, grant: { ...granted.grant, principal: holders[name] } })) };
  };

  const numbered = () => {
    let replies = 0;
    return makeOrigin(site(({ effect }) => (effect === "write" ? ok(JSON.stringify({ text: `reply ${(replies += 1)}` })) : undefined)));
  };

  const three = <A, E, R>(use: (name: Name) => Effect.Effect<A, E, R>) => Effect.all({ first: use("first"), second: use("second"), named: use("named") });

  const writesBy = (journal: Journal) => three((name) => Effect.map(Effect.orDie(journal.attemptsOf(session.account, boundTo(name).scope, "message_send", 10)), (writes) => writes.map(({ attemptId }) => attemptId)));

  const attemptOf = (journal: Journal, name: Name) => Effect.map(Effect.orDie(journal.attemptByIntent(session.account, boundTo(name).scope, hello.intentId)), Option.match({ onNone: () => "absent", onSome: ({ attempt }) => attempt.state }));

  test("is admitted, read, retried and repeated by each of them on its own", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = numbered();
        const calls = yield* three((name) => Effect.map(dispatcherOf(journal, origin.executor, {}, boundTo(name), limitsOf({ routeLimit: 30 })), callOf));
        const call = (name: Name, input: Json) => calls[name]("message_send", input);
        const admitted = { first: yield* call("first", hello), others: [yield* attemptOf(journal, "second"), yield* attemptOf(journal, "named")], second: yield* Effect.andThen(advance(1), call("second", hello)), named: yield* Effect.andThen(advance(1), call("named", hello)) };
        yield* advance(1);
        const written = yield* writesBy(journal);
        const ids = Object.values(written).flat();
        const readable = yield* three((name) => Effect.map(Effect.forEach(ids, (id) => Effect.orDie(journal.attemptInScope(boundTo(name).scope, id))), (found) => found.map(Option.isSome)));
        const retried = yield* three((name) => call(name, hello));
        const repeat = { text: "hello", repeatOf: ids[0] ?? "" };
        return { admitted, ids, claims: (yield* Effect.orDie(journal.claims)).length, readable, retried, repeated: { second: yield* call("second", repeat), named: yield* call("named", repeat), first: yield* call("first", repeat) }, mutations: origin.mutations() };
      }),
    );
    const { ids } = observed;
    expect(observed).toEqual({
      admitted: { first: reply(1), others: ["absent", "absent"], second: reply(2), named: reply(3) },
      ids: [expect.any(String), expect.any(String), expect.any(String)],
      claims: 3,
      readable: { first: [true, false, false], second: [false, true, false], named: [false, false, true] },
      retried: { first: receiptOf(ids[0]), second: receiptOf(ids[1]), named: receiptOf(ids[2]) },
      repeated: { second: repeatRefused, named: repeatRefused, first: reply(4) },
      mutations: 4,
    });
  });

  test("resumes the unsent write of the one that asked, and is a new write of the others", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = numbered();
        const identity = yield* identityOf({ text: "hello" }).pipe(Effect.provide(Digest.layerWebCrypto));
        yield* Effect.orDie(
          journal.admit(counted, { ...boundTo("first"), tool: "message_send", operation: "message.send", effect: "write", origin: fixture, class: "message", route: "send", weight: 1, requests: 3, identity, intent: hello.intentId }),
        );
        const calls = yield* three((name) => Effect.map(dispatcherOf(journal, origin.executor, {}, boundTo(name)), callOf));
        const others = [yield* calls.second("message_send", other), yield* calls.named("message_send", { ...hello, text: "another" })];
        const before = { waiting: yield* attemptOf(journal, "first"), written: yield* writesBy(journal) };
        const resumed = yield* calls.first("message_send", hello);
        return { others, waiting: before.waiting, resumed, done: yield* attemptOf(journal, "first"), sameWrites: Bun.deepEquals(before.written, yield* writesBy(journal)), claims: (yield* Effect.orDie(journal.claims)).length };
      }),
    );
    expect(observed).toEqual({
      others: [reply(1), reply(2)],
      waiting: "pending",
      resumed: reply(3),
      done: "committed",
      sameWrites: true,
      claims: 3,
    });
  });

  test("delivers a late reply to the one that waits for it, while the others get their own", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = numbered();
        const paused = yield* pausing(origin.executor, "message.send", true);
        const calls = yield* three((name) => Effect.map(dispatcherOf(journal, paused.executor, {}, boundTo(name)), callOf));
        const late = yield* Effect.forkChild(calls.first("message_send", hello));
        yield* paused.reached;
        const others = [yield* calls.second("message_send", other), yield* calls.named("message_send", { ...hello, text: "another" })];
        const meanwhile = yield* three((name) => attemptOf(journal, name));
        yield* paused.open;
        return { others, meanwhile, late: yield* Fiber.join(late) };
      }),
    );
    expect(observed).toEqual({ others: [reply(2), reply(3)], meanwhile: { first: "pending", second: "committed", named: "committed" }, late: reply(1) });
  });
});

describe("the author chain", () => {
  const committed = (sent: number): Settlement => ({ outcome: "committed", value: { sent } });
  const uncertain = { state: "maybe_committed", retry: "check_first" } as const;
  const unsent = { state: "rejected", retry: "as_is" } as const;
  const receiptIn = (answer: { readonly _tag: string }) => {
    const { receipt, winner } = answer as { readonly _tag: string; readonly receipt?: { readonly id: string }; readonly winner?: string };
    return receipt?.id ?? winner ?? "";
  };
  const toldBy = <A extends { readonly _tag: string }, E extends { readonly _tag: string }>(work: Effect.Effect<A | string | void, E>) =>
    Effect.map(Effect.result(work), (result) => (Result.isFailure(result) ? result.failure._tag : typeof result.success === "object" ? result.success._tag : "done"));
  const turn = Effect.promise(() => new Promise<void>((resolve) => void setImmediate(resolve)));
  const untilTrue = (reached: () => boolean, between: () => Effect.Effect<void> = () => Effect.void) =>
    Effect.suspend(() => {
      const end = Date.now() + 30_000;
      return Effect.whileLoop({ while: () => !reached() && Date.now() < end, body: () => Effect.andThen(turn, between()), step: () => undefined });
    });
  const diskError = (code: number, message: string) => Object.assign(new Error(message), { code });

  const inChain = <A, E>(use: (stage: { readonly journal: Journal; readonly chain: AuthorChain; readonly id: string }) => Effect.Effect<A, E, Scope.Scope>, bound: Session = author) =>
    fresh((journal) =>
      Effect.gen(function* () {
        const chain = yield* chainOf(journal, bound);
        return yield* use({ journal, chain, id: yield* chain.open("page_click") });
      }),
    );

  test("a repeated action gets its receipt with the current capture and is sent once, after a lost reply, after later actions, with a full capture store, after its session ended and after a restart", async () => {
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const runner = makeRunner();
          const first = yield* withStore(
            file,
            (journal) =>
              Effect.gen(function* () {
                const chain = yield* chainOf(journal);
                const id = yield* chain.open("page_click");
                const action = click(id, id);
                const won = yield* runner.act(chain, action);
                const lostReply = yield* runner.act(chain, action);
                yield* chain.captureEnded(receiptIn(won), "lost");
                const lostCapture = yield* runner.act(chain, action);
                const next = yield* runner.act(chain, click(id, receiptIn(won)));
                runner.fillCaptures();
                const full = yield* runner.act(chain, action);
                const refused = yield* runner.act(chain, click(id, receiptIn(next)));
                yield* chain.end("page_click", id);
                return { action, won, repeats: [lostReply, lostCapture, full, yield* runner.act(chain, action)], next: next._tag, refused: refused._tag };
              }),
            { generation: "fresh" },
          );
          const restarted = yield* withStore(file, (journal) => Effect.andThen(journal.recover, Effect.flatMap(chainOf(journal), (chain) => runner.act(chain, first.action))));
          return { ...first, restarted, sends: runner.sends(), captures: runner.captures() };
        }),
      ),
    );
    const receipt = (disposition: CaptureDisposition): ActionReceipt => ({ id: receiptIn(observed.won), after: observed.action.after, attempt: { state: "committed", receipt: receiptIn(observed.won), value: { sent: 1 }, continuation: null }, capture: { id: "capture-1", disposition } });
    const { sends: sent, captures, won, repeats, next, refused, restarted } = observed;
    expect({ sent, captures, won, repeats, next, refused, restarted }).toEqual({
      sent: 2,
      captures: 2,
      won: { _tag: "Won", receipt: receipt("pending") },
      repeats: (["pending", "lost", "lost", "lost"] as const).map((disposition) => ({ _tag: "Recorded", receipt: receipt(disposition) })),
      next: "Won",
      refused: "CaptureUnavailable",
      restarted: { _tag: "Recorded", receipt: receipt("lost") },
    });
  });

  test("an action whose engine ended between its marker and its outcome is uncertain after the restart with its fence moved, is never sent again and then frees the next position", async () => {
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const runner = makeRunner();
          const broken = new SqlError.SqlError({ reason: SqlError.classifySqliteError(diskError(10, "disk I/O error"), { message: "disk I/O error", operation: "execute" }) });
          const before = yield* withStore(
            file,
            (journal) =>
              Effect.gen(function* () {
                const chain = yield* chainOf({ ...journal, settle: () => Effect.fail(broken) });
                const id = yield* chain.open("page_click");
                const answer = yield* Effect.flip(runner.act(chain, click(id, id), { invalidates: ["page:7"] }));
                const repeat = yield* runner.act(chain, click(id, id));
                return { id, answer, repeat, next: yield* runner.act(chain, click(id, receiptIn(repeat))) };
              }),
            { generation: "fresh" },
          );
          const after = yield* withStore(file, (journal) =>
            Effect.gen(function* () {
              const fence = Effect.all([journal.fenceOf(author.account, "page:7"), journal.storable(author.account, "page:7", 1)]);
              const fences = [yield* fence];
              const recovered = yield* journal.recover;
              fences.push(yield* fence, [2, yield* journal.storable(author.account, "page:7", 2)]);
              const chain = yield* chainOf(journal);
              const action = click(before.id, before.id);
              const direct = yield* chain.dispatch(action, { origin: fixture, capture: "capture-x", invalidates: [], send: () => Effect.die(new Error("sent again")) });
              const repeats = [yield* runner.act(chain, action), direct, yield* runner.act(chain, click(before.id, before.id, "#other"))];
              const sent = runner.sends();
              return { fences, recovered, repeats, sent, next: (yield* runner.act(chain, click(before.id, receiptIn(direct))))._tag };
            }),
          );
          return { before, after };
        }),
      ),
    );
    const id = receiptIn(observed.before.repeat);
    const receipt = (attempt: ActionReceipt["attempt"]): ActionReceipt => ({ id, after: observed.before.id, attempt, capture: { id: "capture-1", disposition: "pending" } });
    expect({ ...observed.before, ...observed.after, nextBefore: observed.before.next }).toEqual({
      id: observed.before.id,
      answer: { _tag: "OutcomeUnknown" },
      repeat: { _tag: "Recorded", receipt: receipt({ state: "pending" }) },
      nextBefore: { _tag: "Unusable", reason: "predecessorRunning" },
      fences: [
        [1, false],
        [2, false],
        [2, true],
      ],
      recovered: { unknown: [id], eligible: [] },
      repeats: [
        { _tag: "Recorded", receipt: receipt(uncertain) },
        { _tag: "Recorded", receipt: receipt(uncertain) },
        { _tag: "Taken", winner: id },
      ],
      sent: 1,
      next: "Won",
    });
  });

  for (const connections of [1, 2] as const)
    test(`of two actions at once behind one predecessor over ${connections} connection(s) one is sent, and the other learns the winning receipt while the winner runs`, async () => {
      const race = (second: string) =>
        scratch((file) =>
          runAt(
            Effect.gen(function* () {
              const release = yield* Deferred.make<void>();
              const bothMarking = yield* Deferred.make<void>();
              const runner = makeRunner((sent) => Effect.as(Deferred.await(release), committed(sent)));
              let marking = 0;
              const options = { at: (step: string) => (step === "position" ? Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true }) : Effect.void) };
              const latched = (journal: Journal): Journal => ({
                ...journal,
                markAction: (...args) =>
                  Effect.suspend(() => {
                    marking += 1;
                    return Effect.andThen(marking === 2 ? Deferred.succeed(bothMarking, undefined) : Deferred.await(bothMarking), journal.markAction(...args));
                  }),
              });
              const clock = () => (marking >= 2 ? advance(10) : Effect.void);
              return yield* withStore(
                file,
                (one) =>
                  withStore(
                    file,
                    (two) =>
                      Effect.gen(function* () {
                        const chains = [yield* chainOf(latched(one)), yield* chainOf(latched(connections === 1 ? one : two))] as const;
                        const id = yield* chains[0].open("page_click");
                        const bothLooked = yield* Deferred.make<void>();
                        let looked = 0;
                        const beforeMarker = Effect.suspend(() => {
                          looked += 1;
                          return looked === 2 ? Effect.asVoid(Deferred.succeed(bothLooked, undefined)) : Deferred.await(bothLooked);
                        });
                        const calls = yield* Effect.forEach([click(id, id), click(id, id, second)], (action, index) => Effect.forkChild(runner.act(chains[index === 0 ? 0 : 1], action, { beforeMarker })));
                        const answered = () =>
                          calls.flatMap((call) => {
                            const exit = call.pollUnsafe();
                            return exit === undefined ? [] : [Exit.isSuccess(exit) ? exit.value : Cause.pretty(exit.cause)];
                          });
                        yield* untilTrue(() => runner.sends() > 0 && answered().length + runner.sends() >= 2, clock);
                        const [early, during] = [answered(), runner.sends()];
                        yield* Deferred.succeed(release, undefined);
                        yield* untilTrue(() => answered().length === 2, clock);
                        const ends = answered().map((answer) => (typeof answer === "string" ? { _tag: answer } : answer));
                        return { looked, early, during, tags: ends.map(({ _tag }) => _tag).toSorted(), ids: new Set(ends.map(receiptIn)).size, sends: runner.sends() };
                      }),
                    { options },
                  ),
                { generation: "fresh", options },
              );
            }),
          ),
        );
      const receipt: ActionReceipt = { id: expect.any(String), after: expect.any(String), attempt: { state: "pending" }, capture: { id: expect.any(String), disposition: "pending" } };
      expect({ same: await race("#save"), other: await race("#other") }).toEqual({
        same: { looked: 2, early: [{ _tag: "Recorded", receipt }], during: 1, tags: ["Recorded", "Won"], ids: 1, sends: 1 },
        other: { looked: 2, early: [{ _tag: "Taken", winner: expect.any(String) }], during: 1, tags: ["Taken", "Won"], ids: 1, sends: 1 },
      });
    });

  test("while an action runs, neither its finished capture nor the capture of a page look frees the next position", async () => {
    const observed = await inChain(({ chain, id }) =>
      Effect.gen(function* () {
        const [started, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const runner = makeRunner((sent) => Effect.as(sent === 1 ? Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(release)) : Effect.void, committed(sent)));
        const running = yield* Effect.forkChild(runner.act(chain, click(id, id)));
        yield* Deferred.await(started);
        const receipt = receiptIn(yield* runner.act(chain, click(id, id)));
        yield* chain.captureEnded("capture-of-a-look", "complete");
        yield* chain.captureEnded(receipt, "complete");
        const during = [yield* runner.act(chain, click(id, receipt)), yield* runner.act(chain, click(id, "capture-of-a-look"))];
        const sent = runner.sends();
        yield* Deferred.succeed(release, undefined);
        const won = yield* Fiber.join(running);
        return { during, sent, capture: won._tag === "Won" ? won.receipt.capture.disposition : won, after: (yield* runner.act(chain, click(id, receipt)))._tag };
      }),
    );
    expect(observed).toEqual({
      during: [
        { _tag: "Unusable", reason: "predecessorRunning" },
        { _tag: "Unusable", reason: "unknownPredecessor" },
      ],
      sent: 1,
      capture: "complete",
      after: "Won",
    });
  });

  test("an unknown, foreign or ended session, a session of a lost journal and a receipt of another session start no action", async () => {
    const accounts = [...authorRights.accounts, { kind: "account", account: "account-b", integration: "fixture" }] as const;
    const elsewhere = Result.getOrThrow(profileOf("profile-2"));
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const runner = makeRunner();
          const step = { origin: fixture, capture: "capture-x", invalidates: [], send: () => Effect.die(new Error("sent from an unusable position")) };
          const both = (chain: AuthorChain, action: AuthorAction) => Effect.map(Effect.all([chain.lookup(action), chain.dispatch(action, step)]), (answers) => answers.map((answer) => (answer._tag === "Unusable" ? answer.reason : answer._tag)));
          const seen = yield* withStore(
            file,
            (journal) =>
              Effect.gen(function* () {
                const chain = yield* chainOf(journal);
                const otherAccount = yield* chainOf(journal, { ...author, account: "account-b", authorities: fencedBy(Effect.succeed({ ...authorRights, accounts })) });
                const rights: Authorities = { ...authorRights, principal: elsewhere, grant: { ...authorRights.grant, principal: { entry: "stdio", profile: elsewhere.profile } } };
                const otherScope = yield* chainOf(journal, { ...author, scope: scopeOf(elsewhere), authorities: fencedBy(Effect.succeed(rights)) });
                const [id, second] = [yield* chain.open("page_click"), yield* chain.open("page_click")];
                const receipt = receiptIn(yield* runner.act(chain, click(second, second)));
                yield* otherAccount.end("page_click", id);
                yield* otherScope.end("page_click", id);
                const usable = yield* chain.lookup(click(id, id));
                const refused = {
                  unknown: yield* both(chain, click("no-session", "no-session")),
                  account: yield* both(otherAccount, click(id, id)),
                  scope: yield* both(otherScope, click(id, id)),
                  accountRepeat: yield* both(otherAccount, click(second, second)),
                  receipt: yield* both(chain, click(id, receipt)),
                  session: yield* both(chain, click(id, second)),
                };
                yield* chain.end("page_click", second);
                return { id, usable: usable._tag, refused: { ...refused, ended: yield* both(chain, click(second, receipt)) } };
              }),
            { generation: "fresh" },
          );
          const lost = yield* withStore(`${file}.renewed`, (journal) => Effect.flatMap(chainOf(journal), (chain) => both(chain, click(seen.id, seen.id))), { generation: "fresh" });
          return { usable: seen.usable, ...seen.refused, lost, sends: runner.sends() };
        }),
      ),
    );
    const twice = <const R extends string>(reason: R) => [reason, reason];
    expect(observed).toEqual({
      usable: "Free",
      unknown: twice("unknownSession"),
      account: twice("unknownSession"),
      scope: twice("unknownSession"),
      accountRepeat: twice("unknownSession"),
      receipt: twice("unknownPredecessor"),
      session: twice("unknownPredecessor"),
      ended: twice("endedSession"),
      lost: twice("unknownSession"),
      sends: 1,
    });
  });

  test("a full disk at the marker sends nothing and says so with the error of the disk, and the same action goes out once there is space", async () => {
    const observed = await scratch((file) =>
      runAt(
        withStore(
          file,
          (journal, sql) =>
            Effect.gen(function* () {
              const chain = yield* chainOf(journal);
              const runner = makeRunner();
              const id = yield* chain.open("page_click");
              const action = click(id, id);
              const [pages] = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
              yield* sql.unsafe(`PRAGMA max_page_count = ${pages?.page_count ?? 0}`);
              const failure = yield* Effect.flip(runner.act(chain, action, { invalidates: Array.from({ length: 5_000 }, (_, index) => `page:${index}`) }));
              const full = { code: failure._tag === "SqlError" && typeof failure.reason.cause === "object" && failure.reason.cause !== null && "code" in failure.reason.cause ? failure.reason.cause.code : failure, sends: runner.sends(), position: yield* chain.lookup(action), claims: yield* journal.claims };
              yield* sql.unsafe("PRAGMA max_page_count = 1000000");
              return { full, later: (yield* runner.act(chain, action))._tag, sends: runner.sends() };
            }),
          { generation: "fresh" },
        ),
      ),
    );
    expect(observed).toEqual({ full: { code: 13, sends: 0, position: { _tag: "Free" }, claims: [] }, later: "Won", sends: 1 });
  });

  test("a marker commit whose acknowledgement fails sends nothing: the position stays free when it did not run, holds an unsent receipt when it did, and is unknown while the journal cannot be read", async () => {
    const run = (when: "before" | "after", readable = true) =>
      scratch((file) =>
        runAt(
          Effect.suspend(() => {
            let armed = false;
            let blind = false;
            const intercept = (text: string) => {
              if (blind && text.includes("FROM author_action")) {
                blind = false;
                return { when: "before", error: diskError(10, "disk I/O error") } as const;
              }
              if (!armed || text !== "COMMIT") return undefined;
              armed = false;
              blind = !readable;
              return { when, error: diskError(10, "disk I/O error") } as const;
            };
            return withStore(
              file,
              (journal) =>
                Effect.gen(function* () {
                  const chain = yield* chainOf(journal);
                  const runner = makeRunner();
                  const id = yield* chain.open("page_click");
                  const answer = yield* Effect.result(runner.act(chain, click(id, id), { beforeMarker: Effect.sync(() => void (armed = true)) }));
                  const sends = runner.sends();
                  const repeat = yield* runner.act(chain, click(id, id));
                  const attempt = (given: typeof repeat): Json => ("receipt" in given ? [given._tag, given.receipt.attempt] : given);
                  return { answer: Result.isSuccess(answer) ? attempt(answer.success) : answer.failure._tag, sends, repeat: attempt(repeat), sendsAfter: runner.sends() };
                }),
              { generation: "fresh", intercept },
            );
          }),
        ),
      );
    const sentThen = ["Won", { state: "committed", receipt: expect.any(String), value: { sent: 1 }, continuation: null }];
    expect({ before: await run("before"), after: await run("after"), blindBefore: await run("before", false), blindAfter: await run("after", false) }).toEqual({
      before: { answer: "SqlError", sends: 0, repeat: sentThen, sendsAfter: 1 },
      after: { answer: ["Won", unsent], sends: 0, repeat: ["Recorded", unsent], sendsAfter: 0 },
      blindBefore: { answer: "OutcomeUnknown", sends: 0, repeat: sentThen, sendsAfter: 1 },
      blindAfter: { answer: "OutcomeUnknown", sends: 0, repeat: ["Recorded", { state: "pending" }], sendsAfter: 0 },
    });
  });

  test("a right that is withdrawn between lookup and marker sends nothing and leaves the position free, one withdrawn before the lookup hides the receipt, and one withdrawn in the action withholds its result", async () => {
    let live: Authorities = authorRights;
    const bound: Session = { ...author, authorities: fencedBy(Effect.sync(() => live)) };
    const grant = (rights: Authorities) => Effect.sync(() => void (live = rights));
    const none: Authorities = { ...authorRights, tools: [] };
    const observed = await inChain(
      ({ journal, chain, id }) =>
        Effect.gen(function* () {
          const runner = makeRunner((sent) => Effect.as(grant(none), committed(sent)));
          const action = click(id, id);
          const withdrawn = yield* toldBy(runner.act(chain, action, { beforeMarker: grant(none) }));
          const sends = runner.sends();
          const claims = yield* claimsOf(journal);
          yield* grant(authorRights);
          const during = yield* toldBy(runner.act(chain, action));
          const refused = [yield* toldBy(chain.lookup(action)), yield* toldBy(chain.open("page_click")), yield* toldBy(chain.end("page_click", id))];
          const readOnly = yield* toldBy(chain.open("page_look"));
          yield* grant(authorRights);
          const reading = yield* toldBy(chain.open("page_look"));
          const repeat = yield* runner.act(chain, action);
          return { withdrawn, sends, claims, during, refused, readOnly, reading, repeat: repeat._tag, sendsAfter: runner.sends() };
        }),
      bound,
    );
    const refusal = "GrantDenied";
    expect(observed).toEqual({ withdrawn: refusal, sends: 0, claims: [], during: "OutcomeUnknown", refused: [refusal, refusal, refusal], readOnly: refusal, reading: refusal, repeat: "Recorded", sendsAfter: 1 });
  });

  const stoppedBy = (stop: "pause" | "mark", stopped: () => boolean): Partial<Session> => {
    const whileOpen: WhileOpen = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.suspend((): Effect.Effect<A, E | AccountPaused, R> => (stopped() ? Effect.fail(new AccountPaused({ account: author.account })) : work));
    return stop === "pause" ? { whileOpen } : { unmarked: Effect.suspend(() => (stopped() ? Effect.fail(new AccountMarked({ account: author.account, mark: "AccountCheckpoint" })) : Effect.void)) };
  };

  test.each([
    ["pause", "AccountPaused"],
    ["mark", "AccountCheckpoint"],
  ] as const)("a %s of the account before the marker sends nothing and leaves the position free", async (stop, refusal) => {
    let stopped = false;
    const observed = await inChain(
      ({ chain, id }) =>
        Effect.gen(function* () {
          const runner = makeRunner();
          stopped = true;
          const refused = yield* toldBy(runner.act(chain, click(id, id)));
          stopped = false;
          return { refused, sends: runner.sends(), later: (yield* runner.act(chain, click(id, id)))._tag };
        }),
      { ...author, ...stoppedBy(stop, () => stopped) },
    );
    expect(observed).toEqual({ refused: refusal, sends: 0, later: "Won" });
  });

  test("the result of an action is shown by the rights that hold after its send, also when the account left meanwhile", async () => {
    const none: Authorities = { ...authorRights, tools: [] };
    const run = (before: Authorities, after: Authorities) => {
      let live: Authorities = authorRights;
      const bound: Session = { ...author, authorities: fencedBy(Effect.sync(() => live)), afterSend: fencedBy(Effect.succeed(after)) };
      return inChain(({ chain, id }) => toldBy(makeRunner((sent) => Effect.sync(() => ((live = before), committed(sent)))).act(chain, click(id, id))), bound);
    };
    expect({ left: await run(none, authorRights), withdrawn: await run(authorRights, none) }).toEqual({ left: "Won", withdrawn: "OutcomeUnknown" });
  });

  test("the send of an action gets a deadline 60,000 ms after its marker and the claim of its receipt, and a wait the site asks for holds for the origin of the action", async () => {
    const until = start + ceilings.timeMs;
    const observed = await inChain(({ journal, chain, id }) =>
      Effect.gen(function* () {
        yield* advance(5_000);
        let given: ReadonlyArray<unknown> = [];
        const runner = makeRunner((_, notAfter) =>
          Effect.gen(function* () {
            const { claim, account } = yield* Admitted;
            given = [notAfter, account, claim];
            return { outcome: "maybe_committed", cooldown: { until, untilOrigin: "provider" } } satisfies Settlement;
          }),
        );
        const receipt = receiptIn(yield* runner.act(chain, click(id, id)));
        const wait = yield* Effect.flip(journal.cooled(author.account, fixture));
        return { given, receipt, wait: wait._tag === "CoolingDown" ? wait.until : wait };
      }),
    );
    expect(observed).toEqual({ given: [start + 5_000 + ceilings.timeMs, author.account, observed.receipt], receipt: expect.stringMatching(/./), wait: until });
  });

  test("an action behind a cooldown of its origin is refused with the end of the cooldown, sends nothing and goes out afterwards, and a cooldown of another origin of the account stops neither an action nor an ordinary write", async () => {
    const wait = { until: start + 60_000, untilOrigin: "provider" } as const;
    const told = <A extends { readonly _tag: string }>(acting: Effect.Effect<A, ToolResultError | SqlError.SqlError>) =>
      Effect.map(Effect.result(acting), (result) => {
        if (Result.isSuccess(result)) return result.success._tag;
        return result.failure._tag === "Cooldown" ? [DateTime.toEpochMillis(result.failure.until), result.failure.untilOrigin] : result.failure._tag;
      });
    const observed = await inChain(({ journal, chain, id }) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const write = callOf(yield* dispatcherOf(journal, origin.executor));
        const runner = makeRunner();
        yield* journal.coolDown(author.account, "https://other.test", wait);
        const besides = { action: yield* told(runner.act(chain, click(id, id))), write: yield* write("message_send", { text: "hello" }) };
        const next = yield* chain.open("page_click");
        const cool = journal.coolDown(author.account, fixture, wait);
        const claimsBefore = (yield* claimsOf(journal)).length;
        const between = yield* told(runner.act(chain, click(next, next), { beforeMarker: Effect.orDie(cool) }));
        const during = yield* told(runner.act(chain, click(next, next)));
        const refused = { between, during, position: yield* told(chain.lookup(click(next, next))), claims: (yield* claimsOf(journal)).length - claimsBefore, sends: runner.sends() };
        yield* advance(60_000);
        return { besides, refused, later: yield* told(runner.act(chain, click(next, next))), sends: runner.sends() };
      }),
    );
    const refusal = [wait.until, wait.untilOrigin];
    expect(observed).toEqual({
      besides: { action: "Won", write: { result: { text: "sent" } } },
      refused: { between: refusal, during: refusal, position: "Free", claims: 0, sends: 1 },
      later: "Won",
      sends: 2,
    });
  });

  test("while an action runs, no further call of its session goes out with or without repeatOf, and the same action in a new session does", async () => {
    const observed = await inChain(({ journal, chain, id }) =>
      Effect.gen(function* () {
        const [started, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const runner = makeRunner((sent) => Effect.as(sent === 1 ? Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(release)) : Effect.void, committed(sent)));
        const running = yield* Effect.forkChild(runner.act(chain, click(id, id)));
        yield* Deferred.await(started);
        const [claim] = yield* journal.claims;
        const attempt = claim?.id ?? "";
        const inside = [yield* runner.act(chain, { ...click(id, id), repeatOf: attempt }), yield* runner.act(chain, { ...click(id, attempt), repeatOf: attempt }), yield* runner.act(chain, click(id, attempt))];
        const meanwhile = runner.sends();
        const other = yield* chain.open("page_click");
        const outside = yield* runner.act(chain, click(other, other));
        yield* Deferred.succeed(release, undefined);
        return { attempt, inside, meanwhile, outside: outside._tag, running: (yield* Fiber.join(running))._tag, sends: runner.sends() };
      }),
    );
    expect(observed).toEqual({
      attempt: expect.any(String),
      inside: [{ _tag: "Taken", winner: observed.attempt }, { _tag: "Unusable", reason: "predecessorRunning" }, { _tag: "Unusable", reason: "predecessorRunning" }],
      meanwhile: 1,
      outside: "Won",
      running: "Won",
      sends: 2,
    });
  });

  test.each(["its reply was lost", "its engine ended"])("a repeatOf that names an action whose outcome is unknown because %s is refused as open and records nothing, and the same call without repeatOf goes out", async (cause) => {
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const runner = makeRunner((sent) => (sent === 1 ? Effect.succeed({ outcome: "maybe_committed" }) : Effect.succeed(committed(sent))));
          const broken = new SqlError.SqlError({ reason: SqlError.classifySqliteError(diskError(10, "disk I/O error"), { message: "disk I/O error", operation: "execute" }) });
          const id = yield* withStore(
            file,
            (journal) =>
              Effect.gen(function* () {
                const chain = yield* chainOf(cause === "its engine ended" ? { ...journal, settle: () => Effect.fail(broken) } : journal);
                const id = yield* chain.open("page_click");
                yield* Effect.result(runner.act(chain, click(id, id)));
                return id;
              }),
            { generation: "fresh" },
          );
          return yield* withStore(file, (journal) =>
            Effect.gen(function* () {
              yield* journal.recover;
              const chain = yield* chainOf(journal);
              const before = yield* journal.claims;
              const attempt = before[0]?.id ?? "";
              const repeat = { ...click(id, attempt), repeatOf: attempt };
              const mark = { origin: fixture, capture: "capture-x", invalidates: [], send: () => Effect.die(new Error("sent again")) };
              const refused = [yield* chain.lookup(repeat), yield* chain.dispatch(repeat, mark)];
              const unchanged = Bun.deepEquals(yield* journal.claims, before);
              return { state: before.map(({ outcome }) => outcome), attempt, refused, unchanged, sent: runner.sends(), without: (yield* runner.act(chain, click(id, attempt)))._tag, sends: runner.sends() };
            }),
          );
        }),
      ),
    );
    const open = { _tag: "RepeatOpen", attempt: observed.attempt } as const;
    expect(observed).toEqual({ state: ["maybe_committed"], attempt: expect.any(String), refused: [open, open], unchanged: true, sent: 1, without: "Won", sends: 2 });
  });

  test("a wait that the site asks for in reply to an action stops an ordinary write to its origin until the wait ends", async () => {
    const until = start + 60_000;
    const observed = await inChain(({ journal, chain, id }) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const write = callOf(yield* dispatcherOf(journal, origin.executor));
        yield* makeRunner(() => Effect.succeed({ outcome: "maybe_committed", cooldown: { until, untilOrigin: "provider" } })).act(chain, click(id, id));
        const refused = yield* write("message_send", { text: "hello" });
        const mutations = origin.mutations();
        yield* advance(60_000);
        return { refused: "error" in refused ? refused.error : refused, mutations, later: yield* write("message_send", { text: "hello" }) };
      }),
    );
    expect(observed).toEqual({ refused: expect.objectContaining({ class: "Cooldown" }), mutations: 0, later: { result: { text: "sent" } } });
  });

  test("an action whose caller leaves while its marker waits is recorded as unsent and frees the next position", async () => {
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const [marking, free] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const chain = yield* chainOf({ ...journal, markAction: (...args) => Effect.andThen(Effect.andThen(Deferred.succeed(marking, undefined), Deferred.await(free)), journal.markAction(...args)) });
        const id = yield* chain.open("page_click");
        const runner = makeRunner();
        const running = yield* Effect.forkChild(runner.act(chain, click(id, id)));
        yield* Deferred.await(marking);
        const leaving = yield* Effect.forkChild(Fiber.interrupt(running), { startImmediately: true });
        yield* Effect.forEach(Array.from({ length: 20 }), () => turn, { discard: true });
        yield* Deferred.succeed(free, undefined);
        yield* Fiber.join(leaving);
        const repeat = yield* runner.act(chain, click(id, id));
        const sent = runner.sends();
        return { repeat: "receipt" in repeat ? [repeat._tag, repeat.receipt.attempt] : repeat, sent, next: (yield* runner.act(chain, click(id, receiptIn(repeat))))._tag };
      }),
    );
    expect(observed).toEqual({ repeat: ["Recorded", unsent], sent: 0, next: "Won" });
  });

  test("an outcome that meets a locked journal waits for the lock and is stored", async () => {
    const locked = new SqlError.SqlError({ reason: SqlError.classifySqliteError(diskError(5, "database is locked"), { message: "database is locked", operation: "execute" }) });
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        let refusals = 3;
        const settle: Journal["settle"] = (...args) => Effect.suspend(() => ((refusals -= 1) >= 0 ? Effect.fail(locked) : journal.settle(...args)));
        const chain = yield* chainOf({ ...journal, settle });
        const id = yield* chain.open("page_click");
        const running = yield* Effect.forkChild(makeRunner().act(chain, click(id, id)));
        yield* untilTrue(
          () => running.pollUnsafe() !== undefined,
          () => advance(10),
        );
        const ended = yield* Effect.result(Fiber.join(running));
        if (Result.isFailure(ended)) return ended.failure._tag;
        return "receipt" in ended.success ? [ended.success._tag, ended.success.receipt.attempt.state] : ended.success;
      }),
    );
    expect(observed).toEqual(["Won", "committed"]);
  });

  test("an action moves the fences of its page at its marker and at its outcome, so a read that started before or during it is not stored", async () => {
    const observed = await inChain(({ journal, chain, id }) =>
      Effect.gen(function* () {
        const epochs = Effect.orDie(Effect.all([journal.fenceOf(author.account, "page:7"), journal.fenceOf(author.account, "page")]));
        const storable = (epoch: number) => Effect.orDie(journal.storable(author.account, "page:7", epoch));
        const before = yield* epochs;
        let during: ReadonlyArray<unknown> = [];
        const runner = makeRunner((sent) =>
          Effect.gen(function* () {
            const now = yield* epochs;
            during = [now, yield* storable(before[0]), yield* storable(now[0]), (yield* Effect.orDie(journal.fences([{ account: author.account, entity: "page:7" }]))).map(({ open: running }) => running)];
            return committed(sent);
          }),
        );
        yield* runner.act(chain, click(id, id), { invalidates: ["page:7"] });
        const after = yield* epochs;
        return { before, during, after, stored: [yield* storable(before[0]), yield* storable(1), yield* storable(after[0])] };
      }),
    );
    expect(observed).toEqual({ before: [0, 0], during: [[1, 1], false, false, [true]], after: [2, 2], stored: [false, false, true] });
  });

  test("an action takes nothing from the limits, stands among the writes of the account and is found by its id in its own scope alone", async () => {
    const observed = await inChain(({ journal, chain, id }) =>
      Effect.gen(function* () {
        const runner = makeRunner();
        const receipt = receiptIn(yield* runner.act(chain, click(id, id)));
        const { writes } = yield* journal.writesOf({ limit: 5 });
        const found = yield* journal.attemptInScope(author.scope, receipt);
        const foreign = yield* journal.attemptInScope("profile-2", receipt);
        const { spent, history } = yield* ledger(journal, sends);
        return { writes: writes.map(({ attemptId, tool, state }) => [attemptId === receipt, tool, state]), found: Option.map(found, ({ tool, account, attempt }) => [tool, account, attempt.state]), foreign, spent, history };
      }),
    );
    expect(observed).toEqual({ writes: [[true, "page_click", "committed"]], found: Option.some(["page_click", "account-a", "committed"]), foreign: Option.none(), spent: { class: 0, route: 0, day: 0 }, history: [] });
  });

  test("an equal action behind a new predecessor is sent anew, and repeatOf sends one repeat of a settled equal action of the session", async () => {
    const observed = await inChain(({ chain, id }) =>
      Effect.gen(function* () {
        const runner = makeRunner((sent) => Effect.succeed(sent === 4 ? { outcome: "maybe_committed" } : committed(sent)));
        const act = (after: string, more: Partial<AuthorAction> = {}) => Effect.catchTag(runner.act(chain, { ...click(id, after), ...more }), "SqlError", ({ _tag }) => Effect.succeed({ _tag }));
        const first = receiptIn(yield* act(id));
        const second = receiptIn(yield* act(first));
        const repeat = yield* act(second, { repeatOf: first });
        const head = receiptIn(repeat);
        const [lostReply, again, without] = [yield* act(second, { repeatOf: first }), yield* act(head, { repeatOf: first }), yield* act(second)];
        const sent = runner.sends();
        const other = yield* chain.open("page_click");
        const refused = [
          yield* act(head, { repeatOf: "no-receipt" }),
          yield* act(head, { repeatOf: first, command: { action: "click", selector: "#other" } }),
          yield* runner.act(chain, { ...click(other, other), repeatOf: first }),
        ];
        const unknown = receiptIn(yield* act(head));
        const open = yield* act(unknown, { repeatOf: unknown });
        refused.push(yield* act(unknown, { repeatOf: unknown, command: { action: "click", selector: "#other" } }));
        const further = yield* act(unknown, { repeatOf: head });
        const shown = (answer: { readonly _tag: string }) => [answer._tag, receiptIn(answer) === head];
        return { repeats: [repeat, lostReply, again, without].map(shown), sent, refused, isOpen: Bun.deepEquals(open, { _tag: "RepeatOpen", attempt: unknown }), further: further._tag, sends: runner.sends() };
      }),
    );
    expect(observed).toEqual({
      repeats: [
        ["Won", true],
        ["Recorded", true],
        ["Recorded", true],
        ["Taken", true],
      ],
      sent: 3,
      refused: Array.from({ length: 4 }, () => ({ _tag: "Unusable", reason: "invalidRepeat" })),
      isOpen: true,
      further: "Won",
      sends: 5,
    });
  });

  test("an equal command of another tool is another action, and the key order of a command is none", async () => {
    const observed = await inChain(({ chain, id }) =>
      Effect.gen(function* () {
        const runner = makeRunner();
        yield* runner.act(chain, click(id, id));
        const reordered = yield* runner.act(chain, { ...click(id, id), command: { selector: "#save", action: "click" } });
        return [reordered._tag, (yield* runner.act(chain, { ...click(id, id), tool: "page_type" }))._tag, runner.sends()];
      }),
    );
    expect(observed).toEqual(["Recorded", "Taken", 1]);
  });

  test("a position that another tool won names the winner alone, also after that tool is turned off", async () => {
    let live: Authorities = authorRights;
    const observed = await inChain(
      ({ chain, id }) =>
        Effect.gen(function* () {
          const runner = makeRunner(() => Effect.succeed({ outcome: "committed", value: { seen: "result of the other tool" } }));
          const typing: AuthorAction = { session: id, after: id, tool: "page_type", command: { action: "type", text: "hello" } };
          const won = yield* runner.act(chain, typing);
          live = { ...authorRights, tools: authorRights.tools.filter(({ name }) => name !== "page_type") };
          const off = yield* toldBy(chain.lookup(typing));
          const looked = yield* chain.lookup(click(id, id));
          const dispatched = yield* chain.dispatch(click(id, id), { origin: fixture, capture: "capture-x", invalidates: [], send: () => Effect.die(new Error("sent again")) });
          return { won, off, looked, dispatched, sends: runner.sends() };
        }),
      { ...author, authorities: fencedBy(Effect.sync(() => live)) },
    );
    const taken = { _tag: "Taken", winner: receiptIn(observed.won) } as const;
    expect(observed).toEqual({
      won: { _tag: "Won", receipt: expect.objectContaining({ attempt: expect.objectContaining({ value: { seen: "result of the other tool" } }) }) },
      off: "GrantDenied",
      looked: taken,
      dispatched: taken,
      sends: 1,
    });
  });

  test("typed text and its fingerprint stay out of every answer, error and log line, the text also out of the journal, and one command has another fingerprint in another session", async () => {
    const typed = ["typed", "by", "hand", "4711"].join("-");
    const logged: Array<string> = [];
    const observed = await scratch((file) =>
      runAt(
        withStore(
          file,
          (journal, sql) =>
            Effect.gen(function* () {
              const chain = yield* chainOf(journal);
              const runner = makeRunner((sent) => (sent === 1 ? Effect.die(new Error(`could not type ${typed}`)) : Effect.succeed(committed(sent))));
              const ids = [yield* chain.open("page_type"), yield* chain.open("page_type")];
              const typing = (id: string): AuthorAction => ({ session: id, after: id, tool: "page_type", command: { action: "type", text: typed } });
              const answers = yield* Effect.forEach(ids, (id) => Effect.all([runner.act(chain, typing(id)), runner.act(chain, typing(id)), runner.act(chain, { ...typing(id), command: { action: "type", text: `${typed}!` } })]));
              const rows = yield* sql<{ readonly fingerprint: string }>`SELECT author_action.*, claim.* FROM author_action JOIN claim ON claim.id = author_action.claim`;
              yield* sql`DROP TABLE author_action`;
              const failure = yield* Effect.flip(runner.act(chain, typing(ids[0] ?? "")));
              const prints = rows.map(({ fingerprint }) => fingerprint);
              const said = [JSON.stringify(answers), JSON.stringify(failure), Cause.pretty(Cause.fail(failure)), ...logged].join();
              return { first: answers[0]?.map((answer) => ("receipt" in answer ? [answer._tag, answer.receipt.attempt.state] : answer)), sessions: new Set(prints).size, told: [typed, ...prints].filter((secret) => said.includes(secret)), stored: JSON.stringify(rows).includes(typed), logged: logged.length, sends: runner.sends() };
            }).pipe(Effect.provide(Logger.layer([Logger.make(({ message, cause }) => void logged.push(`${JSON.stringify(message)} ${Cause.pretty(cause)}`))]))),
          { generation: "fresh" },
        ),
      ),
    );
    expect(observed).toEqual({
      first: [
        ["Won", "maybe_committed"],
        ["Recorded", "maybe_committed"],
        { _tag: "Taken", winner: expect.any(String) },
      ],
      sessions: 2,
      told: [],
      stored: false,
      logged: 1,
      sends: 2,
    });
  });

  for (const [name, cut] of [
    ["its caller interrupts", (running: Fiber.Fiber<unknown, unknown>) => Fiber.interrupt(running)],
    ["outlasts its 60 s", () => advance(ceilings.timeMs + 1)],
  ] as const)
    test(`an action that ${name} is uncertain, never sent again and frees the next position`, async () => {
      const observed = await inChain(({ chain, id }) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const runner = makeRunner((sent) => (sent === 1 ? Effect.andThen(Deferred.succeed(started, undefined), Effect.never) : Effect.succeed(committed(sent))));
          const running = yield* Effect.forkChild(runner.act(chain, click(id, id)));
          yield* Deferred.await(started);
          yield* cut(running);
          const ended = yield* Fiber.await(running);
          const repeat = yield* runner.act(chain, click(id, id));
          const sent = runner.sends();
          return { ended: Exit.isSuccess(ended) ? ended.value._tag : "cut", repeat: "receipt" in repeat ? [repeat._tag, repeat.receipt.attempt] : repeat, sent, next: (yield* runner.act(chain, click(id, receiptIn(repeat))))._tag };
        }),
      );
      expect(observed).toEqual({ ended: name === "outlasts its 60 s" ? "Won" : "cut", repeat: ["Recorded", uncertain], sent: 1, next: "Won" });
    });

  test("the first end of a capture stays, and one from another account or another scope changes nothing", async () => {
    const observed = await scratch((file) =>
      runAt(
        withStore(
          file,
          (journal) =>
            Effect.gen(function* () {
              const chain = yield* chainOf(journal);
              const foreign = yield* chainOf(journal, { ...author, account: "account-b" });
              const elsewhere = yield* chainOf(journal, { ...author, scope: scopeOf(Result.getOrThrow(profileOf("profile-2"))) });
              const id = yield* chain.open("page_click");
              const action = click(id, id);
              const receipt = receiptIn(yield* makeRunner().act(chain, action));
              const after = (from: AuthorChain, disposition: CaptureDisposition) =>
                Effect.andThen(from.captureEnded(receipt, disposition), Effect.map(chain.lookup(action), (found) => (found._tag === "Recorded" ? [found.receipt.capture.disposition, found.receipt.attempt.state] : found)));
              return [yield* after(foreign, "lost"), yield* after(elsewhere, "lost"), yield* after(chain, "pending"), yield* after(chain, "complete"), yield* after(chain, "lost")];
            }),
          { generation: "fresh" },
        ),
      ),
    );
    expect(observed).toEqual([
      ["pending", "committed"],
      ["pending", "committed"],
      ["pending", "committed"],
      ["complete", "committed"],
      ["complete", "committed"],
    ]);
  });
});

test("a summary that holds no role refuses the read and the write as an answer of the call, before a claim", async () => {
  const observed = await fresh((journal) =>
    Effect.gen(function* () {
      const origin = makeOrigin(site());
      const dispatcher = yield* makeDispatcher<typeof send | typeof read>(
        journal,
        settingsOf(limitsOf(), always),
        {
          message_send: { ...writeBinding, summary: summaryOf("message_send", "tokenThenWrite", []) },
          conversation_read: { ...readBinding({ invocation: 1, roles: { "conversation.read": 1 } }), summary: summaryOf("conversation_read", "single", []) },
        },
        session,
      ).pipe(Effect.provideService(ExecutorLease, fixedLease(origin.executor)), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)));
      const calls = [dispatcher.dispatch({ tool: "message_send", input: { text: "hello" } }), dispatcher.dispatch({ tool: "conversation_read", input: {} })];
      const answers = yield* Effect.forEach(calls, (call) => Effect.flip(call));
      return { answers, sent: origin.sent().length, claims: yield* claimsOf(journal) };
    }),
  );
  const refused: ToolResultError = { _tag: "RateLimited", reason: "requestAllowance" };
  expect(observed).toEqual({ answers: [refused, refused], sent: 0, claims: [] });
});

describe("a recipe that breaks with a defect", () => {
  const defect = new TypeError("undefined is not an object");
  const breaking = Effect.die(defect);
  const rejectedAttempt = { error: { class: "AttemptRejected" } };

  const brokenBy = (change: (executor: Executor, reached: Deferred.Deferred<void>) => Partial<Executor>, decode: WriteBinding["task"]["write"]["decode"] = writeBinding.task.write.decode, cut = false) => {
    const logged: Array<readonly [string, unknown]> = [];
    return fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const reached = yield* Deferred.make<void>();
        const call = yield* sending(journal, { ...origin.executor, ...change(origin.executor, reached) }, decode);
        const running = yield* Effect.forkChild(call({ text: "hello" }));
        if (cut) yield* Effect.andThen(Deferred.await(reached), Fiber.interrupt(running));
        const exit = yield* Fiber.await(running);
        return { answer: Exit.isSuccess(exit) ? exit.value : "interrupted", claims: yield* claimsOf(journal), mutations: origin.mutations(), logged };
      }).pipe(Effect.provide(Logger.layer([Logger.make(({ logLevel, cause }) => void logged.push([logLevel, cause.reasons.flatMap((reason) => (Cause.isDieReason(reason) ? [reason.defect] : []))]))]))),
    );
  };

  const inTheLog = ["Error", [defect]];

  test("releases its claim before the marker, and the log holds the defect once", async () => {
    expect<unknown>(await brokenBy(() => ({ read: () => breaking }))).toMatchObject({ answer: rejectedAttempt, claims: [["released", "not_sent"]], mutations: 0, logged: [inTheLog] });
  });

  test("releases its claim when its target throws, and the log holds the defect once", async () => {
    const logged: Array<readonly [string, unknown]> = [];
    const target = () => {
      throw defect;
    };
    const observed = await fresh((journal) =>
      Effect.gen(function* () {
        const origin = makeOrigin(site());
        const dispatcher = yield* makeDispatcher<typeof send>(journal, settingsOf(limitsOf(), always), { message_send: { ...writeBinding, task: { ...writeBinding.task, target } } }, session).pipe(
          Effect.provideService(ExecutorLease, fixedLease(origin.executor)),
          Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
        );
        const answer = yield* callOf(dispatcher)("message_send", { text: "hello" });
        return { answer, sent: origin.sent().length, sends: yield* ledger(journal, sends), logged };
      }).pipe(Effect.provide(Logger.layer([Logger.make(({ logLevel, cause }) => void logged.push([logLevel, cause.reasons.flatMap((reason) => (Cause.isDieReason(reason) ? [reason.defect] : []))]))]))),
    );
    expect<unknown>(observed).toEqual({
      answer: { error: { class: "AttemptRejected", code: "attempt_rejected", nextAction: { kind: "ask_before_new_attempt" } } },
      sent: 0,
      sends: { spent: { class: 0, route: 0, day: 0 }, history: [], claims: [["released", "not_sent"]] },
      logged: [["Error", [defect]]],
    });
  });

  test("leaves a write that was answered unknown, and the log holds the defect once", async () => {
    expect<unknown>(await brokenBy(() => ({}), () => breaking)).toMatchObject({ answer: unknownOutcome, claims: [["dispatched", "maybe_committed"]], mutations: 1, logged: [inTheLog] });
  });

  test("keeps its claim when it is interrupted, also with a defect beside the interruption", async () => {
    const waiting = (over: Effect.Effect<void>) => (executor: Executor, reached: Deferred.Deferred<void>) => ({
      write: (request: SessionRequest) => Effect.andThen(executor.write(request), Effect.andThen(Deferred.succeed(reached, undefined), Effect.onInterrupt(Effect.never, () => over))),
    });
    const kept = () => ({ claims: [["dispatched", null]], mutations: 1 });
    const both = Effect.failCause(Cause.combine(Cause.die(defect), Cause.interrupt(1)));
    const observed = [await brokenBy(waiting(Effect.void), undefined, true), await brokenBy(waiting(breaking), undefined, true), await brokenBy(() => ({}), () => both)];
    expect<unknown>(observed).toMatchObject([{ ...kept(), answer: "interrupted", logged: [] }, { ...kept(), answer: "interrupted", logged: [] }, { ...kept(), answer: unknownOutcome, logged: [["Error", expect.anything()]] }]);
  });
});
