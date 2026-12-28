import { splitControls } from "@ownmcp/contracts/controls";
import { CatalogError, isToolResultError, type ToolResultError } from "@ownmcp/contracts/errors";
import type { Attribution, Observation, RowAttribution } from "@ownmcp/contracts/result";
import type { Period } from "@ownmcp/contracts/settings";
import { Cause, Clock, Context, DateTime, Deferred, Duration, Effect, Exit, Layer, Option, Result, Schedule as Pace, Schema } from "effect";
import { Digest } from "effect/crypto";
import { SqlError } from "effect/sql";
import {
  type AccountMarked,
  type AccountPaused,
  CeilingReached,
  type CommittedUnreadable,
  type ConnectionReplaced,
  type Cooldown,
  type DecodeFailure,
  type Executor,
  type ExecutorFailure,
  ExecutorLease,
  type LeaseFailure,
  listPaged,
  listThenDetail,
  lookupThenRead,
  type Rejected,
  type RecipeWithdrawn,
  ReplyLost,
  type Role,
  SessionExecutor,
  type SessionReply,
  type SessionRequest,
  single,
  type TargetMismatch,
  Throttled,
  tokenThenWrite,
  type UpstreamChanged,
  type WriteRole,
} from "./executor.ts";
import { type Authorities, authorize, type Effect as Access, Expired, type Fenced, grantDenied, type GrantDenied, isWrite as grantsWrite, type Scope, scopeOf } from "./grant.ts";
import { identityOf } from "./identity.ts";
import { spentClasses, type ToolSummary } from "@ownmcp/format/summary";
import { type ActionMark, type ActionReceipt, type Admission, Admitted, type Budget, type CaptureDisposition, type Claim, type CoolingDown, type HistoryResult, type Journal, type Keys, type LimitsGone, type NamedAction, NotDispatchable, type Occurrence, type Position, type RoleReservation, type Settlement, type SpentClasses } from "./journal.ts";
import { admitTask, type Balances } from "./limits.ts";
import { type Answer, type EntityRef, fenceOf, filled, MirrorAnswers, type MirrorRule, scopeFenceOf } from "./mirror-answers.ts";
import { MirrorPages, type Paged, type PageFill, type PageRule } from "./mirror-pages.ts";
import { catalogErrorOf, type JournalRefusal } from "./refusals.ts";
import { retryAfter } from "./retry-after.ts";
import { admit, layerZones, type OutsideSchedule, type Schedule, Zones } from "./schedule.ts";
import type { TimeZone } from "./time.ts";
import type { JsonObject, Receipt, ToolDefinition, WriteTool } from "./tool.ts";
import { zonedBudget } from "./windows.ts";

export type ToolCall = { readonly tool: string; readonly input: Schema.Json };

export type Dispatched = { readonly value: Schema.Json; readonly attemptId?: string; readonly observation?: Observation };

export type Dispatcher = { readonly dispatch: (call: ToolCall) => Effect.Effect<Dispatched, ToolResultError> };

export const ceilings = { bodyBytes: 786_432, rows: 5_000, resultBytes: 1_044_480, timeMs: 60_000 } as const;

export const retryFallback = 60_000;

const denialFallback = 3_600_000;

const longestWait = 86_400_000;

type Json = Schema.Json;

export type Allowance = { readonly invocation: number; readonly roles: { readonly [operation: string]: number } };

export type ReadTask =
  | { readonly kind: "single"; readonly read: Role<Json, Json> }
  | { readonly kind: "listPaged"; readonly list: Role<Json, Paged>; readonly pages?: PageRule }
  | { readonly kind: "lookupThenRead"; readonly lookup: Role<Json, unknown>; readonly read: Role<unknown, Json> }
  | { readonly kind: "listThenDetail"; readonly list: Role<Json, ReadonlyArray<unknown>>; readonly detail: Role<unknown, Json>; readonly cap: number };

export type WriteTask = {
  readonly kind: "tokenThenWrite";
  readonly live: Role<Json, string>;
  readonly token: Role<Json, unknown>;
  readonly write: WriteRole<{ readonly input: Json; readonly token: unknown }, Json>;
  readonly target: (input: Json) => string;
};

