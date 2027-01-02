import { splitControls } from "@ownmcp.dev/contracts/controls";
import { CatalogError, isToolResultError, type ToolResultError } from "@ownmcp.dev/contracts/errors";
import type { Attribution, Observation, RowAttribution } from "@ownmcp.dev/contracts/result";
import type { Period } from "@ownmcp.dev/contracts/settings";
import { Cause, Clock, Context, DateTime, Deferred, Duration, Effect, Exit, Layer, Option, Result, Schedule as Pace, Schema } from "effect";
import { Digest } from "effect/crypto";
import { SqlError } from "effect/sql";
import {
  AccountMarked,
  type AccountPaused,
  CallRefused,
  CeilingReached,
  type CommittedUnreadable,
  type ConnectionReplaced,
  type Cooldown,
  type DecodeFailure,
  type ExecutorFailure,
  Ended,
  ExecutorLease,
  type GatedExecutor,
  type GateRefusal,
  type HostCall,
  type HostedExecutor,
  type HostWriteFailure,
  type LeaseCheck,
  type LeaseFailure,
  type OpenPage,
  type PageVisit,
  ProofFailed,
  type Rejected,
  RecipeWithdrawn,
  ReplyLost,
  SessionExecutor,
  type WriteDecodeFailure,
  type SessionReply,
  type SessionRequest,
  type TargetMismatch,
  Throttled,
  type UpstreamChanged,
  single,
  Stalled,
  Withdrawn,
  type WrongLanguage,
  Unwanted,
} from "./executor.ts";
import { type Authorities, authorize, type Effect as Access, Expired, type Fenced, grantDenied, type GrantDenied, isWrite as grantsWrite, type Scope, scopeOf } from "./grant.ts";
import { ArrivedCall, type Call, calling } from "./call-order.ts";
import type { Outgoing } from "./change-task.ts";
import { identityOf } from "./identity.ts";
import { type ActionMark, type Apart, type AttemptHeld, type ActionReceipt, type Admission, Admitted, type Budget, type CaptureDisposition, type Claim, type Content, type CoolingDown, type HandoffRules, type HistoryResult, type Journal, type Keys, LimitReached, type LimitsGone, type Marker, type NamedAction, NotDispatchable, type Position, type RoleReservation, type Settlement, type SpentClasses, TooSoon, type Unit } from "./journal.ts";
import type { HandOver, NotSent, Presses, PressVisit, Submit } from "./page-press.ts";
import { admitTask, type Balances } from "./limits.ts";
import { type Answer, type EntityRef, fenceOf, filled, MirrorAnswers, type MirrorRule, scopeFenceOf } from "./mirror-answers.ts";
import { admittedPages } from "./page-admission.ts";
import { missingPages, type PagesRead, type PagesSeen, seenPages, type Stock, storedPages } from "./page-read.ts";
import { pageStoreOf } from "./page-store.ts";
import type { NotReadReason } from "./page-visit.ts";
import { MirrorPages, type Paged, type PageFill, type PageRule } from "./mirror-pages.ts";
import { catalogErrorOf, type JournalRefusal } from "./refusals.ts";
import { retryAfter } from "./retry-after.ts";
import { admit, layerZones, type OutsideSchedule, type Schedule, Zones } from "./schedule.ts";
import type { TimeZone } from "./time.ts";
import type { JsonObject, Receipt } from "./tool.ts";
import { zonedBudget } from "./windows.ts";

export type ToolCall = { readonly tool: string; readonly input: Schema.Json };

export type Dispatched = { readonly value: Schema.Json; readonly attemptId?: string; readonly observation?: Observation };

export type Dispatcher = { readonly dispatch: (call: ToolCall) => Effect.Effect<Dispatched, ToolResultError> };

export const ceilings = { bodyBytes: 786_432, rows: 5_000, resultBytes: 1_044_480, timeMs: 60_000 } as const;

export const retryFallback = 60_000;

const denialFallback = 3_600_000;

const longestWait = 86_400_000;

const longestPause = 30_000;

type Json = Schema.Json;

export type Bounds = { readonly requests: number; readonly calls: number; readonly operations: { readonly [operation: string]: number } };

type Common = Pick<Admission, "operation" | "origin" | "class" | "route" | "weight"> & {
  readonly output: Schema.Codec<unknown, JsonObject>;
  readonly screen?: (input: Json) => Result.Result<void, ToolResultError>;
  readonly signedOut?: boolean;
  readonly plan: readonly [RoleReservation, ...ReadonlyArray<RoleReservation>];
  readonly bounds: Bounds;
  readonly spent?: (performed: ReadonlyMap<string, number>) => SpentClasses;
};

export type SendFailure = ExecutorFailure | DecodeFailure | CallRefused;

export type ReadFailure = SendFailure | Withdrawn | Stalled;

export type PrepareFailure = TargetMismatch | WrongLanguage | Ended | SendFailure;

export type ReadOperation = Common & {
  readonly effect: "read";
  readonly mirror?: MirrorRule;
  readonly rows?: (value: Json) => ReadonlyArray<RowAttribution>;
  readonly pages?: PageRule;
  readonly read: (input: Json) => Effect.Effect<Paged, ReadFailure, SessionExecutor>;
};

export type PagesOperation = Common & {
  readonly effect: "read";
  readonly pagesRead: PagesRead & { readonly planned: (pages: ReadonlyArray<string>) => Result.Result<Pick<Common, "operation" | "class" | "route" | "weight" | "plan" | "spent">, ToolResultError> };
};

export type WriteOperation = Common & {
  readonly effect: "write";
  readonly invalidates?: ReadonlyArray<EntityRef>;
  readonly canonical?: (input: Json) => Schema.JsonObject;
  readonly repeatable?: true;
  readonly keyed?: { readonly look?: string };
  readonly apart?: Apart;
  readonly needs: (content: Schema.JsonObject) => ReadonlyArray<string>;
  readonly write: <B, E, R>(
    content: Schema.JsonObject,
    handoff: (send: Effect.Effect<Json, SendFailure, Admitted | SessionExecutor>, outgoing?: Outgoing) => Effect.Effect<B, E, R>,
  ) => Effect.Effect<B, E | PrepareFailure, R | SessionExecutor>;
};

export type Operation = ReadOperation | PagesOperation | WriteOperation;

export type WhileOpen = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E | AccountPaused | ConnectionReplaced, R>;

export type Session = { readonly account: string; readonly scope: Scope; readonly authorities: Fenced; readonly afterSend?: Fenced; readonly whileOpen?: WhileOpen; readonly wanted?: Effect.Effect<boolean>; readonly unmarked?: Effect.Effect<void, AccountMarked | RecipeWithdrawn> };

export const region =
  (hold: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>, read: Effect.Effect<Authorities, GrantDenied>): Fenced =>
  (work) =>
    hold(
      Effect.gen(function* () {
        const entry = yield* Clock.currentTimeMillis;
        const loss = Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Duration.millis(Math.max(0, entry + ceilings.timeMs + 1 - now))));
        const done = yield* Effect.raceFirst(
          Effect.asSome(Effect.flatMap(read, (current) => work(current, entry + ceilings.timeMs))),
          Effect.as(loss, Option.none()),
        );
        return Option.isSome(done) ? done.value : yield* new Expired();
      }),
    );

export const layerDispatch = Layer.mergeAll(Digest.layerWebCrypto, layerZones);

export type Limits = {
  readonly classes: { readonly [name: string]: { readonly window: Period; readonly limit: number } | undefined };
  readonly routes: { readonly [name: string]: { readonly perMinute: number } | undefined };
  readonly accountPerDay: number;
};

export type Snapshot = { readonly limits: Limits; readonly schedule: Schedule; readonly zone: TimeZone };

export class SettingsUnavailable extends Schema.TaggedError<SettingsUnavailable>()("SettingsUnavailable", { told: Schema.optionalKey(CatalogError) }) {}

