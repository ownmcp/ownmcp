import type { OfferedStep, ShownCode, WaitEnded } from "@ownmcp.dev/bridge-sdk/attempt";
import type { SignInPlaces, SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { ProvenIdentity } from "@ownmcp.dev/bridge-sdk/identity";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Context, type Duration, type Effect, Option, type Redacted, type Scope } from "effect";
import type { ChatError } from "effect/chat";
import type { AccountLimit } from "./accounts.ts";
import type { SignedSession } from "./bridge/session.ts";

export type StepOffer = { readonly _tag: "Offer"; readonly offer: number; readonly step: Redacted.Redacted<OfferedStep> };

export type StepWithdrawn = { readonly _tag: "Withdrawn"; readonly offer: number };

export type StepNews = StepOffer | StepWithdrawn;

export type SourceEnd =
  | { readonly _tag: "Proven"; readonly identity: ProvenIdentity }
  | { readonly _tag: "Unproven"; readonly reason: ChatError.ChatErrorReason["_tag"]; readonly retryAfter?: Duration.Duration }
  | { readonly _tag: "WaitEnded"; readonly cause: WaitEnded["cause"] }
  | { readonly _tag: "Stopped" };

export type StepAnswer =
  | { readonly _tag: "Values"; readonly values: Readonly<Record<string, Redacted.Redacted<string>>> }
  | { readonly _tag: "Address"; readonly address: Redacted.Redacted<string> }
  | { readonly _tag: "Way"; readonly way: string };

export type RunningSignIn = {
  readonly next: (handled?: StepNews) => Effect.Effect<StepNews | SourceEnd>;
  readonly answer: (offer: number, answer: StepAnswer) => Effect.Effect<void>;
  readonly over: (offer: number, cause: Exclude<WaitEnded["cause"], "replaced">) => Effect.Effect<void>;
};

export type StepCode = { readonly code: ShownCode; readonly open?: string };

export type StepEnd = { readonly _tag: "Refused"; readonly reason?: "noKey" } | { readonly _tag: "Cancelled"; readonly by: "site" } | { readonly _tag: "Failed"; readonly error: CatalogError };

export type StepOutcome = Extract<StepAnswer, { readonly _tag: "Address" }> | StepEnd;

export type HandledStep = { readonly raise?: Effect.Effect<void>; readonly outcome: Effect.Effect<StepOutcome, CatalogError> };

export type SignInPlace = { readonly attempt: string; readonly site: SiteAddress | undefined };

export type StepHandler = (given: SignInPlace & { readonly offer: StepOffer }) => Effect.Effect<HandledStep, CatalogError, Scope.Scope>;

export type SignInPerson = { readonly account: string | undefined; readonly folder: string };

export type BegunSignIn = RunningSignIn & { readonly session: () => Redacted.Redacted<SignedSession> };

export type SignInSource = {
  readonly accounts: AccountLimit;
  readonly places: SignInPlaces;
  readonly handlers: { readonly Browser: StepHandler };
  readonly begin: (given: SignInPlace & SignInPerson) => Effect.Effect<BegunSignIn, CatalogError, Scope.Scope>;
  readonly away: <A, E>(account: string, work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
};

export type SignInSources = { readonly of: (integration: string) => Option.Option<SignInSource> };

export const SignInSources = Context.Reference<SignInSources>("ownmcp/engine/SignInSources", { defaultValue: () => ({ of: () => Option.none() }) });

export const accountsAt = (sources: SignInSources, integration: string): AccountLimit => Option.match(sources.of(integration), { onNone: () => "one", onSome: ({ accounts }) => accounts });
