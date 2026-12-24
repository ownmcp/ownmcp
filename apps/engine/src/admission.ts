import type { Journal, LookupFailure } from "@ownmcp/core/attempt";
import type { CurrentTool, Resource, Scope } from "@ownmcp/core/grant";
import { Context, Effect, type Stream } from "effect";

export class Accounts extends Context.Service<Accounts, { readonly current: Effect.Effect<ReadonlyArray<Resource>>; readonly changes: Stream.Stream<ReadonlyArray<Resource>> }>()("ownmcp/engine/Accounts") {}

export class PlatformTools extends Context.Service<PlatformTools, { readonly current: Effect.Effect<ReadonlyArray<CurrentTool>> }>()("ownmcp/engine/PlatformTools") {}

export class WriteJournal extends Context.Service<WriteJournal, Journal>()("ownmcp/engine/WriteJournal") {}

export type Written = { readonly account: string; readonly tool: string };

export type WrittenTools = (scope: Scope, accounts: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<Written>, LookupFailure>;

export const WrittenTools = Context.Reference<WrittenTools>("ownmcp/engine/WrittenTools", { defaultValue: () => () => Effect.succeed([]) });

export type AdmissionServices = Accounts | PlatformTools | WriteJournal;
