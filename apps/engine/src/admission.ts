import type { Journal, LookupFailure } from "@ownmcp/core/attempt";
import type { CurrentTool, Resource } from "@ownmcp/core/grant";
import { Context, type Effect } from "effect";

export class Accounts extends Context.Service<Accounts, { readonly current: Effect.Effect<ReadonlyArray<Resource>> }>()("ownmcp/engine/Accounts") {}

export class PlatformTools extends Context.Service<PlatformTools, { readonly current: Effect.Effect<ReadonlyArray<CurrentTool>> }>()("ownmcp/engine/PlatformTools") {}

export class WriteJournal extends Context.Service<WriteJournal, Journal & { readonly ready: Effect.Effect<void, LookupFailure> }>()("ownmcp/engine/WriteJournal") {}

export type AdmissionServices = Accounts | PlatformTools | WriteJournal;