export type Settings = <A, E, R>(use: (snapshot: Snapshot) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | SettingsUnavailable, R>;

export const openSchedule: Schedule = { on: false, closedDates: [], rules: [] };

export const settingsOf =
  (limits: Limits, schedule: Effect.Effect<Schedule> = Effect.succeed(openSchedule), zone: TimeZone = "Etc/UTC"): Settings =>
  (use) =>
    Effect.flatMap(schedule, (current) => use({ limits, schedule: current, zone }));

export class SessionBound extends Schema.TaggedError<SessionBound>()("SessionBound", { account: Schema.String, scope: Schema.String }) {}

const sessions = new WeakMap<Journal, Set<string>>();

const bind = (journal: Journal, session: Session) => {
  const key = JSON.stringify([session.account, session.scope]);
  return Effect.acquireRelease(
    Effect.suspend(() => {
      const bound = sessions.get(journal) ?? new Set<string>();
      if (bound.has(key)) return Effect.fail(new SessionBound({ account: session.account, scope: session.scope }));
      sessions.set(journal, bound.add(key));
      return Effect.void;
    }),
    () => Effect.sync(() => sessions.get(journal)?.delete(key)),
  );
};

class Unsent extends Schema.TaggedError<Unsent>()("Unsent", {}) {}

type Failure = JournalRefusal | AttemptHeld | LimitsGone | ExecutorFailure | UpstreamChanged | Rejected | CommittedUnreadable | TargetMismatch | WrongLanguage | NotDispatchable | OutsideSchedule | SettingsUnavailable | Withdrawn | Stalled | CallRefused;

const failureTags: ReadonlySet<string> = new Set<Failure["_tag"]>([
  "LimitReached",
  "ShareExpired",
  "CoolingDown",
  "IntentConflict",
  "RepeatInvalid",
  "RepeatOpen",
  "AttemptHeld",
  "SessionChanged",
  "SessionUnavailable",
  "AccountPaused",
  "ConnectionReplaced",
  "AccountMarked",
  "RecipeWithdrawn",
  "ReplyLost",
  "Throttled",
  "CeilingReached",
  "UpstreamChanged",
  "TargetMismatch",
  "WrongLanguage",
  "NotDispatchable",
  "LimitsGone",
  "OutsideSchedule",
  "SettingsUnavailable",
  "OriginDenied",
  "RequestTooLarge",
  "Redirected",
  "Rejected",
  "CommittedUnreadable",
  "ProofFailed",
  "Withdrawn",
  "Stalled",
  "Unwanted",
  "CallRefused",
]);

const isFailure = (error: { readonly _tag: string }): error is Failure => failureTags.has(error._tag);

const sorted = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<Result.Result<A, Failure>, never, R> =>
  Effect.flatMap(Effect.result(effect), (result): Effect.Effect<Result.Result<A, Failure>> => {
    if (Result.isSuccess(result)) return Effect.succeed(Result.succeed(result.success));
    return isFailure(result.failure) ? Effect.succeed(Result.fail(result.failure)) : Effect.die(result.failure);
  });

const storeLocked: ToolResultError = { _tag: "StoreLocked" };

const outcomeUnknown: ToolResultError = { _tag: "OutcomeUnknown" };

const networkUnavailable: ToolResultError = { _tag: "NetworkUnavailable" };

const attemptRejected: ToolResultError = { _tag: "AttemptRejected" };

const toolErrorOf = (failure: Failure, lost: ToolResultError = outcomeUnknown): ToolResultError => {
  if (failure._tag === "ReplyLost") return lost;
  if (failure._tag === "ProofFailed" && failure.failure._tag === "ReplyLost") return networkUnavailable;
  if (failure._tag === "Withdrawn") return grantDenied;
  if (failure._tag === "SettingsUnavailable") return failure.told !== undefined && isToolResultError(failure.told) ? failure.told : storeLocked;
  if (failure._tag === "Stalled") return storeLocked;
  if (failure._tag === "NotDispatchable" || failure._tag === "LimitsGone" || failure._tag === "CommittedUnreadable") return outcomeUnknown;
  if (failure._tag === "OutsideSchedule") return failure;
  if (failure._tag === "CallRefused") return attemptRejected;
  if (failure._tag === "Rejected") return { _tag: failure.error };
  if (failure._tag === "WrongLanguage") return { _tag: "LanguageUnsupported", language: failure.language };
  return failure._tag === "TargetMismatch" ? { _tag: failure.recipient === true ? "RecipientMismatch" : "UpstreamChanged" } : catalogErrorOf(failure);
};

const cooldownOf = (failure: Failure): Cooldown | undefined => {
  const found = failure._tag === "ProofFailed" ? failure.failure : failure;
  if (found._tag === "Throttled") return { until: found.until, untilOrigin: found.untilOrigin };
  return found._tag === "Rejected" ? found.cooldown : undefined;
};

const historyOf = (failure: Failure): HistoryResult => {
  if (failure._tag === "Withdrawn" || failure._tag === "Stalled" || failure._tag === "SettingsUnavailable") return "platformRefused";
  if (failure._tag === "ProofFailed") return historyOf(failure.failure);
  if (failure._tag === "Throttled" || failure._tag === "CoolingDown") return "cooldown";
  if (failure._tag === "SessionChanged" || failure._tag === "SessionUnavailable" || failure._tag === "AccountPaused" || failure._tag === "ConnectionReplaced" || failure._tag === "AccountMarked") return "sessionLost";
  return failure._tag === "ReplyLost" || failure._tag === "NotDispatchable" ? "outcomeUnknown" : "platformRefused";
};

const resultTooLarge: ToolResultError = { _tag: "ResultTooLarge" };

const utf8 = new TextEncoder();

const bytesOf = (text: string) => utf8.encode(text).length;

const isObject = (value: Json): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const listedIn = (value: Json) => {
  const items = isObject(value) ? value["items"] : value;
  return items !== undefined && Array.isArray(items) ? items.length : 0;
};

export const tooLarge = (value: Json, declaredRows = 0) => Math.max(listedIn(value), declaredRows) > ceilings.rows || bytesOf(JSON.stringify(value)) > ceilings.resultBytes;

const fitted = (value: Json, declared: ReadOperation["rows"] = () => []): Effect.Effect<Json, ToolResultError> => (tooLarge(value, declared(value).length) ? Effect.fail(resultTooLarge) : Effect.succeed(value));

export const cooldownUntil = (reply: SessionReply) =>
  Effect.map(Clock.currentTimeMillis, (receipt): Cooldown => {
    const header = reply.headers["retry-after"];
    const told = header === undefined ? Option.none() : Result.getSuccess(retryAfter(header, receipt));
    return Option.match(told, {
      onNone: () => ({ until: receipt + (reply.status === 999 ? denialFallback : retryFallback), untilOrigin: "core" }),
      onSome: (wait) => ({ until: receipt + Math.min(Duration.toMillis(wait), longestWait), untilOrigin: "provider" }),
    });
  });

export const asksToWait = ({ status }: SessionReply) => status === 429 || status === 999;

const withinBody = <A>({ operation }: Pick<HostCall, "operation">, text: string, value: A) => (bytesOf(text) > ceilings.bodyBytes ? Effect.fail(new CeilingReached({ operation, ceiling: "body" })) : Effect.succeed(value));

const screened = (request: Pick<SessionRequest, "operation">, reply: SessionReply, mutation: boolean) =>
  Effect.gen(function* () {
    if (reply.status === 429 && mutation) return reply;
    if (reply.status === 429) return yield* new Throttled({ operation: request.operation, ...(yield* cooldownUntil(reply)), zeroEffect: false });
    return yield* withinBody(request, reply.body, reply);
  });

const limited = <A, E, R, L>(work: Effect.Effect<A, E, R>, late: L) =>
  Effect.gen(function* () {
    const begun = yield* Clock.currentTimeMillis;
    const done = yield* Effect.timeoutOption(work, Duration.millis(ceilings.timeMs + 1));
    const ended = yield* Clock.currentTimeMillis;
    if (Option.isNone(done) || ended - begun > ceilings.timeMs) return yield* Effect.fail(late);
    return done.value;
  });

const timed = <A, E, R>({ operation }: { readonly operation: string }, sending: Effect.Effect<A, E, R>) => limited(sending, new ReplyLost({ operation }));

const timedBeforeSend = <A, E, R>({ operation }: { readonly operation: string }, preparing: Effect.Effect<A, E, R>) => limited(preparing, new ProofFailed({ failure: new ReplyLost({ operation }) }));

type Charge = { readonly role: string; readonly unit: Unit; readonly units: number };

type Charging = { readonly chargeOf: (operation: string) => Charge; readonly spend: (charge: Charge) => Effect.Effect<void>; readonly performed: Map<string, number> };

type Hold = { readonly account: string; readonly permitted: Effect.Effect<void, Withdrawn | Stalled>; readonly over: Effect.Effect<void, AccountMarked | RecipeWithdrawn | CoolingDown>; readonly unpaused: LeaseCheck["unpaused"]; readonly wanted: Effect.Effect<void, Unwanted>; readonly heard: (reply: SessionReply) => Effect.Effect<void>; readonly cooledDown: (failure: Failure) => Effect.Effect<void> };

type Sending = {
  phase: "waiting" | "open" | "closed" | "ended";
  notAfter: number;
  left: Unit | undefined;
  refused: boolean;
  expired: boolean;
  loaded: boolean;
  withheld: boolean;
  refusal?: ExecutorFailure | CallRefused;
  answer?: Exit.Exit<unknown, ExecutorFailure | HostWriteFailure>;
  value?: Exit.Exit<Json, SendFailure>;
};

type Unpaused = NonNullable<SessionRequest["unpaused"]>;

type Asked = Pick<Content, "call" | "repeatOf">;

type Gate = { readonly running: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, SessionExecutor>>; readonly inside: GatedExecutor; readonly sending: Sending; readonly name: HostedExecutor["name"] };

const gated = (inner: HostedExecutor, bounds: Bounds, charging: Charging, whileOpen: WhileOpen, { account, permitted, over, unpaused: state, wanted, heard, cooledDown }: Hold): Gate => {
  const sending: Sending = { phase: "waiting", notAfter: 0, left: undefined, refused: false, expired: false, loaded: false, withheld: false };
  const spent = new Map<string, number>();
  const totals = { request: 0, call: 0 };
  const ceilingOf = { request: "requests", call: "calls" } as const;
  const seen = new WeakSet<object>();
  const aside = (within: boolean) => !within && (sending.phase === "waiting" || sending.phase === "closed");
  const noted = (failure: ExecutorFailure | CallRefused, mutation: boolean) => {
    if (sending.phase !== "open") return;
    sending.refused = true;
    if (mutation && sending.left === undefined) sending.refusal ??= failure;
  };
  const entered =
    (unit: Unit, mutation: boolean) =>
    (within: boolean) =>
    (call: { readonly operation: string }) =>
      Effect.suspend(() => {
        const { operation } = call;
        const refuse = (failure: CeilingReached | CallRefused) => {
          noted(failure, mutation);
          return Effect.fail(failure);
        };
        const charge = charging.chargeOf(operation);
        const used = spent.get(operation) ?? 0;
        if (charge.unit !== unit || totals[unit] >= bounds[ceilingOf[unit]] || used >= (bounds.operations[operation] ?? 0)) return refuse(new CeilingReached({ operation, ceiling: ceilingOf[unit] }));
        const free = mutation ? sending.phase === "open" && sending.left === undefined && !sending.refused : aside(within);
        if (!free) return refuse(new CallRefused({ operation }));
        if (mutation) sending.left = unit;
        totals[unit] += 1;
        spent.set(operation, used + 1);
        const perform = (count: number) => void charging.performed.set(charge.role, (charging.performed.get(charge.role) ?? 0) + count);
        const first = !seen.has(call);
        if (first) {
          seen.add(call);
          perform(1);
        }
        let begun = false;
        const unpaused = Effect.tap(mutation ? Effect.andThen(state, wanted) : state, () => Effect.sync(() => (begun = true)));
        const uncounted = Effect.suspend(() => {
          if (first) perform(-1);
          return charging.spend({ ...charge, units: -charge.units });
        });
        const charged = <A, E, R>(sent: Effect.Effect<A, E, R>) => {
          const performing = Effect.tapError(sent, (failure) => ((failure instanceof AccountMarked || failure instanceof RecipeWithdrawn) && !begun ? uncounted : Effect.void));
          return mutation ? performing : Effect.andThen(charging.spend(charge), performing);
        };
        return Effect.succeed({ unpaused, charged });
      });
  const passing =
    <C extends { readonly operation: string }, A, E extends ExecutorFailure | HostWriteFailure, R>(unit: Unit, mutation: boolean, send: (call: C, unpaused: Unpaused) => Effect.Effect<A, E, R>) =>
    (within: boolean) =>
    (call: C) =>
      Effect.flatMap(entered(unit, mutation)(within)(call), ({ unpaused, charged }) => {
        const performing = charged(send(call, unpaused));
        return mutation ? Effect.onExit(performing, (exit) => Effect.sync(() => void (sending.phase === "open" && (sending.answer = exit)))) : performing;
      });
  const requested =
    <R>(send: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure, R>, mutation: boolean) =>
    (request: SessionRequest, unpaused: Unpaused) =>
      Effect.flatMap(timed(request, Effect.suspend(() => send({ ...request, unpaused, heard, ...(mutation ? { notAfter: sending.notAfter } : {}) }))), (reply) => screened(request, reply, mutation));
  const asked = <E extends ExecutorFailure | HostWriteFailure, R>(call: HostCall, answering: Effect.Effect<Json, E, R>) => Effect.flatMap(Effect.tapError(timed(call, answering), cooledDown), (value) => withinBody(call, JSON.stringify(value), value));
  const read = passing("request", false, requested(inner.read, false));
  const write = passing("request", true, requested(inner.write, true));
  const { visits } = inner;
  const visiting = (open: OpenPage) =>
    passing("request", false, (asked: PageVisit, unpaused) => open({ ...asked, unpaused, heard }));
  const { presses } = inner;
  const submitting =
    <N extends NotSent>(submit: Submit<N>): Submit<N> =>
    () =>
      Effect.suspend(() => {
        if (sending.phase !== "open" || sending.left !== undefined) return Effect.die(new Error("A press is submitted once, while it is handed over."));
        sending.left = "request";
        return submit(sending.notAfter).pipe(
          Effect.tap(() => Effect.sync(() => void (sending.answer = Exit.void))),
          Effect.tapError((failure) => Effect.sync(() => void (failure._tag === "NotPressed" && (sending.left = undefined)))),
        );
      });
  const pressing =
    (within: boolean, asked: Presses): Presses<CallRefused> =>
    <E>(visit: PressVisit, handOver: HandOver<E>) =>
      Effect.flatMap(entered("request", false)(within)(visit), ({ unpaused, charged }) => {
        sending.loaded = true;
        const pressed = asked<E>({ ...visit, unpaused, wanted, heard }, (submit) => handOver(submitting(submit)));
        const seen = Effect.onExit(pressed, () => Effect.sync(() => void (sending.withheld = sending.phase !== "waiting" && sending.left === undefined && !sending.expired)));
        return charged(seen);
      });
  const { host } = inner;
  const hosted = host === undefined ? undefined : {
    read: passing("call", false, (call: HostCall, unpaused) => asked(call, host.read({ ...call, account, unpaused }))),
    write: passing("call", true, (call: HostCall) => asked(call, host.write({ ...call, account, notAfter: sending.notAfter }))),
  };
  const executorOf = (within: boolean): GatedExecutor => {
    const noting =
      (mutation: boolean) =>
      <A, E extends ExecutorFailure | CallRefused, R>(stage: Effect.Effect<A, E, R>) =>
        Effect.tapError(stage, (failure) => Effect.sync(() => noted(failure, mutation)));
    const opened = <A, E extends ExecutorFailure | CallRefused, R>(work: Effect.Effect<A, E, R>) => noting(false)(whileOpen(Effect.andThen(over, work)));
    const prepare = (request: SessionRequest) =>
      Effect.suspend((): Effect.Effect<void, ExecutorFailure | CallRefused> => (aside(within) ? timedBeforeSend(request, inner.prepare({ ...request, unpaused: state, heard })) : Effect.fail(new CallRefused({ operation: request.operation }))));
    return {
      prepare: (request) => opened(prepare(request)),
      read: (request) => opened(read(within)(request)),
      write: (request) => Effect.andThen(noting(true)(over), write(within)(request)),
      ...(visits === undefined ? {} : { visits: (call, walk) => whileOpen(Effect.andThen(noting(false)(over), timed(call, visits({ ...call, unpaused: state, heard }, (open) => walk((asked) => Effect.andThen(permitted, noting(false)(visiting(open)(within)(asked)))))))) }),
      ...(presses === undefined ? {} : { presses: (visit, handOver) => whileOpen(Effect.andThen(noting(false)(over), timed(visit, pressing(within, presses)(visit, handOver)))) }),
      ...(hosted === undefined ? {} : {
        host: {
          read: (call) => opened(hosted.read(within)(call)),
          write: (call): Effect.Effect<Json, HostWriteFailure | GateRefusal, Admitted> => Effect.andThen(noting(true)(Effect.andThen(state, wanted)), hosted.write(within)(call)),
        },
      }),
    };
  };
  const outside = executorOf(false);
  const ended = Effect.sync(() => void (sending.phase = "ended"));
  return { running: (work) => Effect.ensuring(Effect.provideService(work, SessionExecutor, outside), ended), inside: executorOf(true), sending, name: inner.name };
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isFailure(exit) && (Cause.hasDies(exit.cause) || Cause.hasInterrupts(exit.cause)) ? Option.none<E>() : Exit.findErrorOption(exit));

const readsTheReply = (failure: SendFailure): failure is WriteDecodeFailure =>
  failure._tag === "Rejected" || failure._tag === "Throttled" || failure._tag === "UpstreamChanged" || failure._tag === "Redirected" || failure._tag === "CommittedUnreadable";

const brokeOnItsOwn = (cause: Cause.Cause<never>) => !Cause.hasInterrupts(cause) && !cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect instanceof SqlError.SqlError);

