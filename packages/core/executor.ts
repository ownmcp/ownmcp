import type { AttemptExecutor } from "@ownmcp.dev/contracts/attempt";
import { Origin, SessionUnavailableReason } from "@ownmcp.dev/contracts/errors";
import { Clock, Context, Effect, Schema, type Scope } from "effect";
import type { Mark } from "./account.ts";
import type { Admitted, CoolingDown } from "./journal.ts";
import type { Presses } from "./page-press.ts";
import { endOf, type PageVisit, type PageVisited, startOf } from "./page-visit.ts";

export type { PageVisit, PageVisited };

export const TaskKind = Schema.Literals(["single", "listPaged", "lookupThenRead", "listThenDetail", "tokenThenWrite", "page"]);
export type TaskKind = typeof TaskKind.Type;

export type CookieTransform = "raw" | "unquote";

export type CookieHeader = { readonly cookie: string; readonly transform: CookieTransform };

export type SubjectCheck = { readonly provider: string; readonly mismatch: number } | { readonly reply: ReadonlyArray<string> } | { readonly exclusive: true };

export interface SessionRequest {
  readonly account: string;
  readonly operation: string;
  readonly method: string;
  readonly url: string;
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cookieHeaders?: Readonly<Record<string, CookieHeader>>;
  readonly subject?: SubjectCheck;
  readonly notAfter?: number;
  readonly unpaused?: Effect.Effect<void, AccountPaused | ConnectionReplaced | AccountMarked | RecipeWithdrawn | CoolingDown | Unwanted>;
  readonly heard?: (reply: SessionReply) => Effect.Effect<void>;
}

export interface SessionReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly redirect?: string;
}

export class SessionChanged extends Schema.TaggedError<SessionChanged>()("SessionChanged", { account: Schema.String }) {}
export class SessionUnavailable extends Schema.TaggedError<SessionUnavailable>()("SessionUnavailable", { account: Schema.String, reason: Schema.optionalKey(SessionUnavailableReason) }) {}
export const isSilent = (failure: { readonly _tag: string }) => failure instanceof SessionUnavailable && failure.reason === "chromeSilent";
export class ReplyLost extends Schema.TaggedError<ReplyLost>()("ReplyLost", { operation: Schema.String }) {}
export class UpstreamChanged extends Schema.TaggedError<UpstreamChanged>()("UpstreamChanged", { operation: Schema.String, derived: Schema.optionalKey(Schema.String), page: Schema.optionalKey(Schema.Literals(["several", "draft"])) }) {}
export class OriginDenied extends Schema.TaggedError<OriginDenied>()("OriginDenied", { operation: Schema.String }) {}
export class RequestTooLarge extends Schema.TaggedError<RequestTooLarge>()("RequestTooLarge", { operation: Schema.String }) {}
export class Redirected extends Schema.TaggedError<Redirected>()("Redirected", { operation: Schema.String }) {}
export class TargetMismatch extends Schema.TaggedError<TargetMismatch>()("TargetMismatch", { operation: Schema.String, recipient: Schema.optionalKey(Schema.Literal(true)) }) {}
export class WrongLanguage extends Schema.TaggedError<WrongLanguage>()("WrongLanguage", { operation: Schema.String, language: Schema.String }) {}
export class Ended extends Schema.TaggedError<Ended>()("Ended", { value: Schema.Json }) {}

export const Cooldown = Schema.Struct({ until: Schema.Number, untilOrigin: Origin });
export type Cooldown = typeof Cooldown.Type;

export class Throttled extends Schema.TaggedError<Throttled>()("Throttled", { operation: Schema.String, ...Cooldown.fields, zeroEffect: Schema.Boolean }) {}
export class CeilingReached extends Schema.TaggedError<CeilingReached>()("CeilingReached", { operation: Schema.String, ceiling: Schema.Literals(["requests", "calls", "body"]) }) {}

export const Sign = Schema.Literals(["signedIn", "signedOut", "unauthorized", "checkpoint"]);
export type Sign = typeof Sign.Type;

export class Rejected extends Schema.TaggedError<Rejected>()("Rejected", { operation: Schema.String, error: Schema.Literals(["SignedOut", "UpstreamChanged", "RequestDenied", "AccountCheckpoint", "NotFound"]), cooldown: Schema.optionalKey(Cooldown), sign: Schema.optionalKey(Sign) }) {}

export class ProofFailed extends Schema.TaggedError<ProofFailed>()("ProofFailed", { failure: Schema.Union([Throttled, Rejected, Redirected, UpstreamChanged, ReplyLost]) }) {}

