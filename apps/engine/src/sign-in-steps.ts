import type { OfferedStep, WaitEnded } from "@ownmcp.dev/bridge-sdk/attempt";
import type { ProvenIdentity } from "@ownmcp.dev/bridge-sdk/identity";
import type { Duration, Effect, Redacted } from "effect";
import type { ChatError } from "effect/chat";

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
  | { readonly _tag: "Address"; readonly address: Redacted.Redacted<string> };

export type RunningSignIn = {
  readonly next: (handled?: StepNews) => Effect.Effect<StepNews | SourceEnd>;
  readonly answer: (offer: number, answer: StepAnswer) => Effect.Effect<void>;
  readonly over: (offer: number, cause: Exclude<WaitEnded["cause"], "replaced">) => Effect.Effect<void>;
};
