import type { AttemptRequest, AttemptState } from "@ownmcp/contracts/attempt";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Grant } from "@ownmcp/contracts/grant";
import { Effect, Option, Result } from "effect";
import { type Authority, type Call, checkGrant, type CurrentTool, grantDenied, type GrantDenied, idOf, isWrite, principalOf, type Resource, type Scope, scopeOf, type Unlisted } from "./grant.ts";
import type { StoredAttempt } from "./journal.ts";

export type AttemptRecord = Exclude<AttemptState, { readonly state: "absent" }>;

export type LookupFailure = Extract<CatalogError, { readonly _tag: "StoreLocked" | "OutcomeUnknown" }>;

export type Resolved = { readonly tool: string | null; readonly account: string; readonly record: AttemptRecord };

export type Journal = {
  readonly find: (authority: Authority<"write">, intentId: string) => Effect.Effect<Option.Option<AttemptRecord>, LookupFailure>;
  readonly resolve: (scope: Scope, attemptId: string) => Effect.Effect<Option.Option<Resolved>, LookupFailure>;
};

const outcomeUnknown: LookupFailure = { _tag: "OutcomeUnknown" };

export const recordOf = (stored: Option.Option<StoredAttempt>): Effect.Effect<Option.Option<AttemptRecord>, LookupFailure> =>
  Option.match(stored, {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (attempt) => (attempt.state === "incomplete" ? Effect.fail(outcomeUnknown) : Effect.succeed(Option.some(attempt))),
  });

export type Authorities = { readonly grant: Grant; readonly accounts: ReadonlyArray<Resource>; readonly tools: ReadonlyArray<CurrentTool> };

export const lookupWrite = (current: Authorities, call: Call & { readonly intentId: string }, journal: Journal): Effect.Effect<Option.Option<AttemptRecord>, Unlisted | GrantDenied | LookupFailure> =>
  Effect.flatMap(
    Effect.fromResult(checkGrant(current.grant, current.accounts, current.tools, call)),
    (authority): Effect.Effect<Option.Option<AttemptRecord>, GrantDenied | LookupFailure> => (isWrite(authority) ? journal.find(authority, call.intentId) : Effect.fail(grantDenied)),
  );

const writeAuthority = (current: Authorities, call: Call): Result.Result<Authority<"write">, GrantDenied> =>
  Result.match(checkGrant(current.grant, current.accounts, current.tools, call), {
    onFailure: () => Result.fail(grantDenied),
    onSuccess: (authority) => (isWrite(authority) ? Result.succeed(authority) : Result.fail(grantDenied)),
  });

const writesSomewhere = (current: Authorities) =>
  current.accounts.some((resource) => current.tools.some(({ name }) => Result.isSuccess(writeAuthority(current, { tool: name, account: idOf(resource) }))));

const absent: AttemptState = { state: "absent" };

const handled = (current: Authorities, attemptId: string, journal: Journal): Effect.Effect<AttemptState, GrantDenied | LookupFailure> =>
  Effect.gen(function* () {
    if (!writesSomewhere(current)) return yield* Effect.fail(grantDenied);
    const resolved = yield* journal.resolve(scopeOf(principalOf(current.grant.principal)), attemptId);
    if (Option.isNone(resolved)) return absent;
    const { tool, account, record } = resolved.value;
    if (tool === null) return yield* Effect.fail(grantDenied);
    yield* Effect.fromResult(writeAuthority(current, { tool, account }));
    return record;
  });

export const readAttempt = (current: Authorities, request: AttemptRequest, journal: Journal): Effect.Effect<AttemptState, GrantDenied | LookupFailure> =>
  request.attemptId !== undefined
    ? handled(current, request.attemptId, journal)
    : Effect.flatMap(Effect.fromResult(writeAuthority(current, request)), (authority) => Effect.map(journal.find(authority, request.intentId), Option.getOrElse(() => absent)));

export const deliver = <A>(current: Authorities, call: Call, held: A): Result.Result<A, GrantDenied> => Result.map(writeAuthority(current, call), () => held);