type Bound<Task> = Pick<Admission, "operation" | "origin" | "class" | "route" | "weight"> & {
  readonly output: Schema.Codec<unknown, JsonObject>;
  readonly allowance: Allowance;
  readonly task: Task;
  readonly summary?: ToolSummary;
  readonly screen?: (input: Json) => Result.Result<void, ToolResultError>;
  readonly signedOut?: boolean;
};

export type ReadBinding = Bound<ReadTask> & { readonly mirror?: MirrorRule; readonly rows?: (value: Json) => ReadonlyArray<RowAttribution> };

export type WriteBinding = Bound<WriteTask> & {
  readonly invalidates?: ReadonlyArray<EntityRef>;
  readonly canonical?: (input: Json) => Schema.JsonObject;
};

export type Binding = ReadBinding | WriteBinding;

export type Bindings<Tools extends ToolDefinition> = { readonly [T in Tools as T extends WriteTool ? T["name"] : never]: WriteBinding } & {
  readonly [T in Tools as T extends WriteTool ? never : T["name"]]?: ReadBinding;
};

export type WhileOpen = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E | AccountPaused | ConnectionReplaced, R>;

export type Session = { readonly account: string; readonly scope: Scope; readonly authorities: Fenced; readonly afterSend?: Fenced; readonly whileOpen?: WhileOpen; readonly unmarked?: Effect.Effect<void, AccountMarked | RecipeWithdrawn> };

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

class Withdrawn extends Schema.TaggedError<Withdrawn>()("Withdrawn", {}) {}

class Stalled extends Schema.TaggedError<Stalled>()("Stalled", {}) {}

class Unsent extends Schema.TaggedError<Unsent>()("Unsent", {}) {}

type Failure = JournalRefusal | LimitsGone | ExecutorFailure | UpstreamChanged | Rejected | CommittedUnreadable | TargetMismatch | NotDispatchable | OutsideSchedule | SettingsUnavailable | Withdrawn | Stalled;