export class AccountPaused extends Schema.TaggedError<AccountPaused>()("AccountPaused", { account: Schema.String }) {}
export class ConnectionReplaced extends Schema.TaggedError<ConnectionReplaced>()("ConnectionReplaced", { account: Schema.String }) {}

const marks = ["SignedOut", "AccountCheckpoint"] as const satisfies ReadonlyArray<Mark>;

export class AccountMarked extends Schema.TaggedError<AccountMarked>()("AccountMarked", { account: Schema.String, mark: Schema.Literals(marks) }) {}

export class RecipeWithdrawn extends Schema.TaggedError<RecipeWithdrawn>()("RecipeWithdrawn", { account: Schema.String }) {}

export class Unwanted extends Schema.TaggedError<Unwanted>()("Unwanted", {}) {}

export type ExecutorFailure = SessionChanged | SessionUnavailable | AccountPaused | ConnectionReplaced | AccountMarked | RecipeWithdrawn | CoolingDown | Unwanted | ReplyLost | Throttled | CeilingReached | OriginDenied | RequestTooLarge | Redirected | UpstreamChanged | ProofFailed;

export class CallRefused extends Schema.TaggedError<CallRefused>()("CallRefused", { operation: Schema.String }) {}

export class Withdrawn extends Schema.TaggedError<Withdrawn>()("Withdrawn", {}) {}
export class Stalled extends Schema.TaggedError<Stalled>()("Stalled", {}) {}

export type VisitRefused = CallRefused | Withdrawn | Stalled;

