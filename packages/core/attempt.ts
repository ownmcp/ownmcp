import type { AttemptRecord, AttemptRequest, AttemptState, AttemptWriter } from "@ownmcp/contracts/attempt";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Grant } from "@ownmcp/contracts/grant";
import { DateTime, Effect, Option, Result } from "effect";
import { type Authority, type Call, checkGrant, type CurrentTool, desktopScope, grantDenied, type GrantDenied, idOf, isWrite, ownerScope, principalOf, type Resource, type Scope, scopeOf, type Unlisted } from "./grant.ts";
import type { StoredAttempt } from "./journal.ts";

export type { AttemptRecord };

export type LookupFailure = Extract<CatalogError, { readonly _tag: "StoreLocked" | "OutcomeUnknown" }>;

export type Found = { readonly record: AttemptRecord; readonly settledAt: number | null };

export type Resolved = Found & { readonly tool: string | null; readonly account: string };

export type Journal = {
  readonly find: (authority: Authority<"write">, intentId: string) => Effect.Effect<Option.Option<Found>, LookupFailure>;
  readonly resolve: (scope: Scope, attemptId: string) => Effect.Effect<Option.Option<Resolved>, LookupFailure>;
};

const outcomeUnknown: LookupFailure = { _tag: "OutcomeUnknown" };

export const recordOf = (stored: Option.Option<StoredAttempt>): Effect.Effect<Option.Option<AttemptRecord>, LookupFailure> =>
  Option.match(stored, {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (attempt) => (attempt.state === "incomplete" ? Effect.fail(outcomeUnknown) : Effect.succeed(Option.some(attempt))),
  });

export const writerOf = (scope: Scope): AttemptWriter => {
  if (scope === ownerScope) return { entry: "owner" };
  if (scope === desktopScope) return { entry: "desktop" };
  return { entry: "stdio", profile: scope };
};

const stateOf = (scope: Scope, { record, settledAt }: Found): Result.Result<AttemptState, LookupFailure> => {
  const principal = writerOf(scope);
  if (record.state === "pending") return Result.succeed({ ...record, principal });
  return settledAt === null ? Result.fail(outcomeUnknown) : Result.succeed({ ...record, principal, settledAt: DateTime.makeUnsafe(settledAt) });
};

export type Authorities = { readonly grant: Grant; readonly accounts: ReadonlyArray<Resource>; readonly tools: ReadonlyArray<CurrentTool> };

const callerScope = (current: Authorities) => scopeOf(principalOf(current.grant.principal));

export const lookupWrite = (current: Authorities, call: Call & { readonly intentId: string }, journal: Journal): Effect.Effect<Option.Option<AttemptRecord>, Unlisted | GrantDenied | LookupFailure> =>
  Effect.flatMap(
    Effect.fromResult(checkGrant(current.grant, current.accounts, current.tools, call)),
    (authority): Effect.Effect<Option.Option<AttemptRecord>, GrantDenied | LookupFailure> =>
      isWrite(authority) ? Effect.map(journal.find(authority, call.intentId), Option.map(({ record }) => record)) : Effect.fail(grantDenied),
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
    const scope = callerScope(current);
    const resolved = yield* journal.resolve(scope, attemptId);
    if (Option.isNone(resolved)) return absent;
    const { tool, account } = resolved.value;
    if (tool === null) return yield* Effect.fail(grantDenied);
    yield* Effect.fromResult(writeAuthority(current, { tool, account }));
    return yield* Effect.fromResult(stateOf(scope, resolved.value));
  });

const intended = (current: Authorities, request: Call & { readonly intentId: string }, journal: Journal): Effect.Effect<AttemptState, GrantDenied | LookupFailure> =>
  Effect.gen(function* () {
    const authority = yield* Effect.fromResult(writeAuthority(current, request));
    const found = yield* journal.find(authority, request.intentId);
    return Option.isNone(found) ? absent : yield* Effect.fromResult(stateOf(callerScope(current), found.value));
  });

export const readAttempt = (current: Authorities, request: AttemptRequest, journal: Journal): Effect.Effect<AttemptState, GrantDenied | LookupFailure> =>
  request.attemptId !== undefined ? handled(current, request.attemptId, journal) : intended(current, request, journal);

export const deliver = <A>(current: Authorities, call: Call, held: A): Result.Result<A, GrantDenied> => Result.map(writeAuthority(current, call), () => held);