type Verdict = { readonly _tag: "Sent"; readonly value: Json } | { readonly _tag: "Answered"; readonly failure: Failure } | { readonly _tag: "NeverLeft" } | { readonly _tag: "Unknown" };

const verdictOf = ({ left, refused, refusal, expired, answer, value }: Sending, returned: boolean): Verdict => {
  if (left === undefined && refusal !== undefined && refusal._tag !== "CallRefused") return { _tag: "Answered", failure: refusal };
  if (left === undefined) return { _tag: expired ? "Unknown" : "NeverLeft" };
  if (answer === undefined) return { _tag: "Unknown" };
  const failed = failureOf(answer);
  if (Option.isSome(failed) && (left === "request" || failed.value._tag === "Rejected" || failed.value._tag === "Throttled")) return { _tag: "Answered", failure: failed.value };
  if (Exit.isFailure(answer) || refused || value === undefined) return { _tag: "Unknown" };
  if (Exit.isSuccess(value)) return returned ? { _tag: "Sent", value: value.value } : { _tag: "Unknown" };
  const decoding = left === "request" ? Option.filter(failureOf(value), readsTheReply) : Option.none();
  return Option.match(decoding, { onNone: (): Verdict => ({ _tag: "Unknown" }), onSome: (failure) => ({ _tag: "Answered", failure }) });
};

