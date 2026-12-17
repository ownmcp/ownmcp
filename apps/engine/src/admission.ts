import { IntentId } from "@ownmcp/contracts/attempt";
import { type CatalogError, invalidInput } from "@ownmcp/contracts/errors";
import type { AttemptRecord, Journal, LookupFailure } from "@ownmcp/core/attempt";
import { type Authority, authorize, type CurrentTool, type GrantDenied, isWrite, type Resource, type Unlisted } from "@ownmcp/core/grant";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { fencedFor } from "./policy.ts";
import { Principal } from "./profiles.ts";

export class Accounts extends Context.Service<Accounts, { readonly current: Effect.Effect<ReadonlyArray<Resource>> }>()("ownmcp/engine/Accounts") {}

export class PlatformTools extends Context.Service<PlatformTools, { readonly current: Effect.Effect<ReadonlyArray<CurrentTool>> }>()("ownmcp/engine/PlatformTools") {}

export class WriteJournal extends Context.Service<WriteJournal, Journal & { readonly ready: Effect.Effect<void, LookupFailure> }>()("ownmcp/engine/WriteJournal") {}

export type AdmissionServices = Accounts | PlatformTools | WriteJournal;

export const layerNoAccounts: Layer.Layer<Accounts | PlatformTools> = Layer.mergeAll(
  Layer.succeed(Accounts)({ current: Effect.succeed([]) }),
  Layer.succeed(PlatformTools)({ current: Effect.succeed([]) }),
);

export class PlatformDispatch extends Context.Service<PlatformDispatch, { readonly dispatch: (authority: Authority, input: Schema.Json) => Effect.Effect<Schema.Json, CatalogError> }>()("ownmcp/engine/PlatformDispatch") {}

export type Admission = { readonly _tag: "Dispatch"; readonly authority: Authority } | { readonly _tag: "Recorded"; readonly authority: Authority<"write">; readonly record: AttemptRecord };

type Refusal = LookupFailure | Unlisted | GrantDenied | Extract<CatalogError, { readonly _tag: "InputInvalid" }>;

const decodeControls = Schema.decodeUnknownEffect(Schema.Struct({ account: Schema.String, intentId: Schema.optionalKey(IntentId) }));

const storeLocked: LookupFailure = { _tag: "StoreLocked" };

export const admit = (tool: string, input: Schema.Json): Effect.Effect<Admission, Refusal, AdmissionServices | Principal> =>
  Effect.gen(function* () {
    const controls = yield* Effect.mapError(decodeControls(input), invalidInput);
    const fenced = yield* fencedFor(yield* Principal);
    const authority = yield* fenced((current) => Effect.fromResult(authorize(current, { tool, account: controls.account }))).pipe(Effect.catchTag("Expired", () => Effect.fail(storeLocked)));
    const journal = yield* WriteJournal;
    yield* journal.ready;
    if (!isWrite(authority) || controls.intentId === undefined) return { _tag: "Dispatch", authority } as const;
    const recorded = yield* journal.find(authority, controls.intentId);
    return Option.match(recorded, { onNone: (): Admission => ({ _tag: "Dispatch", authority }), onSome: ({ record }): Admission => ({ _tag: "Recorded", authority, record }) });
  });