const failureTags: ReadonlySet<string> = new Set<Failure["_tag"]>([
  "LimitReached",
  "ShareExpired",
  "CoolingDown",
  "IntentConflict",
  "RepeatInvalid",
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
  "NotDispatchable",
  "LimitsGone",
  "OutsideSchedule",
  "SettingsUnavailable",
  "OriginDenied",
  "Redirected",
  "Rejected",
  "CommittedUnreadable",
  "ProofFailed",
  "Withdrawn",
  "Stalled",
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
  if (failure._tag === "Rejected") return { _tag: failure.error };
  return failure._tag === "TargetMismatch" ? { _tag: "UpstreamChanged" } : catalogErrorOf(failure);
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

const fitted = (value: Json, declared: ReadBinding["rows"] = () => []): Effect.Effect<Json, ToolResultError> => (tooLarge(value, declared(value).length) ? Effect.fail(resultTooLarge) : Effect.succeed(value));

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

const screened = (request: SessionRequest, reply: SessionReply, mutation: boolean) =>
  Effect.gen(function* () {
    if (reply.status === 429 && mutation) return reply;
    if (reply.status === 429) return yield* new Throttled({ operation: request.operation, ...(yield* cooldownUntil(reply)), zeroEffect: false });
    if (bytesOf(reply.body) > ceilings.bodyBytes) return yield* new CeilingReached({ operation: request.operation, ceiling: "body" });
    return reply;
  });

const timed = <R>(request: SessionRequest, sending: Effect.Effect<SessionReply, ExecutorFailure, R>) =>
  Effect.gen(function* () {
    const begun = yield* Clock.currentTimeMillis;
    const reply = yield* Effect.timeoutOption(sending, Duration.millis(ceilings.timeMs + 1));
    const ended = yield* Clock.currentTimeMillis;
    if (Option.isNone(reply) || ended - begun > ceilings.timeMs) return yield* new ReplyLost({ operation: request.operation });
    return reply.value;
  });

type Charge = { readonly role: string; readonly units: number };

type Charging = { readonly chargeOf: (operation: string) => Charge; readonly spend: (charge: Charge) => Effect.Effect<void>; readonly performed: Map<string, number> };

type Hold = { readonly over: Effect.Effect<void, AccountMarked | RecipeWithdrawn | CoolingDown>; readonly heard: (reply: SessionReply) => Effect.Effect<void> };

const gated = (inner: Executor, allowance: Allowance, charging: Charging, whileOpen: WhileOpen, { over, heard }: Hold): Executor => {
  const spent = new Map<string, number>();
  const seen = new WeakSet<SessionRequest>();
  let total = 0;
  const watched = { unpaused: Effect.andThen(whileOpen(Effect.void), over), heard };
  const pass =
    <R>(send: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure, R>, mutation: boolean) =>
    (request: SessionRequest) =>
      Effect.suspend(() => {
        const used = spent.get(request.operation) ?? 0;
        if (total >= allowance.invocation || used >= (allowance.roles[request.operation] ?? 0)) return Effect.fail(new CeilingReached({ operation: request.operation, ceiling: "requests" }));
        total += 1;
        spent.set(request.operation, used + 1);
        const charge = charging.chargeOf(request.operation);
        const perform = (count: number) => void charging.performed.set(charge.role, (charging.performed.get(charge.role) ?? 0) + count);
        const first = !seen.has(request);
        if (first) {
          seen.add(request);
          perform(1);
        }
        let begun = false;
        const unpaused = Effect.tap(watched.unpaused, () => Effect.sync(() => (begun = true)));
        const uncounted = Effect.suspend(() => {
          if (first) perform(-1);
          return charging.spend({ ...charge, units: -charge.units });
        });
        const sending = Effect.tapError(timed(request, send({ ...request, ...watched, unpaused })), (failure) => ((failure._tag === "AccountMarked" || failure._tag === "RecipeWithdrawn") && !begun ? uncounted : Effect.void));
        return Effect.flatMap(Effect.andThen(mutation ? Effect.void : charging.spend(charge), sending), (reply) => screened(request, reply, mutation));
      });
  const read = pass(inner.read, false);
  const write = pass(inner.write, true);
  return {
    prepare: (request) => whileOpen(Effect.andThen(over, inner.prepare({ ...request, ...watched }))),
    read: (request) => whileOpen(Effect.andThen(over, read(request))),
    write: (request) => Effect.andThen(over, write(request)),
  };
};

const reservationsOf = (binding: Bound<unknown>): ReadonlyArray<RoleReservation> =>
  binding.summary === undefined
    ? [{ role: "operation", operation: binding.operation, class: binding.class, route: binding.route, weight: binding.weight, multiplicity: 1, attempts: binding.allowance.invocation, handoffs: binding.allowance.invocation }]
    : binding.summary.roles.map((role) => ({
        role: role.role,
        operation: role.operation,
        class: role.class,
        route: role.route,
        weight: role.weight,
        multiplicity: role.multiplicity,
        attempts: role.maxOriginRequests,
        handoffs: role.maxHandoffs,
      }));

const chargesOf = (binding: Bound<unknown>) => {
  const charges = new Map<string, Charge>();
  for (const role of reservationsOf(binding)) if (!charges.has(role.operation)) charges.set(role.operation, { role: role.role, units: role.handoffs === 0 ? 1 : Math.max(1, role.attempts / role.handoffs) });
  return (operation: string): Charge => charges.get(operation) ?? { role: "operation", units: 1 };
};

const spentOf = (binding: Bound<unknown>, performed: ReadonlyMap<string, number>): SpentClasses | undefined =>
  binding.summary === undefined ? undefined : spentClasses(binding.summary, new Map(binding.summary.roles.map(({ role }) => [role, performed.get(role) ?? 0])));

const readTask = (task: ReadTask, input: Json): Effect.Effect<Paged, ExecutorFailure | DecodeFailure, SessionExecutor> => {
  switch (task.kind) {
    case "single":
      return Effect.map(single(task.read, input), (value) => ({ value }));
    case "listPaged":
      return listPaged(task.list, input);
    case "lookupThenRead":
      return Effect.map(lookupThenRead(task.lookup, task.read, input), (value) => ({ value }));
    case "listThenDetail":
      return Effect.map(listThenDetail(task.list, task.detail, task.cap, input), (items) => ({ value: { items } }));
  }
};

const pageRuleOf = (task: ReadTask) => (task.kind === "listPaged" ? Option.fromUndefinedOr(task.pages) : Option.none<PageRule>());

const carries = (allowance: Allowance, operations: ReadonlyArray<string>) =>
  allowance.invocation >= operations.length && operations.every((operation) => (allowance.roles[operation] ?? 0) >= operations.filter((named) => named === operation).length);

const unroutable = Effect.fail<ToolResultError>({ _tag: "RateLimited", reason: "requestAllowance" });

const isWrite = (binding: Binding): binding is WriteBinding => binding.task.kind === "tokenThenWrite";

const withSpent = <S extends Settlement & { readonly outcome: "committed" | "rejected" }>(settlement: S, classes: SpentClasses | undefined): S => (classes === undefined ? settlement : { ...settlement, classes });

const outputOf = (binding: Binding) => Schema.decodeUnknownResult(Schema.toCodecJson(binding.output), { onExcessProperty: "error" });

const unattributed: Attribution = { author: null };

const observedRows = (binding: ReadBinding, value: Json) => (binding.rows === undefined ? {} : { rows: binding.rows(value) });

const freshOnWrite: ToolResultError = { _tag: "InputInvalid", details: [{ origin: "core", text: "fresh reads past the mirror, so a write takes no fresh." }], paths: ["/fresh"] };

const receiptOf = (claim: Claim): Effect.Effect<Dispatched, ToolResultError> => {
  if (claim.outcome === "committed") return Effect.succeed({ value: { duplicateOf: claim.id, outcome: claim.outcome } satisfies Receipt });
  return Effect.fail(claim.outcome === "rejected" || claim.outcome === "not_sent" ? attemptRejected : outcomeUnknown);
};

const stoppedBeforeTheSite = ({ _tag }: Failure) => _tag === "AccountPaused" || _tag === "ConnectionReplaced" || _tag === "AccountMarked" || _tag === "RecipeWithdrawn" || _tag === "CoolingDown" || _tag === "ProofFailed" || _tag === "OriginDenied" || _tag === "SessionUnavailable";

const provedUnchanged = (claim: Claim | undefined) => claim !== undefined && (claim.state === "claimed" || claim.outcome === "not_sent" || claim.outcome === "rejected");

type BoundTools<Tools extends ToolDefinition> = NoInfer<Bindings<Tools>> & { readonly [tool: string]: Binding | undefined };

export type DispatcherOf = <Tools extends ToolDefinition>(bindings: BoundTools<Tools>) => Dispatcher;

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
    const context = Context.pick(ExecutorLease, Digest.Digest)(yield* Effect.context<ExecutorLease | Digest.Digest>());
    const lease = yield* ExecutorLease;
    const whileOpen: WhileOpen = session.whileOpen ?? ((work) => work);
    const unpaused = Effect.mapError(whileOpen(Effect.void), catalogErrorOf);
    const unmarked = session.unmarked ?? Effect.void;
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

    const opened = (binding: Binding, snapshot: Snapshot, budgetOf: (keys: Keys) => Budget, fresh = false) => (now: number) =>
      Effect.gen(function* () {
        const [primary, ...rest] = reservationsOf(binding);
        const budget = budgetOf(primary ?? binding);
        const current = snapshot.schedule;
        const at = DateTime.makeUnsafe(now);
        const known = new Map<string, Balances>();
        for (const role of [primary ?? binding, ...rest]) if (!known.has(keyOf(role))) known.set(keyOf(role), yield* journal.balances(session.account, budgetOf(role), role, now));
        const balancesOf = (keys: Keys) => known.get(keyOf(keys));
        const roles = reservationsOf(binding).map((role) => ({ class: role.class, route: role.route, weight: role.weight * role.multiplicity, requests: role.attempts }));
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

    const admissionOf = (tool: string, binding: Binding, effect: Admission["effect"]): Admission => ({
      account: session.account,
      scope: session.scope,
      tool,
      effect,
      operation: binding.operation,
      origin: binding.origin,
      class: binding.class,
      route: binding.route,
      weight: binding.weight,
      requests: reservationsOf(binding).reduce((total, role) => total + role.attempts, 0),
      roles: reservationsOf(binding),
    });

    const { verified, fenced } = rightsOf(session);

    const withheld = (claim: string | undefined, refused: Effect.Effect<never, ToolResultError>) =>
      claim === undefined ? refused : Effect.flatMap(Effect.orElseSucceed(journal.find(claim), () => undefined), (found) => (provedUnchanged(found) ? refused : Effect.fail(outcomeUnknown)));

    const accepted = <A, E extends { readonly _tag: string }, R>(tool: string, effect: Access, claiming: Effect.Effect<A, E, R>) =>
      sorted(fenced(tool, effect, () => claiming).pipe(Effect.catchTag("Expired", () => Effect.fail(new Stalled()))));

    const coolDown = (binding: Binding, cooldown: Cooldown) => Effect.orDie(journal.coolDown(session.account, binding.origin, cooldown));

    const holdOf = (binding: Binding): Hold => ({
      over: Effect.andThen(unmarked, Effect.catchTag(journal.cooled(session.account, binding.origin), "SqlError", Effect.die)),
      heard: (reply) => (asksToWait(reply) ? Effect.flatMap(cooldownUntil(reply), (cooldown) => coolDown(binding, cooldown)) : Effect.void),
    });

    const cooledDown = (binding: Binding, failure: Failure) => {
      const cooldown = cooldownOf(failure);
      return cooldown === undefined ? Effect.void : coolDown(binding, cooldown);
    };

    const settled = (claim: string, settlement: Settlement, result: HistoryResult) => Effect.orDie(journal.settle(claim, settlement, result));

    const kept = (claim: string) => Effect.orDie(journal.account(claim, "outcomeUnknown"));

    const cutOff = (claim: string) => Effect.ignore(Effect.catchTag(journal.settle(claim, { outcome: "maybe_committed" }, "outcomeUnknown"), "NotSettleable", () => journal.release(claim, "outcomeUnknown")));

    const handedOff = <A, E, R>(claim: string, send: Effect.Effect<A, E, R>, occurrence?: Occurrence, tool?: string) =>
      Effect.suspend(() => {
        let started = false;
        const sending = Effect.andThen(
          Effect.sync(() => {
            started = true;
          }),
          send,
        );
        return Effect.catchIf(
          journal.handoff(claim, sending, occurrence, tool),
          (error): error is SqlError.SqlError => !started && error instanceof SqlError.SqlError,
          () => Effect.flatMap(Effect.orDie(journal.stateOf(claim)), (state) => Effect.fail(new NotDispatchable({ claim, state }))),
        );
      });

    const released = (claim: string, failure: LeaseFailure | ConnectionReplaced | AccountMarked | RecipeWithdrawn) =>
      Effect.andThen(Effect.ignore(journal.release(claim, historyOf(failure), "as_is")), Effect.fail(toolErrorOf(failure, networkUnavailable)));

    const leased = <A, E, R>(binding: Binding, claim: string, use: (gate: Executor, spent: () => SpentClasses | undefined) => Effect.Effect<A, E, R>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const acquired = yield* Effect.result(whileOpen(Effect.andThen(unmarked, Effect.catch(lease.acquire(binding.origin), (failure) => Effect.andThen(unmarked, Effect.fail(failure))))).pipe(Effect.onInterrupt(() => Effect.ignore(journal.release(claim, "sessionLost", "as_is")))));
          if (Result.isFailure(acquired)) return yield* released(claim, acquired.failure);
          const performed = new Map<string, number>();
          const charging: Charging = { chargeOf: chargesOf(binding), spend: ({ role, units }) => Effect.orDie(journal.spend(claim, role, units)), performed };
          return yield* use(gated(acquired.success, binding.allowance, charging, whileOpen, holdOf(binding)), () => spentOf(binding, performed));
        }),
      );

    const mirrored = (rule: MirrorRule, input: Json) =>
      Option.map(answers, (store) => {
        const key = rule.key(input);
        return { rule, store, key, fence: fenceOf(rule.entity, key) };
      });

    const answered = (binding: ReadBinding, cached: Option.Option<{ readonly rule: MirrorRule; readonly store: MirrorAnswers["Service"]; readonly key: string; readonly fence: string }>) =>
      Effect.gen(function* () {
        if (Option.isNone(cached)) return Option.none<Answer>();
        const { rule, store, key, fence } = cached.value;
        const held = yield* store.get(session.account, rule.entity, key);
        if (Option.isNone(held)) return Option.none<Answer>();
        const now = yield* Clock.currentTimeMillis;
        const epoch = yield* Effect.orDie(journal.fenceOf(session.account, fence));
        const current = now < held.value.readAt + rule.maxAgeMs && held.value.epoch === epoch;
        return current && Result.isSuccess(outputOf(binding)(held.value.body)) ? held : Option.none<Answer>();
      });

    const unfit = (binding: Binding, input: Json) => {
      const refusal = binding.screen?.(input);
      return refusal !== undefined && Result.isFailure(refusal) ? Option.some(refusal.failure) : Option.none<ToolResultError>();
    };

    const signedOut: ToolResultError = { _tag: "SignedOut" };

    const signedIn = (binding: Binding) => Effect.andThen(Effect.mapError(unmarked, catalogErrorOf), binding.signedOut === true ? Effect.fail(signedOut) : Effect.void);

    const usable = (binding: Binding) => Effect.andThen(unpaused, signedIn(binding));

    const read = (tool: string, binding: ReadBinding, call: Json) =>
      Effect.gen(function* () {
        const split = splitControls(call);
        if (Result.isFailure(split)) return yield* Effect.fail(split.failure);
        const fresh = split.success.controls.fresh === true;
        const input: Json = split.success.content;
        const refusal = unfit(binding, input);
        if (Option.isSome(refusal)) return yield* Effect.fail(refusal.value);
        const cached = binding.mirror === undefined ? Option.none() : mirrored(binding.mirror, input);
        const answer = fresh ? Option.none<Answer>() : yield* answered(binding, cached);
        if (Option.isSome(answer)) {
          const { body, readAt, attribution } = answer.value;
          const value = yield* fitted(body, binding.rows);
          return { value, observation: { source: "mirror", readAt, attribution, ...observedRows(binding, value) } } satisfies Dispatched;
        }
        yield* signedIn(binding);
        const epoch = Option.isSome(cached) ? yield* Effect.orDie(journal.fenceOf(session.account, cached.value.fence)) : 0;
        const paging = Option.flatMap(pages, (store) => Option.map(pageRuleOf(binding.task), (rule) => ({ store, rule })));
        const pageEpoch = Option.isSome(paging) ? yield* Effect.orDie(journal.fenceOf(session.account, scopeFenceOf(paging.value.rule.entity))) : 0;
        const readAt = yield* Clock.currentTimeMillis;
        const admitted = yield* accepted(
          tool,
          "read",
          settings((snapshot) => {
            const budgetOf = budgetsOf(snapshot);
            return journal.admit(budgetOf, admissionOf(tool, binding, "read"), opened(binding, snapshot, budgetOf, fresh));
          }),
        );
        if (Result.isFailure(admitted)) return yield* Effect.fail(toolErrorOf(admitted.failure));
        const claim = admitted.success.claim.id;
        return yield* leased(binding, claim, (gate, spent) =>
          Effect.gen(function* () {
            const ran = yield* sorted(handedOff(claim, readTask(binding.task, input)).pipe(Effect.provideService(SessionExecutor, gate)));
            const end = yield* Clock.currentTimeMillis;
            if (Result.isSuccess(ran)) {
              yield* settled(claim, withSpent({ outcome: "committed" }, spent()), "succeeded");
              const value = yield* fitted(ran.success.value, binding.rows);
              const fits = Result.isSuccess(outputOf(binding)(value));
              const attribution = Option.match(cached, { onNone: () => unattributed, onSome: ({ rule }) => rule.attribution(value) });
              if (Option.isSome(cached) && fits && cached.value.rule.owns(value, cached.value.key)) {
                const { rule, store, key, fence } = cached.value;
                const observed = { body: value, readAt, end, epoch, maxAgeMs: rule.maxAgeMs, scope: rule.scope, text: rule.text(value), attribution };
                const fill = Effect.flatMap(Effect.orDie(journal.storable(session.account, fence, epoch)), (storable) => (storable ? store.update(session.account, rule.entity, key, filled(observed)) : Effect.void));
                yield* Effect.ignore(fenced(tool, "read", () => fill));
              }
              const { page } = ran.success;
              if (Option.isSome(paging) && page !== undefined && fits) {
                const { store, rule } = paging.value;
                const fill: PageFill = { page, entity: rule.entity, class: rule.class, scope: rule.scope(page.filter), rows: rule.rows(value), readAt, fenceEpoch: pageEpoch };
                yield* Effect.ignore(fenced(tool, "read", () => store.paged(session.account, fill)));
              }
              return { value, observation: { source: "live", readAt, attribution, ...observedRows(binding, value) } } satisfies Dispatched;
            }
            if (ran.failure._tag === "NotDispatchable") {
              if (ran.failure.state === "claimed") yield* Effect.orDie(journal.release(claim, historyOf(ran.failure)));
              return yield* Effect.fail(toolErrorOf(ran.failure));
            }
            yield* cooledDown(binding, ran.failure);
            yield* settled(claim, withSpent({ outcome: "rejected" }, spent()), historyOf(ran.failure));
            return yield* Effect.fail(toolErrorOf(ran.failure, networkUnavailable));
          }),
        ).pipe(Effect.onError(() => cutOff(claim)));
      });

    const dispatched = (tool: string, binding: WriteBinding, claim: string, content: Schema.JsonObject, gate: Executor, spent: () => SpentClasses | undefined) =>
      Effect.gen(function* () {
        const { live, token, write: send, target } = binding.task;
        const marker = { set: false };
        const expired = Effect.flatMap(Effect.orDie(journal.stateOf(claim)), (state): Effect.Effect<never, ReplyLost | Stalled> => {
          if (state !== "dispatched") return Effect.fail(new Stalled());
          marker.set = true;
          return Effect.fail(new ReplyLost({ operation: binding.operation }));
        });
        const handoff = <A, E>(sending: Effect.Effect<A, E, Admitted | SessionExecutor>) =>
          fenced(tool, "write", (notAfter) =>
            whileOpen(
              Effect.andThen(
                holdOf(binding).over,
                handedOff(
                  claim,
                  Effect.suspend(() => {
                    marker.set = true;
                    return Effect.provideService(sending, SessionExecutor, { ...gate, write: (request) => gate.write({ ...request, notAfter }) });
                  }),
                  undefined,
                  tool,
                ),
              ),
            ),
          ).pipe(Effect.catchTag("Expired", () => expired));
        const ran = yield* sorted(tokenThenWrite({ live, token, write: send, target: target(content) }, content, handoff).pipe(Effect.provideService(SessionExecutor, gate))).pipe(
          Effect.onError(() => kept(claim)),
        );
        if (Result.isSuccess(ran)) {
          if (Result.isFailure(outputOf(binding)(ran.success))) {
            yield* settled(claim, withSpent({ outcome: "committed" }, spent()), "succeeded");
            return yield* Effect.fail(outcomeUnknown);
          }
          yield* settled(claim, withSpent({ outcome: "committed", value: ran.success }, spent()), "succeeded");
          return { value: yield* Effect.mapError(fitted(ran.success), () => outcomeUnknown), attemptId: claim };
        }
        const failure = ran.failure;
        if (!marker.set) {
          const own = (yield* Effect.orDie(journal.stateOf(claim))) === "claimed";
          yield* Effect.orDie(own ? journal.release(claim, historyOf(failure)) : journal.account(claim, historyOf(failure)));
          yield* cooledDown(binding, failure);
          return yield* own ? Effect.fail(toolErrorOf(failure, networkUnavailable)) : followed(claim);
        }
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
        if (failure._tag === "Rejected" || failure._tag === "SessionChanged" || (failure._tag === "CeilingReached" && failure.ceiling === "requests")) {
          const cooldown = cooldownOf(failure);
          yield* settled(claim, withSpent({ outcome: "rejected", ...(cooldown === undefined ? {} : { cooldown }) }, spent()), historyOf(failure));
          return yield* Effect.fail(toolErrorOf(failure));
        }
        yield* settled(claim, { outcome: "maybe_committed" }, "outcomeUnknown");
        return yield* Effect.fail(failure._tag === "Redirected" ? toolErrorOf(failure) : outcomeUnknown);
      });

    const resumed = (tool: string, binding: WriteBinding, claim: Claim, resuming: boolean, content: Schema.JsonObject) =>
      Effect.gen(function* () {
        const unusable = yield* Effect.result(usable(binding));
        if (Result.isFailure(unusable)) return yield* Effect.andThen(Effect.ignore(journal.release(claim.id, "sessionLost", "as_is")), Effect.fail(unusable.failure));
        if (resuming) {
          const replenished = yield* accepted(
            tool,
            "write",
            settings((snapshot) => {
              const budgetOf = budgetsOf(snapshot);
              return journal.resume(claim.id, budgetOf, binding.allowance.invocation, opened(binding, snapshot, budgetOf), declaredIn(snapshot.limits));
            }),
          );
          if (Result.isFailure(replenished) && replenished.failure._tag === "LimitsGone") return yield* Effect.andThen(Effect.orDie(journal.release(claim.id, historyOf(replenished.failure))), Effect.fail(new Unsent()));
          if (Result.isFailure(replenished)) return yield* Effect.andThen(usable(binding), Effect.fail(toolErrorOf(replenished.failure)));
        }
        return yield* leased(binding, claim.id, (gate, spent) => dispatched(tool, binding, claim.id, content, gate, spent));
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

    const attempted = (tool: string, binding: WriteBinding, input: Json, admittedAs: (claim: string) => void) =>
      Effect.gen(function* () {
        const split = splitControls(input);
        if (Result.isFailure(split)) return yield* Effect.fail(split.failure);
        const done = yield* Deferred.make<Option.Option<ToolResultError>>();
        const { content, controls } = split.success;
        if (controls.fresh !== undefined) return yield* Effect.fail(freshOnWrite);
        const refusal = unfit(binding, content);
        if (Option.isSome(refusal)) return yield* Effect.fail(refusal.value);
        const { live, token } = binding.task;
        if (binding.signedOut !== true && !carries(binding.allowance, [live.request(content).operation, token.request(content).operation, binding.operation])) return yield* unroutable;
        const admission: Admission = {
          ...admissionOf(tool, binding, "write"),
          identity: yield* identityOf(binding.canonical?.(content) ?? content),
          ...(binding.invalidates === undefined ? {} : { invalidates: [...new Set(binding.invalidates.map(({ entity, key }) => fenceOf(entity, key(content))))] }),
          ...(controls.intentId === undefined ? {} : { intent: controls.intentId }),
          ...(controls.repeatOf === undefined ? {} : { repeatOf: controls.repeatOf }),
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
        return yield* Effect.onExit(resumed(tool, binding, claim, _tag === "Resumed", content), (exit) =>
          Effect.andThen(
            Effect.sync(() => held.delete(claim.id)),
            Deferred.succeed(done, Option.filter(Exit.findErrorOption(exit), (error) => error._tag !== "Unsent")),
          ),
        );
      });

    const write = (tool: string, binding: WriteBinding, input: Json, admittedAs: (claim: string) => void): Effect.Effect<Dispatched, ToolResultError, Digest.Digest> =>
      Effect.catchTag(attempted(tool, binding, input, admittedAs), "Unsent", () => write(tool, binding, input, admittedAs));

    const named = (error: ToolResultError): ToolResultError => (error._tag === "SignedOut" || error._tag === "AccountCheckpoint" ? { ...error, account: session.account } : error);

    const dispatcherOf: DispatcherOf = (bindings) => ({
      dispatch: ({ tool, input }) => {
        const binding: Binding | undefined = Object.hasOwn(bindings, tool) ? bindings[tool] : undefined;
        if (binding === undefined) return Effect.die(new Error(`The dispatcher holds no binding for the tool ${tool}.`));
        const effect = isWrite(binding) ? "write" : "read";
        const running = Effect.suspend(() => {
          let claim: string | undefined;
          const answering = isWrite(binding) ? write(tool, binding, input, (id) => void (claim = id)) : read(tool, binding, input);
          const answer = Effect.catchDefect(answering, (defect) => Effect.tapError(withheld(claim, Effect.die(defect)), () => Effect.logError(Cause.die(defect))));
          return Effect.flatMap(Effect.result(answer), (result) =>
            Effect.andThen(
              Effect.catch(verified(tool, effect, isWrite(binding) && Result.isSuccess(result) ? session.afterSend : session.authorities), (refusal) => withheld(claim, Effect.fail(refusal))),
              Effect.fromResult(result),
            ),
          );
        });
        return Effect.mapError(Effect.provideContext(Effect.andThen(verified(tool, effect), isWrite(binding) ? running : Effect.andThen(unpaused, running)), context), named);
      },
    });
    return dispatcherOf;
  });

export const makeDispatcher = <Tools extends ToolDefinition>(journal: Journal, settings: Settings, bindings: BoundTools<Tools>, session: Session) =>
  Effect.map(makeSession(journal, settings, session), (dispatcherOf) => dispatcherOf<Tools>(bindings));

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