const chargesOf = ({ plan }: Operation) => {
  const charges = new Map<string, Charge>();
  for (const role of plan) if (!charges.has(role.operation)) charges.set(role.operation, { role: role.role, unit: role.unit ?? "request", units: role.handoffs === 0 ? 1 : Math.max(1, role.attempts / role.handoffs) });
  return (operation: string): Charge => charges.get(operation) ?? { role: "operation", unit: "request", units: 1 };
};

const unitOf = (plan: Operation["plan"], operation: string): Unit => plan.find((role) => role.operation === operation)?.unit ?? "request";

const carries = ({ bounds, plan }: Operation, operations: ReadonlyArray<string>) =>
  bounds.requests >= operations.filter((operation) => unitOf(plan, operation) === "request").length &&
  bounds.calls >= operations.filter((operation) => unitOf(plan, operation) === "call").length &&
  operations.every((operation) => (bounds.operations[operation] ?? 0) >= operations.filter((named) => named === operation).length);

const unroutable = Effect.fail<ToolResultError>({ _tag: "RateLimited", reason: "requestAllowance" });

const isWrite = (binding: Operation): binding is WriteOperation => binding.effect === "write";

const withSpent = <S extends Settlement & { readonly outcome: "committed" | "rejected" }>(settlement: S, classes: SpentClasses | undefined): S => (classes === undefined ? settlement : { ...settlement, classes });

const outputOf = (binding: Operation) => Schema.decodeUnknownResult(Schema.toCodecJson(binding.output), { onExcessProperty: "error" });

const unattributed: Attribution = { author: null };

const observedRows = (binding: ReadOperation, value: Json) => (binding.rows === undefined ? {} : { rows: binding.rows(value) });

const freshOnWrite: ToolResultError = { _tag: "InputInvalid", details: [{ origin: "core", text: "fresh reads past the mirror, so a write takes no fresh." }], paths: ["/fresh"] };

const receiptOf = (claim: Claim): Effect.Effect<Dispatched, ToolResultError> => {
  if (claim.outcome === "committed") return Effect.succeed({ value: { duplicateOf: claim.id, outcome: claim.outcome } satisfies Receipt });
  return Effect.fail(claim.outcome === "rejected" || claim.outcome === "not_sent" ? attemptRejected : outcomeUnknown);
};

const stoppedBeforeTheSite = ({ _tag }: Failure) => _tag === "AccountPaused" || _tag === "ConnectionReplaced" || _tag === "AccountMarked" || _tag === "RecipeWithdrawn" || _tag === "CoolingDown" || _tag === "Unwanted" || _tag === "ProofFailed" || _tag === "OriginDenied" || _tag === "RequestTooLarge" || _tag === "SessionUnavailable";

const provedUnchanged = (claim: Claim | undefined) => claim !== undefined && (claim.state === "claimed" || claim.outcome === "not_sent" || claim.outcome === "rejected");

const rightsOf = (session: Session) => {
  const holds = (current: Authorities, tool: string, effect: Access) => {
    if (scopeOf(current.principal) !== session.scope) return false;
    const verdict = authorize(current, { tool, account: session.account });
    return Result.isSuccess(verdict) && (effect === "read" || grantsWrite(verdict.success));
  };

  const checked = (current: Authorities, tool: string, effect: Access): Effect.Effect<void, Withdrawn> => (holds(current, tool, effect) ? Effect.void : Effect.fail(new Withdrawn()));

  const verified = (tool: string, effect: Access, rights = session.authorities): Effect.Effect<void, ToolResultError> =>
    Effect.mapError(rights((current) => checked(current, tool, effect)), (error) => (error._tag === "Expired" ? storeLocked : grantDenied));

  const fenced = <A, E, R>(tool: string, effect: Access, work: (notAfter: number) => Effect.Effect<A, E, R>) =>
    session.authorities((current, notAfter) => Effect.andThen(checked(current, tool, effect), work(notAfter))).pipe(Effect.catchTag("GrantDenied", () => Effect.fail(new Withdrawn())));

  return { verified, fenced };
};

const declaredIn =
  ({ classes, routes }: Limits) =>
  (keys: Keys) =>
    Object.hasOwn(classes, keys.class) && Object.hasOwn(routes, keys.route);

