import { Effect, Option, Result, Schema } from "effect";
import { type Account, type Authority, type Call, checkGrant, type CurrentTool, type Grant, grantDenied, type GrantDenied, isWrite, type Unlisted } from "./grant.ts";

export const IntentId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u));

export const AttemptRequest = Schema.Struct({ tool: Schema.String, account: Schema.String, intentId: IntentId });

export type AttemptRequest = typeof AttemptRequest.Type;

export const attemptRead = { command: "attempt show", mcpName: "ownmcp_attempt_show" } as const;

const Retry = Schema.Literals(["as_is", "never"]);

export const AttemptState = Schema.Union([
  Schema.Struct({ state: Schema.Literal("pending") }),
  Schema.Struct({ state: Schema.Literal("not_sent"), retry: Retry }),
  Schema.Struct({ state: Schema.Literal("maybe_committed"), retry: Schema.Literal("check_first") }),
  Schema.Struct({ state: Schema.Literal("committed"), receipt: Schema.String, value: Schema.Json, continuation: Schema.Json }),
  Schema.Struct({ state: Schema.Literal("rejected"), retry: Retry }),
  Schema.Struct({ state: Schema.Literal("absent") }),
]);

export type AttemptState = typeof AttemptState.Type;

export type AttemptRecord = Exclude<AttemptState, { readonly state: "absent" }>;

export type Journal = { readonly find: (authority: Authority<"write">, intentId: string) => Effect.Effect<Option.Option<AttemptRecord>> };

export type Authorities = { readonly grant: Grant; readonly accounts: ReadonlyArray<Account>; readonly tools: ReadonlyArray<CurrentTool> };

export const lookupWrite = (current: Authorities, call: Call & { readonly intentId: string }, journal: Journal): Effect.Effect<Option.Option<AttemptRecord>, Unlisted | GrantDenied> =>
  Effect.flatMap(Effect.fromResult(checkGrant(current.grant, current.accounts, current.tools, call)), (authority) =>
    isWrite(authority) ? journal.find(authority, call.intentId) : Effect.fail(grantDenied),
  );

const writeAuthority = (current: Authorities, call: Call): Result.Result<Authority<"write">, GrantDenied> =>
  Result.match(checkGrant(current.grant, current.accounts, current.tools, call), {
    onFailure: () => Result.fail(grantDenied),
    onSuccess: (authority) => (isWrite(authority) ? Result.succeed(authority) : Result.fail(grantDenied)),
  });

export const readAttempt = (current: Authorities, request: AttemptRequest, journal: Journal): Effect.Effect<AttemptState, GrantDenied> =>
  Effect.flatMap(Effect.fromResult(writeAuthority(current, request)), (authority) =>
    Effect.map(
      journal.find(authority, request.intentId),
      Option.getOrElse((): AttemptState => ({ state: "absent" })),
    ),
  );

export const deliver = <A>(current: Authorities, call: Call, held: A): Result.Result<A, GrantDenied> => Result.map(writeAuthority(current, call), () => held);