export interface Executor<Refused = never> {
  readonly name?: AttemptExecutor;
  readonly prepare: (request: SessionRequest) => Effect.Effect<void, ExecutorFailure | Refused>;
  readonly read: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure | Refused>;
  readonly write: (request: SessionRequest) => Effect.Effect<SessionReply, ExecutorFailure | Refused, Admitted>;
  readonly visits?: <A, E, R>(call: PagesCall, walk: (open: OpenPage<Refused>) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | ExecutorFailure | Refused, R>;
  readonly presses?: Presses<Refused>;
}

export type PageExecutor = Required<Executor>;

export type PagesCall = Pick<PageVisit, "account" | "operation" | "unpaused" | "heard"> & { readonly startBy: number };

export type OpenPage<Refused = never> = (visit: PageVisit) => Effect.Effect<PageVisited, ExecutorFailure | Refused>;

export interface HostCall {
  readonly operation: string;
  readonly input: Schema.Json;
}

export type HostWriteFailure = Rejected | Throttled | ReplyLost;

export interface Host {
  readonly read: (call: HostCall & Required<Pick<SessionRequest, "account" | "unpaused">>) => Effect.Effect<Schema.Json, ExecutorFailure>;
  readonly write: (call: HostCall & Required<Pick<SessionRequest, "account" | "notAfter">>) => Effect.Effect<Schema.Json, HostWriteFailure, Admitted>;
}

export type GateRefusal = AccountPaused | ConnectionReplaced | AccountMarked | RecipeWithdrawn | CoolingDown | Unwanted | CeilingReached | CallRefused;

export interface GatedHost {
  readonly read: (call: HostCall) => Effect.Effect<Schema.Json, ExecutorFailure | CallRefused>;
  readonly write: (call: HostCall) => Effect.Effect<Schema.Json, HostWriteFailure | GateRefusal, Admitted>;
}

export interface HostedExecutor extends Executor {
  readonly host?: Host;
}

export interface GatedExecutor extends Omit<Executor<CallRefused>, "visits"> {
  readonly visits?: Required<Executor<VisitRefused>>["visits"];
  readonly host?: GatedHost;
}

export class SessionExecutor extends Context.Service<SessionExecutor, GatedExecutor>()("ownmcp/core/SessionExecutor") {}

export type LeaseFailure = SessionChanged | SessionUnavailable | AccountPaused | ConnectionReplaced | AccountMarked | RecipeWithdrawn | CoolingDown | ReplyLost | OriginDenied;

export type LeaseCheck = { readonly unpaused: Effect.Effect<void, Exclude<Effect.Error<NonNullable<SessionRequest["unpaused"]>>, Unwanted>> };

export class ExecutorLease extends Context.Service<ExecutorLease, { readonly acquire: (origin: string, check: LeaseCheck) => Effect.Effect<HostedExecutor, LeaseFailure, Scope.Scope> }>()("ownmcp/core/ExecutorLease") {}

export const fixedLease = (executor: HostedExecutor): ExecutorLease["Service"] => ({ acquire: () => Effect.succeed(executor) });

export class CommittedUnreadable extends Schema.TaggedError<CommittedUnreadable>()("CommittedUnreadable", { operation: Schema.String }) {}

export type DecodeFailure = UpstreamChanged | OriginDenied | Redirected | SessionChanged | SessionUnavailable | Throttled | Rejected | CommittedUnreadable;

export type WriteDecodeFailure = Exclude<DecodeFailure, OriginDenied | SessionChanged | SessionUnavailable>;

export interface Role<I, O, E = DecodeFailure> {
  request(input: I): SessionRequest;
  decode(reply: SessionReply, input: I): Effect.Effect<O, E>;
}

export type WriteRole<I, O> = Role<I, O, WriteDecodeFailure>;

export type Identity = { readonly _tag: "Subject"; readonly subject: string } | { readonly _tag: "Anonymous" };

export type Proof = { readonly _tag: "Subject"; readonly subject: string | undefined } | { readonly _tag: "Anonymous" };

export const proves = (identity: Identity, proof: Proof) => (identity._tag === "Anonymous" ? proof._tag === "Anonymous" : proof._tag === "Subject" && proof.subject === identity.subject);

export interface ProbeRole extends Role<void, Proof> {
  readonly observesRedirect: boolean;
}

export const readWith = <I, O>(role: Role<I, O>, input: I) => readRequest(role, role.request(input), input);

const readRequest = <I, O>(role: Role<I, O>, request: SessionRequest, input: I) =>
  Effect.gen(function* () {
    const executor = yield* SessionExecutor;
    return yield* role.decode(yield* executor.read(request), input);
  });

export const single = readWith;

export const listPaged = <I, O>(page: Role<I, O>, input: I) => readWith(page, input);

export const lookupThenRead = <I, K, O>(lookup: Role<I, K>, read: Role<K, O>, input: I) => Effect.flatMap(readWith(lookup, input), (key) => readWith(read, key));

export const listThenDetail = <I, K, O>(list: Role<I, ReadonlyArray<K>>, detail: Role<K, O>, cap: number, input: I) =>
  Effect.gen(function* () {
    const request = list.request(input);
    const keys = yield* readRequest(list, request, input);
    if (keys.length > cap) return yield* new UpstreamChanged({ operation: request.operation });
    return yield* Effect.forEach(keys, (key) => readWith(detail, key));
  });

export interface PageRole<I, O> {
  readonly lookup: (input: I) => Role<I, PageVisit> | undefined;
  readonly visit: (input: I) => PageVisit;
  readonly decode: (seen: PageVisited, visit: PageVisit, input: I) => Effect.Effect<O, DecodeFailure>;
}

export const openPages = <A, E, R>({ account, operation }: PageVisit, begun: number, walk: (open: OpenPage<VisitRefused>) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(SessionExecutor, ({ visits }): Effect.Effect<A, E | ExecutorFailure | VisitRefused, R> => (visits === undefined ? Effect.fail(new SessionUnavailable({ account })) : visits({ account, operation, startBy: startOf(begun) }, walk)));

export const readPage = <I, O>(role: PageRole<I, O>, input: I) =>
  Effect.gen(function* () {
    const lookup = role.lookup(input);
    const visit = lookup === undefined ? role.visit(input) : yield* readWith(lookup, input);
    const begun = yield* Clock.currentTimeMillis;
    return yield* openPages(visit, begun, (open) => Effect.flatMap(open({ notAfter: endOf(begun), ...visit }), (seen) => role.decode(seen, visit, input)));
  });

export interface TokenThenWrite<I, T, O> {
  readonly live: Role<I, string>;
  readonly token: Role<I, T>;
  readonly write: WriteRole<{ readonly input: I; readonly token: T }, O>;
  readonly target: string;
}

export const tokenThenWrite = <I, T, O, B, E, R>(
  roles: TokenThenWrite<I, T, O>,
  input: I,
  handoff: (send: Effect.Effect<O, ExecutorFailure | DecodeFailure | CallRefused, Admitted | SessionExecutor>) => Effect.Effect<B, E, R>,
) =>
  Effect.gen(function* () {
    const live = roles.live.request(input);
    const key = yield* readRequest(roles.live, live, input);
    if (key !== roles.target) return yield* new TargetMismatch({ operation: live.operation });
    const token = yield* readWith(roles.token, input);
    const request = roles.write.request({ input, token });
    yield* (yield* SessionExecutor).prepare(request);
    const send = Effect.gen(function* () {
      const executor = yield* SessionExecutor;
      return yield* roles.write.decode(yield* executor.write(request), { input, token });
    });
    return yield* handoff(send);
  });
