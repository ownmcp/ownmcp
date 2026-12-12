import type { AttemptRequest, AttemptState } from "@ownmcp/contracts/attempt";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Grant } from "@ownmcp/contracts/grant";
import { Effect, Option, Result } from "effect";
import { type Account, type Authority, type Call, checkGrant, type CurrentTool, grantDenied, type GrantDenied, isWrite, type Unlisted } from "./grant.ts";
import type { StoredAttempt } from "./journal.ts";

export type AttemptRecord = Exclude<AttemptState, { readonly state: "absent" }>;

export type LookupFailure = Extract<CatalogError, { readonly _tag: "StoreLocked" | "OutcomeUnknown" }>;

export type Journal = { readonly find: (authority: Authority<"write">, intentId: string) => Effect.Effect<Option.Option<AttemptRecord>, LookupFailure> };

const outcomeUnknown: LookupFailure = { _tag: "OutcomeUnknown" };

export const recordOf = (stored: Option.Option<StoredAttempt>): Effect.Effect<Option.Option<AttemptRecord>, LookupFailure> =>
  Option.match(stored, {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (attempt) => (attempt.state === "incomplete" ? Effect.fail(outcomeUnknown) : Effect.succeed(Option.some(attempt))),
  });

export type Authorities = { readonly grant: Grant; readonly accounts: ReadonlyArray<Account>; readonly tools: ReadonlyArray<CurrentTool> };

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

export const readAttempt = (current: Authorities, request: AttemptRequest, journal: Journal): Effect.Effect<AttemptState, GrantDenied | LookupFailure> =>
  Effect.flatMap(Effect.fromResult(writeAuthority(current, request)), (authority) =>
    Effect.map(
      journal.find(authority, request.intentId),
      Option.getOrElse((): AttemptState => ({ state: "absent" })),
    ),
  );

export const deliver = <A>(current: Authorities, call: Call, held: A): Result.Result<A, GrantDenied> => Result.map(writeAuthority(current, call), () => held);
