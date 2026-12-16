import { IntentId } from "@ownmcp/contracts/attempt";
import { type CatalogError, invalidInput } from "@ownmcp/contracts/errors";
import type { AttemptRecord, Authorities, Found, Journal } from "@ownmcp/core/attempt";
import { type Authority, checkGrant, type CurrentTool, grantDenied, type GrantDenied, isWrite, type Resource, type Unlisted } from "@ownmcp/core/grant";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { Principal, Profiles, stdio } from "./profiles.ts";

export class Accounts extends Context.Service<Accounts, { readonly current: Effect.Effect<ReadonlyArray<Resource>> }>()("ownmcp/engine/Accounts") {}

export class PlatformTools extends Context.Service<PlatformTools, { readonly current: Effect.Effect<ReadonlyArray<CurrentTool>> }>()("ownmcp/engine/PlatformTools") {}

export class WriteJournal extends Context.Service<WriteJournal, Journal>()("ownmcp/engine/WriteJournal") {}

export type AdmissionServices = Accounts | PlatformTools | WriteJournal;

export const layerNoAccounts: Layer.Layer<AdmissionServices> = Layer.mergeAll(
  Layer.succeed(Accounts)({ current: Effect.succeed([]) }),
  Layer.succeed(PlatformTools)({ current: Effect.succeed([]) }),
  Layer.succeed(WriteJournal)({ find: () => Effect.succeed(Option.none()), resolve: () => Effect.succeed(Option.none()) }),
);

export class PlatformDispatch extends Context.Service<PlatformDispatch, { readonly dispatch: (authority: Authority, input: Schema.Json) => Effect.Effect<Schema.Json, CatalogError> }>()("ownmcp/engine/PlatformDispatch") {}

export type Admission = { readonly _tag: "Dispatch"; readonly authority: Authority } | { readonly _tag: "Recorded"; readonly authority: Authority<"write">; readonly record: AttemptRecord };

type Refusal = Unlisted | GrantDenied | Extract<CatalogError, { readonly _tag: "InputInvalid" }>;

const decodeControls = Schema.decodeUnknownEffect(Schema.Struct({ account: Schema.String, intentId: Schema.optionalKey(IntentId) }));

export const callerAuthorities: Effect.Effect<Authorities, GrantDenied, Accounts | PlatformTools | Principal> = Effect.gen(function* () {
  const principal = yield* Principal;
  if (principal._tag === "Owner") return yield* Effect.fail(grantDenied);
  return { grant: yield* (yield* Profiles).grant(stdio(principal.profile)), accounts: yield* (yield* Accounts).current, tools: yield* (yield* PlatformTools).current };
});

export const admit = (tool: string, input: Schema.Json): Effect.Effect<Admission, Refusal, AdmissionServices | Principal> =>
  Effect.gen(function* () {
    const controls = yield* Effect.mapError(decodeControls(input), invalidInput);
    const current = yield* callerAuthorities;
    const authority = yield* Effect.fromResult(checkGrant(current.grant, current.accounts, current.tools, { tool, account: controls.account }));
    if (!isWrite(authority) || controls.intentId === undefined) return { _tag: "Dispatch", authority } as const;
    const recorded = yield* Effect.catch((yield* WriteJournal).find(authority, controls.intentId), () => Effect.succeed(Option.none<Found>()));
    return Option.match(recorded, { onNone: (): Admission => ({ _tag: "Dispatch", authority }), onSome: ({ record }): Admission => ({ _tag: "Recorded", authority, record }) });
  });