export const makeSession = (journal: Journal, settings: Settings, session: Session) =>
  Effect.gen(function* () {
    const zones = yield* Zones;
    const keyOf = (keys: Keys) => JSON.stringify([keys.class, keys.route]);
    yield* bind(journal, session);
    const context = Context.pick(Digest.Digest)(yield* Effect.context<Digest.Digest>());
    const lease = yield* ExecutorLease;
    const whileOpen: WhileOpen = session.whileOpen ?? ((work) => work);
    const unpaused = Effect.mapError(whileOpen(Effect.void), catalogErrorOf);
    const unmarked = session.unmarked ?? Effect.void;
    const wanted = Effect.flatMap(session.wanted ?? Effect.succeed(true), (isWanted) => (isWanted ? Effect.void : Effect.fail(new Unwanted())));
    const answers = yield* Effect.serviceOption(MirrorAnswers);
    const pages = yield* Effect.serviceOption(MirrorPages);
    const held = new Map<string, Deferred.Deferred<Option.Option<ToolResultError>>>();

    const budgetsOf = ({ limits, zone }: Snapshot) => {
      const made = new Map<string, Budget>();
      return (keys: Keys) => {
        const known = made.get(keyOf(keys));
        if (known !== undefined) return known;
        const classLimit = limits.classes[keys.class];
        const route = limits.routes[keys.route];
        if (classLimit === undefined || route === undefined) throw new Error(`The limits declare no class ${keys.class} or route ${keys.route}.`);
        const budget = zonedBudget(zones, zone, { classLimit: classLimit.limit, classPeriod: classLimit.window, routeLimit: route.perMinute, dayLimit: limits.accountPerDay });
        made.set(keyOf(keys), budget);
        return budget;
      };
    };

    const opened = (binding: Operation, snapshot: Snapshot, budgetOf: (keys: Keys) => Budget, fresh = false) => (now: number) =>
      Effect.gen(function* () {
        const [primary] = binding.plan;
        const budget = budgetOf(primary);
        const current = snapshot.schedule;
        const at = DateTime.makeUnsafe(now);
        const known = new Map<string, Balances>();
        for (const role of binding.plan) if (!known.has(keyOf(role))) known.set(keyOf(role), yield* journal.balances(session.account, budgetOf(role), role, now));
        const balancesOf = (keys: Keys) => known.get(keyOf(keys));
        const roles = binding.plan.map((role) => ({ class: role.class, route: role.route, weight: role.weight * role.multiplicity, requests: role.attempts }));
        const [first, ...others] = roles;
        if (first === undefined) return;
        const decision = admitTask(
          { account: session.account, roles: [first, ...others], answer: "origin", fresh },
          {
            at,
            budget,
            schedule: (classes) => admit(zones, current, classes, at),
            balances: (keys) => {
              const balance = balancesOf(keys);
              if (balance === undefined) throw new Error(`The dispatcher read no balance for the class ${keys.class} and the route ${keys.route}.`);
              return balance;
            },
          },
        );
        if (Result.isSuccess(decision) || decision.failure._tag === "Short") return;
        if (decision.failure._tag === "TimeOutOfRange") return yield* Effect.die(decision.failure);
        return yield* Effect.fail(decision.failure);
      });

    const admissionOf = (tool: string, binding: Operation, effect: Admission["effect"]): Admission => ({
      account: session.account,
      scope: session.scope,
      tool,
      effect,
      operation: binding.operation,
      origin: binding.origin,
      class: binding.class,
      route: binding.route,
      weight: binding.weight,
      requests: binding.plan.reduce((total, role) => total + role.attempts, 0),
      roles: binding.plan,
    });

    const { verified, fenced } = rightsOf(session);

    const withheld = (claim: string | undefined, refused: Effect.Effect<never, ToolResultError>) =>
      claim === undefined ? refused : Effect.flatMap(Effect.orElseSucceed(journal.find(claim), () => undefined), (found) => (provedUnchanged(found) ? refused : Effect.fail(outcomeUnknown)));

    const accepted = <A, E extends { readonly _tag: string }, R>(tool: string, effect: Access, claiming: Effect.Effect<A, E, R>) =>
      sorted(fenced(tool, effect, () => claiming).pipe(Effect.catchTag("Expired", () => Effect.fail(new Stalled()))));

    const coolDown = (binding: Operation, cooldown: Cooldown) => Effect.orDie(journal.coolDown(session.account, binding.origin, cooldown));

    const holdOf = (tool: string, binding: Operation): Hold => {
      const over = Effect.andThen(unmarked, Effect.catchTag(journal.cooled(session.account, binding.origin), "SqlError", Effect.die));
      return {
        account: session.account,
        permitted: fenced(tool, binding.effect, () => Effect.void).pipe(Effect.catchTag("Expired", () => Effect.fail(new Stalled()))),
        over,
        unpaused: Effect.andThen(whileOpen(Effect.void), over),
        wanted,
        heard: (reply) => (asksToWait(reply) ? Effect.flatMap(cooldownUntil(reply), (cooldown) => coolDown(binding, cooldown)) : Effect.void),
        cooledDown: (failure) => cooledDown(binding, failure),
      };
    };

    const cooledDown = (binding: Operation, failure: Failure) => {
      const cooldown = cooldownOf(failure);
      return cooldown === undefined ? Effect.void : coolDown(binding, cooldown);
    };

    const settled = (claim: string, settlement: Settlement, result: HistoryResult) => Effect.orDie(journal.settle(claim, settlement, result));

    const kept = (claim: string) => Effect.orDie(journal.account(claim, "outcomeUnknown"));

    const cutOff = (claim: string, classes: SpentClasses | undefined) => Effect.ignore(Effect.catchTag(journal.settle(claim, { outcome: "maybe_committed", ...(classes === undefined ? {} : { classes }) }, "outcomeUnknown"), "NotSettleable", () => journal.release(claim, "outcomeUnknown")));

    const handedOff = <A, E, R>(claim: string, send: Effect.Effect<A, E, R>, mark: Marker) =>
      Effect.suspend(() => {
        let started = false;
        const sending = Effect.andThen(
          Effect.sync(() => {
            started = true;
          }),
          send,
        );
        return Effect.catchIf(
          journal.handoff(claim, sending, mark),
          (error): error is SqlError.SqlError => !started && error instanceof SqlError.SqlError,
          () => Effect.flatMap(Effect.orDie(journal.stateOf(claim)), (state) => Effect.fail(new NotDispatchable({ claim, state }))),
        );
      });

    const released = (claim: string, failure: LeaseFailure) =>
      Effect.andThen(Effect.ignore(journal.release(claim, historyOf(failure), "as_is")), Effect.fail(toolErrorOf(failure, networkUnavailable)));

    const leased = <A, E, R>(tool: string, binding: Operation, claim: string, use: (gate: Gate, spent: () => SpentClasses | undefined) => Effect.Effect<A, E, R>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const hold = holdOf(tool, binding);
          const acquired = yield* Effect.result(whileOpen(Effect.andThen(unmarked, Effect.catch(lease.acquire(binding.origin, { unpaused: hold.unpaused }), (failure) => Effect.andThen(unmarked, Effect.fail(failure))))).pipe(Effect.onInterrupt(() => Effect.ignore(journal.release(claim, "sessionLost", "as_is")))));
          if (Result.isFailure(acquired)) return yield* released(claim, acquired.failure);
          const performed = new Map<string, number>();
          const charging: Charging = { chargeOf: chargesOf(binding), spend: ({ role, units }) => Effect.orDie(journal.spend(claim, role, units)), performed };
          return yield* use(gated(acquired.success, binding.bounds, charging, whileOpen, hold), () => binding.spent?.(performed));
        }),
      );

    const mirrored = (rule: MirrorRule, input: Json) =>
      Option.map(answers, (store) => {
        const key = rule.key(input);
        return { rule, store, key, fence: fenceOf(rule.entity, key) };
      });

    const answered = (binding: ReadOperation, cached: Option.Option<{ readonly rule: MirrorRule; readonly store: MirrorAnswers["Service"]; readonly key: string; readonly fence: string }>) =>
      Effect.gen(function* () {
        if (Option.isNone(cached)) return Option.none<Answer>();
        const { rule, store, key, fence } = cached.value;
        const held = yield* store.get(session.account, rule.entity, key);
        if (Option.isNone(held)) return Option.none<Answer>();
        const now = yield* Clock.currentTimeMillis;
        const epoch = yield* Effect.orDie(journal.fenceOf(session.account, fence));
        const current = now < held.value.readAt + rule.maxAgeMs && held.value.epoch === epoch && held.value.digest === rule.digest;
        return current && Result.isSuccess(outputOf(binding)(held.value.body)) ? held : Option.none<Answer>();
      });

    const unfit = (binding: Operation, input: Json) => {
      const refusal = binding.screen?.(input);
      return refusal !== undefined && Result.isFailure(refusal) ? Option.some(refusal.failure) : Option.none<ToolResultError>();
    };

    const signedOut: ToolResultError = { _tag: "SignedOut" };

    const signedIn = (binding: Operation) => Effect.andThen(Effect.mapError(unmarked, catalogErrorOf), binding.signedOut === true ? Effect.fail(signedOut) : Effect.void);

    const usable = (binding: Operation) => Effect.andThen(unpaused, signedIn(binding));

    const admittedTo = (tool: string, binding: Operation, fresh: boolean) =>
      accepted(
        tool,
        "read",
        settings((snapshot) => {
          const budgetOf = budgetsOf(snapshot);
          return journal.admit(budgetOf, admissionOf(tool, binding, "read"), opened(binding, snapshot, budgetOf, fresh));
        }),
      );

    const ranUnder = <A, B>(tool: string, claim: string, binding: Operation, work: Effect.Effect<A, ReadFailure, SessionExecutor>, succeeded: (found: A, end: number) => Effect.Effect<B, ToolResultError>) => {
      let sent: () => SpentClasses | undefined = () => undefined;
      return leased(tool, binding, claim, (gate, spent) =>
        Effect.gen(function* () {
          sent = spent;
          const ran = yield* sorted(gate.running(handedOff(claim, work, { executor: gate.name })));
          const end = yield* Clock.currentTimeMillis;
          if (Result.isSuccess(ran)) {
            yield* settled(claim, withSpent({ outcome: "committed" }, spent()), "succeeded");
            return yield* succeeded(ran.success, end);
          }
          if (ran.failure._tag === "NotDispatchable") {
            if (ran.failure.state === "claimed") yield* Effect.orDie(journal.release(claim, historyOf(ran.failure)));
            return yield* Effect.fail(toolErrorOf(ran.failure));
          }
          yield* cooledDown(binding, ran.failure);
          yield* settled(claim, withSpent({ outcome: "rejected" }, spent()), historyOf(ran.failure));
          return yield* Effect.fail(toolErrorOf(ran.failure, networkUnavailable));
        }),
      ).pipe(Effect.onError(() => cutOff(claim, sent())));
    };

    const read = (tool: string, binding: ReadOperation, call: Json) =>
      Effect.gen(function* () {
        const split = splitControls(call);
        if (Result.isFailure(split)) return yield* Effect.fail(split.failure);
        const fresh = split.success.controls.fresh === true;
        const input: Json = split.success.content;
        const refusal = unfit(binding, input);
        if (Option.isSome(refusal)) return yield* Effect.fail(refusal.value);
        const cached = binding.mirror === undefined ? Option.none() : mirrored(binding.mirror, input);
        const answer = fresh ? Option.none<Answer>() : yield* answered(binding, cached);
        if (Option.isSome(cached) && Option.isSome(answer)) {
          const { body, readAt } = answer.value;
          const value = yield* fitted(body, binding.rows);
          return { value, observation: { source: "mirror", readAt, attribution: cached.value.rule.attribution(body), ...observedRows(binding, value) } } satisfies Dispatched;
        }
        yield* signedIn(binding);
        const epoch = Option.isSome(cached) ? yield* Effect.orDie(journal.fenceOf(session.account, cached.value.fence)) : 0;
        const paging = Option.flatMap(pages, (store) => Option.map(Option.fromUndefinedOr(binding.pages), (rule) => ({ store, rule })));
        const pageEpoch = Option.isSome(paging) ? yield* Effect.orDie(journal.fenceOf(session.account, scopeFenceOf(paging.value.rule.entity))) : 0;
        const readAt = yield* Clock.currentTimeMillis;
        const admitted = yield* admittedTo(tool, binding, fresh);
        if (Result.isFailure(admitted)) return yield* Effect.fail(toolErrorOf(admitted.failure));
        return yield* ranUnder(tool, admitted.success.claim.id, binding, binding.read(input), ({ value: found, page }, end) =>
          Effect.gen(function* () {
            const value = yield* fitted(found, binding.rows);
            const fits = Result.isSuccess(outputOf(binding)(value));
            const attribution = Option.match(cached, { onNone: () => unattributed, onSome: ({ rule }) => rule.attribution(value) });
            if (Option.isSome(cached) && fits && cached.value.rule.owns(value, cached.value.key)) {
              const { rule, store, key, fence } = cached.value;
              const observed = { digest: rule.digest, body: value, readAt, end, epoch, maxAgeMs: rule.maxAgeMs, scope: rule.scope, text: rule.text(value), attribution };
              const fill = Effect.flatMap(Effect.orDie(journal.storable(session.account, fence, epoch)), (storable) => (storable ? store.update(session.account, rule.entity, key, filled(observed)) : Effect.void));
              yield* Effect.ignore(fenced(tool, "read", () => fill));
            }
            if (Option.isSome(paging) && page !== undefined && fits) {
              const { store, rule } = paging.value;
              const fill: PageFill = { page, entity: rule.entity, digest: rule.digest, class: rule.class, scope: rule.scope(page.filter), rows: rule.rows(value), readAt, fenceEpoch: pageEpoch };
              yield* Effect.ignore(fenced(tool, "read", () => store.paged(session.account, fill)));
            }
            return { value, observation: { source: "live", readAt, attribution, ...observedRows(binding, value) } } satisfies Dispatched;
          }),
        );
      });

    const readPages = (tool: string, binding: PagesOperation, call: Json) =>
      Effect.gen(function* () {
        const split = splitControls(call);
        if (Result.isFailure(split)) return yield* Effect.fail(split.failure);
        const fresh = split.success.controls.fresh === true;
        const input: Json = split.success.content;
        const refusal = unfit(binding, input);
        if (Option.isSome(refusal)) return yield* Effect.fail(refusal.value);
        const begun = yield* Clock.currentTimeMillis;
        const { pagesRead } = binding;
        const { pages: asked, subject } = pagesRead.asked(input);
        const reserved = (pages: ReadonlyArray<string>) =>
          Effect.flatMap(Effect.mapError(Effect.fromResult(pagesRead.planned(pages)), (error) => ({ _tag: "Unplanned" as const, error })), (planned) => {
            const reduced = { ...binding, ...planned };
            return Effect.map(Effect.flatMap(admittedTo(tool, reduced, fresh), Effect.fromResult), ({ claim }) => ({ claim: claim.id, reduced }));
          });
        const unreserved = (failure: Failure | { readonly _tag: "Unplanned"; readonly error: ToolResultError }) => (failure._tag === "Unplanned" ? failure.error : toolErrorOf(failure));
        const { head } = pagesRead;
        const about =
          head === undefined
            ? subject
            : yield* Effect.gen(function* () {
                yield* signedIn(binding);
                const { claim, reduced } = yield* Effect.mapError(reserved([]), unreserved);
                return yield* ranUnder(tool, claim, reduced, single(head, input), Effect.succeed);
              });
        const store = Option.getOrUndefined(Option.map(answers, (held) => pageStoreOf(held, journal, session.account)));
        const rules = store === undefined ? [] : pagesRead.rules(input, about).filter(({ page }) => asked.includes(page));
        const stock: Stock = {
          stored: store === undefined || fresh ? new Map() : yield* store.stored(rules, begun),
          rules: new Map(store === undefined ? [] : yield* Effect.forEach(rules, (rule) => Effect.map(store.markOf(rule), (mark) => [rule.page, { rule, mark }] as const))),
        };
        const { loaded: wanted, left } = missingPages(asked, stock.stored);
        const answerOf = (source: Observation["source"], loaded: PagesSeen["loaded"], seen: PagesSeen["seen"], dropped: ReadonlyMap<string, NotReadReason>) =>
          Effect.gen(function* () {
            const unread = [...left.map((page) => [page, "call_limit"] as const), ...dropped].map(([page, notRead]) => [page, { notRead }] as const);
            const value = yield* fitted(yield* Effect.fromResult(pagesRead.answer(input, about, new Map([...unread, ...seen]))));
            const readAt = Math.min(yield* Clock.currentTimeMillis, ...[...stock.stored.values(), ...loaded.values()].map((page) => page.readAt));
            return { value, observation: { source, readAt, attribution: unattributed } } satisfies Dispatched;
          });
        const shelved = (dropped: ReadonlyMap<string, NotReadReason>) => answerOf(head === undefined ? "mirror" : "live", new Map(), storedPages(stock.stored, begun), dropped);
        if (wanted.length === 0) return yield* shelved(new Map());
        yield* signedIn(binding);
        const { admitted, pages, notRead, refusal: limit } = yield* Effect.mapError(admittedPages(wanted, reserved), unreserved);
        if (admitted === undefined) return yield* head !== undefined || stock.stored.size > 0 ? shelved(notRead) : Effect.fail(limit === undefined ? outcomeUnknown : toolErrorOf(limit));
        return yield* ranUnder(tool, admitted.claim, admitted.reduced, seenPages(pagesRead, input, begun, pages, about, stock.stored), ({ loaded, seen }) =>
          Effect.gen(function* () {
            for (const [page, { rule, mark }] of stock.rules) {
              const found = loaded.get(page);
              if (store !== undefined && found !== undefined) yield* Effect.ignore(fenced(tool, "read", () => store.keep(rule, found, mark)));
            }
            return yield* answerOf("live", loaded, seen, notRead);
          }),
        );
      });

    const dispatched = (tool: string, binding: WriteOperation, claim: string, content: Schema.JsonObject, asked: Asked, gate: Gate, spent: () => SpentClasses | undefined) =>
      Effect.gen(function* () {
        const marker = { set: false };
        const { inside, running, sending, name } = gate;
        const expired = Effect.suspend(() => {
          sending.expired = true;
          return Effect.flatMap(Effect.orDie(journal.stateOf(claim)), (state): Effect.Effect<never, ReplyLost | Stalled> => {
            if (state !== "dispatched") return Effect.fail(new Stalled());
            marker.set = true;
            return Effect.fail(new ReplyLost({ operation: binding.operation }));
          });
        });
        const refusedCall = new CallRefused({ operation: binding.operation });
        const sentOnce = (send: Effect.Effect<Json, SendFailure, Admitted | SessionExecutor>, notAfter: number) =>
          Effect.suspend(() => {
            marker.set = true;
            if (sending.phase !== "waiting") return Effect.fail(refusedCall);
            sending.phase = "open";
            sending.notAfter = notAfter;
            return Effect.onExit(Effect.provideService(send, SessionExecutor, inside), (exit) =>
              Effect.sync(() => {
                if (sending.phase !== "open") return;
                sending.value = exit;
                sending.phase = "closed";
              }),
            );
          });
        let handed = false;
        let ended = Option.none<Json>();
        const contentOf = (outgoing?: Outgoing) => outgoing?.content ?? { operation: binding.operation, input: binding.canonical?.(content) ?? content };
        const handoff = (send: Effect.Effect<Json, SendFailure, Admitted | SessionExecutor>, outgoing?: Outgoing) =>
          Effect.gen(function* () {
            if (handed) return yield* refusedCall;
            handed = true;
            const rules: HandoffRules = {
              ...(binding.keyed === undefined && binding.repeatable === true ? {} : { content: { key: yield* Effect.provideContext(identityOf({ content: contentOf(outgoing) }), context), unique: outgoing?.unique ?? {}, ...asked, ...(binding.keyed === undefined ? { mayFollow: true as const } : {}) } }),
              ...(binding.apart === undefined ? {} : { apart: binding.apart }),
            };
            const once = fenced(tool, "write", (notAfter) => whileOpen(Effect.andThen(Effect.andThen(holdOf(tool, binding).over, wanted), handedOff(claim, sentOnce(send, notAfter), { tool, executor: name, rules })))).pipe(Effect.catchTag("Expired", () => expired));
            return yield* Effect.mapError(once, (failure) => (failure instanceof TooSoon ? tooEarly(failure.until) : failure));
          });
        const tooEarly = (until: number) => new LimitReached({ key: "class", resetAt: until, share: false });
        const { apart } = binding;
        const clear = (apart: Apart, paused = 0): Effect.Effect<void, LimitReached> =>
          Effect.gen(function* () {
            const until = yield* Effect.orDie(journal.clearAt(claim, session.account, apart));
            if (until === undefined) return;
            const pause = Math.max(1, until - (yield* Clock.currentTimeMillis));
            if (paused + pause > longestPause) return yield* Effect.fail(tooEarly(until));
            yield* Effect.sleep(Duration.millis(pause));
            return yield* clear(apart, paused + pause);
          });
        const write = Effect.suspend(() => binding.write(content, handoff));
        const inTime = apart === undefined ? write : journal.inLine(session.account, apart, Effect.andThen(Effect.andThen(clear(apart), wanted), write));
        const writing = Effect.catchIf(inTime, (failure): failure is Ended => failure instanceof Ended, ({ value }) => Effect.sync(() => void (ended = Option.some(value))));
        const judged = Effect.catchCauseIf(sorted(running(writing)), brokeOnItsOwn, (cause) => Effect.as(Effect.logError(cause), Result.fail(refusedCall)));
        const ran = yield* Effect.onError(judged, () => kept(claim));
        if (Result.isFailure(ran)) yield* cooledDown(binding, ran.failure);
        const loaded: SpentClasses = sending.loaded ? { ...spent(), [binding.class]: 0 } : {};
        if (!marker.set && Option.isSome(ended)) {
          yield* Effect.orDie(journal.release(claim, "succeeded", "as_is", loaded));
          return { value: yield* fitted(ended.value) };
        }
        if (!marker.set) {
          const failure = Result.isFailure(ran) ? ran.failure : refusedCall;
          const own = (yield* Effect.orDie(journal.stateOf(claim))) === "claimed";
          yield* Effect.orDie(own ? journal.release(claim, historyOf(failure), "as_is", loaded) : journal.account(claim, historyOf(failure)));
          return yield* own ? Effect.fail(toolErrorOf(failure, networkUnavailable)) : followed(claim);
        }
        if (sending.withheld) {
          const failure = Result.isFailure(ran) ? ran.failure : refusedCall;
          yield* settled(claim, { outcome: "rejected", retry: "as_is", classes: loaded }, Option.isSome(ended) ? "succeeded" : historyOf(failure));
          return yield* Option.isSome(ended) ? Effect.map(fitted(ended.value), (value) => ({ value })) : Effect.fail(toolErrorOf(failure, networkUnavailable));
        }
        const verdict = verdictOf(sending, Result.isSuccess(ran));
        if (verdict._tag === "Sent") {
          const { value } = verdict;
          if (Result.isFailure(outputOf(binding)(value))) {
            yield* settled(claim, withSpent({ outcome: "committed" }, spent()), "succeeded");
            return yield* Effect.fail(outcomeUnknown);
          }
          yield* settled(claim, withSpent({ outcome: "committed", value }, spent()), "succeeded");
          return { value: yield* Effect.mapError(fitted(value), () => outcomeUnknown), attemptId: claim };
        }
        if (verdict._tag === "NeverLeft") {
          yield* settled(claim, withSpent({ outcome: "rejected", retry: "as_is" }, spent()), "platformRefused");
          yield* Effect.logWarning(`The operation ${binding.operation} of the tool ${tool} ended without its one write, so nothing was sent.`);
          return yield* Effect.fail(attemptRejected);
        }
        if (verdict._tag === "Unknown") {
          yield* settled(claim, { outcome: "maybe_committed" }, "outcomeUnknown");
          return yield* Effect.fail(outcomeUnknown);
        }
        const { failure } = verdict;
        if (failure._tag === "CommittedUnreadable") {
          yield* settled(claim, withSpent({ outcome: "committed" }, spent()), "succeeded");
          yield* Effect.logWarning(`The integration cannot read the reply to ${failure.operation} of the tool ${tool}, so it needs a repair.`);
          return yield* Effect.fail(toolErrorOf(failure));
        }
        if (stoppedBeforeTheSite(failure)) {
          yield* cooledDown(binding, failure);
          yield* settled(claim, withSpent({ outcome: "rejected", retry: "as_is" }, spent()), historyOf(failure));
          return yield* Effect.fail(toolErrorOf(failure));
        }
        if (failure._tag === "Throttled" && failure.zeroEffect) {
          yield* settled(claim, withSpent({ outcome: "rejected", cooldown: failure }, spent()), "cooldown");
          return yield* Effect.fail<ToolResultError>({ _tag: "Cooldown", until: DateTime.makeUnsafe(failure.until), untilOrigin: failure.untilOrigin, attempted: true });
        }
        if (failure._tag === "Throttled") {
          yield* settled(claim, { outcome: "maybe_committed", cooldown: failure }, "cooldown");
          return yield* Effect.fail(outcomeUnknown);
        }
        if (failure._tag === "Rejected" || failure._tag === "SessionChanged" || (failure._tag === "CeilingReached" && failure.ceiling !== "body")) {
          const cooldown = cooldownOf(failure);
          yield* settled(claim, withSpent({ outcome: "rejected", ...(cooldown === undefined ? {} : { cooldown }) }, spent()), historyOf(failure));
          return yield* Effect.fail(toolErrorOf(failure));
        }
        yield* settled(claim, { outcome: "maybe_committed" }, "outcomeUnknown");
        return yield* Effect.fail(outcomeUnknown);
      });

    const resumed = (tool: string, binding: WriteOperation, claim: Claim, resuming: boolean, content: Schema.JsonObject, asked: Asked) =>
      Effect.gen(function* () {
        const unusable = yield* Effect.result(usable(binding));
        if (Result.isFailure(unusable)) return yield* Effect.andThen(Effect.ignore(journal.release(claim.id, "sessionLost", "as_is")), Effect.fail(unusable.failure));
        if (resuming) {
          const replenished = yield* accepted(
            tool,
            "write",
            settings((snapshot) => {
              const budgetOf = budgetsOf(snapshot);
              return journal.resume(claim.id, budgetOf, binding.bounds.requests + binding.bounds.calls, opened(binding, snapshot, budgetOf), declaredIn(snapshot.limits));
            }),
          );
          if (Result.isFailure(replenished) && replenished.failure._tag === "LimitsGone") return yield* Effect.andThen(Effect.orDie(journal.release(claim.id, historyOf(replenished.failure))), Effect.fail(new Unsent()));
          if (Result.isFailure(replenished)) return yield* Effect.andThen(usable(binding), Effect.fail(toolErrorOf(replenished.failure)));
        }
        return yield* leased(tool, binding, claim.id, (gate, spent) => dispatched(tool, binding, claim.id, content, asked, gate, spent));
      });

    const recorded = (claim: Claim | undefined) =>
      Effect.gen(function* () {
        if (claim === undefined) return yield* Effect.fail(outcomeUnknown);
        const attempt = yield* Effect.orDie(journal.attemptOf(claim.id));
        if (Option.isSome(attempt) && attempt.value.state === "incomplete") return yield* Effect.fail(outcomeUnknown);
        return yield* receiptOf(claim);
      });

    const followed = (claim: string, answered: Option.Option<ToolResultError> = Option.none()) =>
      Effect.gen(function* () {
        const found = yield* Effect.orDie(journal.find(claim));
        const attempt = Option.getOrUndefined(yield* Effect.orDie(journal.attemptOf(claim)));
        if (attempt?.state === "rejected" && attempt.retry === "never") return yield* Effect.fail(Option.getOrElse(answered, () => attemptRejected));
        return yield* provedUnchanged(found) ? Effect.fail(new Unsent()) : recorded(found);
      });

    const attempted = (tool: string, binding: WriteOperation, input: Json, call: Call, admittedAs: (claim: string) => void) =>
      Effect.gen(function* () {
        const split = splitControls(input);
        if (Result.isFailure(split)) return yield* Effect.fail(split.failure);
        const done = yield* Deferred.make<Option.Option<ToolResultError>>();
        const { content, controls } = split.success;
        if (controls.fresh !== undefined) return yield* Effect.fail(freshOnWrite);
        const refusal = unfit(binding, content);
        if (Option.isSome(refusal)) return yield* Effect.fail(refusal.value);
        if (binding.signedOut !== true && !carries(binding, binding.needs(content))) return yield* unroutable;
        const admission: Admission = {
          ...admissionOf(tool, binding, "write"),
          identity: yield* identityOf(binding.canonical?.(content) ?? content),
          ...(binding.invalidates === undefined ? {} : { invalidates: [...new Set(binding.invalidates.map(({ entity, key }) => fenceOf(entity, key(content))))] }),
          ...(controls.intentId === undefined ? {} : { intent: controls.intentId }),
          ...(controls.repeatOf === undefined ? {} : { repeatOf: controls.repeatOf }),
          ...(binding.keyed !== undefined ? { equal: "atHandoff" } : binding.repeatable === true ? { equal: "repeatable" } : {}),
        };
        const admitted = yield* accepted(
          tool,
          "write",
          settings((snapshot) => {
            const budgetOf = budgetsOf(snapshot);
            return journal.admit(budgetOf, admission, opened(binding, snapshot, budgetOf));
          }),
        );
        if (Result.isFailure(admitted)) return yield* Effect.andThen(usable(binding), Effect.fail(toolErrorOf(admitted.failure)));
        const { _tag, claim } = admitted.success;
        admittedAs(claim.id);
        const running = held.get(claim.id);
        if (running !== undefined) {
          return yield* followed(claim.id, yield* Deferred.await(running));
        }
        if (_tag === "Duplicate") return yield* Effect.flatMap(Effect.orDie(journal.find(claim.id)), recorded);
        held.set(claim.id, done);
        return yield* Effect.onExit(resumed(tool, binding, claim, _tag === "Resumed", content, { call, repeatOf: controls.repeatOf }), (exit) =>
          Effect.andThen(
            Effect.sync(() => held.delete(claim.id)),
            Deferred.succeed(done, Option.filter(Exit.findErrorOption(exit), (error) => error._tag !== "Unsent")),
          ),
        );
      });

    const withLook = ({ keyed }: WriteOperation, error: ToolResultError): Effect.Effect<never, ToolResultError> => {
      if (error._tag !== "AttemptOpen" || keyed === undefined) return Effect.fail(error);
      const { look } = keyed;
      const allowed = look === undefined ? Effect.succeed(false) : Effect.match(verified(look, "read"), { onFailure: () => false, onSuccess: () => true });
      return Effect.flatMap(allowed, (may) => Effect.fail({ ...error, look: may && look !== undefined ? { tool: look } : {} }));
    };

    const write = (tool: string, binding: WriteOperation, input: Json, call: Call, admittedAs: (claim: string) => void): Effect.Effect<Dispatched, ToolResultError, Digest.Digest> =>
      Effect.catch(attempted(tool, binding, input, call, admittedAs), (failure) => (failure._tag === "Unsent" ? write(tool, binding, input, call, admittedAs) : withLook(binding, failure)));

    const named = (error: ToolResultError): ToolResultError => (error._tag === "SignedOut" || error._tag === "AccountCheckpoint" ? { ...error, account: session.account } : error);

    const answeredBy = (tool: string, binding: Operation, input: Json) => {
      const effect = isWrite(binding) ? "write" : "read";
      const running = (answering: (admittedAs: (claim: string) => void) => Effect.Effect<Dispatched, ToolResultError, Digest.Digest>) => Effect.suspend(() => {
        let claim: string | undefined;
        const answer = Effect.catchDefect(answering((id) => void (claim = id)), (defect) => Effect.tapError(withheld(claim, Effect.die(defect)), () => Effect.logError(Cause.die(defect))));
        return Effect.flatMap(Effect.result(answer), (result) =>
          Effect.andThen(
            Effect.catch(verified(tool, effect, isWrite(binding) && Result.isSuccess(result) ? session.afterSend : session.authorities), (refusal) => withheld(claim, Effect.fail(refusal))),
            Effect.fromResult(result),
          ),
        );
      });
      const answered = (call: Call) =>
        isWrite(binding)
          ? Effect.andThen(verified(tool, effect), running((admittedAs) => write(tool, binding, input, call, admittedAs)))
          : Effect.andThen(Effect.andThen(verified(tool, effect), unpaused), running(() => ("pagesRead" in binding ? readPages(tool, binding, input) : read(tool, binding, input))));
      return Effect.mapError(calling((call) => answered(call).pipe(Effect.provideContext(context), Effect.updateContext((current: Context.Context<never>) => Context.omit(ArrivedCall)(current)))), named);
    };

    const dispatcherOf = (operationFor: (tool: string, input: Schema.Json) => Effect.Effect<Operation, ToolResultError>): Dispatcher => ({
      dispatch: ({ tool, input }) => Effect.flatMap(operationFor(tool, input), (binding) => answeredBy(tool, binding, input)),
    });
    return dispatcherOf;
  });

