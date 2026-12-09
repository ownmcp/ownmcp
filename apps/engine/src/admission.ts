import { IntentId } from "@ownmcp/contracts/attempt";
import { type CatalogError, invalidInput } from "@ownmcp/contracts/errors";
import type { AttemptRecord, Authorities, Journal } from "@ownmcp/core/attempt";
import { type Account, type Authority, checkGrant, type CurrentTool, grantDenied, type GrantDenied, isWrite, type Unlisted } from "@ownmcp/core/grant";
import { Context, Effect, Option, Schema } from "effect";
import { Principal, Profiles } from "./profiles.ts";

export const Accounts = Context.Reference<{ readonly current: Effect.Effect<ReadonlyArray<Account>> }>("ownmcp/engine/Accounts", { defaultValue: () => ({ current: Effect.succeed([]) }) });

export const PlatformTools = Context.Reference<{ readonly current: Effect.Effect<ReadonlyArray<CurrentTool>> }>("ownmcp/engine/PlatformTools", { defaultValue: () => ({ current: Effect.succeed([]) }) });

export const WriteJournal = Context.Reference<Journal>("ownmcp/engine/WriteJournal", { defaultValue: () => ({ find: () => Effect.die(new Error("The engine holds no write journal.")) }) });

export class PlatformDispatch extends Context.Service<PlatformDispatch, { readonly dispatch: (authority: Authority, input: Schema.Json) => Effect.Effect<Schema.Json, CatalogError> }>()("ownmcp/engine/PlatformDispatch") {}

export type Admission = { readonly _tag: "Dispatch"; readonly authority: Authority } | { readonly _tag: "Recorded"; readonly authority: Authority<"write">; readonly record: AttemptRecord };

type Refusal = Unlisted | GrantDenied | Extract<CatalogError, { readonly _tag: "InputInvalid" }>;

const decodeControls = Schema.decodeUnknownEffect(Schema.Struct({ account: Schema.String, intentId: Schema.optionalKey(IntentId) }));

export const callerAuthorities: Effect.Effect<Authorities, GrantDenied> = Effect.gen(function* () {
  const principal = yield* Principal;
  if (Option.isNone(principal)) return yield* Effect.fail(grantDenied);
  return { grant: yield* (yield* Profiles).grant(principal.value), accounts: yield* (yield* Accounts).current, tools: yield* (yield* PlatformTools).current };
});

export const admit = (tool: string, input: Schema.Json): Effect.Effect<Admission, Refusal> =>
  Effect.gen(function* () {
    const controls = yield* Effect.mapError(decodeControls(input), invalidInput);
    const current = yield* callerAuthorities;
    const authority = yield* Effect.fromResult(checkGrant(current.grant, current.accounts, current.tools, { tool, account: controls.account }));
    if (!isWrite(authority) || controls.intentId === undefined) return { _tag: "Dispatch", authority } as const;
    const recorded = yield* (yield* WriteJournal).find(authority, controls.intentId);
    return Option.match(recorded, { onNone: (): Admission => ({ _tag: "Dispatch", authority }), onSome: (record): Admission => ({ _tag: "Recorded", authority, record }) });
  });
