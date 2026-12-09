import { type CatalogError, invalidInput } from "@ownmcp/contracts/errors";
import { type AttemptRecord, IntentId, type Journal } from "@ownmcp/core/attempt";
import { type Account, type Authority, checkGrant, type CurrentTool, grantDenied, isWrite, type Unlisted } from "@ownmcp/core/grant";
import { Context, Effect, Option, Schema } from "effect";
import { Principal, Profiles } from "./profiles.ts";

export class Accounts extends Context.Service<Accounts, { readonly current: Effect.Effect<ReadonlyArray<Account>> }>()("ownmcp/engine/Accounts") {}

export class PlatformTools extends Context.Service<PlatformTools, { readonly current: Effect.Effect<ReadonlyArray<CurrentTool>> }>()("ownmcp/engine/PlatformTools") {}

export class WriteJournal extends Context.Service<WriteJournal, Journal>()("ownmcp/engine/WriteJournal") {}

export class PlatformDispatch extends Context.Service<PlatformDispatch, { readonly dispatch: (authority: Authority, input: Schema.Json) => Effect.Effect<Schema.Json, CatalogError> }>()("ownmcp/engine/PlatformDispatch") {}

export type Admission = { readonly _tag: "Dispatch"; readonly authority: Authority } | { readonly _tag: "Recorded"; readonly authority: Authority<"write">; readonly record: AttemptRecord };

type Refusal = Unlisted | Extract<CatalogError, { readonly _tag: "GrantDenied" | "InputInvalid" }>;

const decodeControls = Schema.decodeUnknownEffect(Schema.Struct({ account: Schema.String, intentId: Schema.optionalKey(IntentId) }));

export const admission = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const tools = yield* PlatformTools;
  const journal = yield* WriteJournal;
  return (tool: string, input: Schema.Json): Effect.Effect<Admission, Refusal> =>
    Effect.gen(function* () {
      const controls = yield* Effect.mapError(decodeControls(input), invalidInput);
      const principal = yield* Principal;
      if (Option.isNone(principal)) return yield* Effect.fail(grantDenied);
      const grant = yield* (yield* Profiles).grant(principal.value);
      const authority = yield* Effect.fromResult(checkGrant(grant, yield* accounts.current, yield* tools.current, { tool, account: controls.account }));
      if (!isWrite(authority) || controls.intentId === undefined) return { _tag: "Dispatch", authority } as const;
      const recorded = yield* journal.find(authority, controls.intentId);
      return Option.match(recorded, { onNone: (): Admission => ({ _tag: "Dispatch", authority }), onSome: (record): Admission => ({ _tag: "Recorded", authority, record }) });
    });
});