export type { ActionReceipt, CaptureDisposition, Position, Settlement };

export type AuthorAction = Pick<NamedAction, "session" | "after" | "tool" | "repeatOf"> & { readonly command: Schema.JsonObject };

export type AuthorStep<R = never> = ActionMark & { readonly send: (notAfter: number) => Effect.Effect<Settlement, never, R | Admitted> };

export type Acted = Exclude<Position, { readonly _tag: "Free" }> | { readonly _tag: "Won"; readonly receipt: ActionReceipt };

const whileLocked = <A, E extends { readonly _tag: string }, R>(work: Effect.Effect<A, E, R>) =>
  Effect.retry(work, { while: (error) => error instanceof SqlError.SqlError && error.reason._tag === "LockTimeoutError", times: 200, schedule: Pace.spaced(Duration.millis(10)) });

const neverSent: Settlement = { outcome: "rejected", retry: "as_is" };

export const makeAuthorChain = (journal: Journal, session: Session) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const { verified, fenced } = rightsOf(session);
    const whileOpen: WhileOpen = session.whileOpen ?? ((work) => work);
    const unmarked = session.unmarked ?? Effect.void;
    const { account, scope } = session;

    const permitted = <A, E, R>(tool: string, work: (notAfter: number) => Effect.Effect<A, E, R>) =>
      fenced(tool, "write", work).pipe(
        Effect.catchTag("Withdrawn", () => Effect.fail(grantDenied)),
        Effect.catchTag("Expired", () => Effect.fail(storeLocked)),
      );

    const named = ({ command, ...action }: AuthorAction) =>
      Effect.map(identityOf({ session: action.session, tool: action.tool, command }).pipe(Effect.provideService(Digest.Digest, digest)), (fingerprint): NamedAction => ({ ...action, account, scope, fingerprint }));

    const recorded = (id: string, settlement: Settlement) =>
      Effect.catch(whileLocked(journal.settle(id, settlement, "outcomeUnknown")), () => Effect.andThen(Effect.logError("The journal could not store the outcome of an action, so it stays unknown."), Effect.fail(outcomeUnknown)));

    const dispatch = <R = never>(action: AuthorAction, { send, ...mark }: AuthorStep<R>) =>
      Effect.gen(function* () {
        const claim = yield* named(action);
        const id = crypto.randomUUID();
        let marking = false;

        const own = Effect.mapError(journal.receiptOf(action.session, id), () => outcomeUnknown);

        const reconciled = (cause: Cause.Cause<SqlError.SqlError>) =>
          Effect.flatMap(own, (receipt): Effect.Effect<undefined, SqlError.SqlError | typeof outcomeUnknown> => (receipt === undefined ? Effect.failCause(cause) : Effect.as(recorded(id, neverSent), undefined)));

        const handed = (notAfter: number) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              marking = true;
              const position = yield* Effect.catchCause(whileLocked(journal.markAction(id, claim, mark)), reconciled);
              if (position?._tag !== "Free") return position;
              let started = false;
              const sending = Effect.suspend(() => {
                started = true;
                return Effect.provideService(send(notAfter), Admitted, { claim: id, account });
              });
              const exit = yield* Effect.exit(restore(sending));
              yield* recorded(id, Exit.isSuccess(exit) ? exit.value : started ? { outcome: "maybe_committed" } : neverSent);
              if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) yield* Effect.logError("An action ended with a defect after its dispatch, so its outcome stays unknown.");
              return undefined;
            }),
          );

        const uncooled = Effect.catchTag(journal.cooled(account, mark.origin), "CoolingDown", (cooling) => Effect.fail(catalogErrorOf(cooling)));
        const work = (notAfter: number) => Effect.flatMap(Effect.mapError(whileOpen(Effect.andThen(unmarked, Effect.result(Effect.andThen(uncooled, handed(notAfter))))), catalogErrorOf), Effect.fromResult);
        const ran = yield* Effect.result(permitted(action.tool, work));
        if (Result.isSuccess(ran) && ran.success !== undefined) return ran.success;
        const failed = Result.isFailure(ran) ? ran.failure : outcomeUnknown;
        if (!marking) return yield* Effect.fail(failed);
        const receipt = yield* own;
        if (receipt === undefined) return yield* Effect.fail(failed);
        if (receipt.attempt.state === "pending") return yield* Effect.fail(outcomeUnknown);
        yield* Effect.mapError(verified(action.tool, "write", session.afterSend), () => outcomeUnknown);
        return { _tag: "Won", receipt } satisfies Acted;
      });

    return {
      open: (tool: string) => permitted(tool, () => journal.openSession(session)),
      end: (tool: string, id: string) => permitted(tool, () => journal.endSession(session, id)),
      lookup: (action: AuthorAction) => Effect.flatMap(named(action), (claim) => permitted(action.tool, () => journal.chainPosition(claim))),
      dispatch,
      captureEnded: (receipt: string, disposition: CaptureDisposition) => journal.captureEnded(session, receipt, disposition),
    };
  });

export type AuthorChain = Effect.Success<ReturnType<typeof makeAuthorChain>>;
