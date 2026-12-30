import { type Effect, Schema, type Scope } from "effect";
import type { ChatError } from "effect/chat";
import type { SignIn, WaitEnded } from "./attempt.ts";
import { Capabilities, SiteAddress } from "./capabilities.ts";
import type { BridgeFailure, Checkpoint, Connection } from "./connect.ts";
import type { Binding, ProvenIdentity } from "./identity.ts";
import type { SessionStore } from "./session-store.ts";

export { ChatError } from "effect/chat";

export class RequestRefused extends Schema.TaggedError<RequestRefused>()("RequestRefused", { origin: Schema.String }) {}

export interface WebSocketOptions {
  readonly protocols?: ReadonlyArray<string>;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface Network {
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly webSocket: (address: string, options?: WebSocketOptions) => WebSocket;
}

export interface Host extends Network {
  readonly binding: Binding;
  readonly store: SessionStore;
  readonly directory: string;
  readonly assets: string;
  readonly site?: SiteAddress;
}

export const SiteAnswer = Schema.TaggedUnion({ Found: { address: SiteAddress, name: Schema.String }, Moved: { address: SiteAddress }, OtherSoftware: {} }).annotate({ identifier: "SiteAnswer" });

export type SiteAnswer = typeof SiteAnswer.Type;

export interface Bridge {
  readonly capabilities: Capabilities;
  readonly checkSite?: (address: SiteAddress, network: Network) => Effect.Effect<SiteAnswer, ChatError.ChatError>;
  readonly signIn: (host: Host, signIn: SignIn) => Effect.Effect<ProvenIdentity, BridgeFailure | WaitEnded, Scope.Scope>;
  readonly connect: (host: Host, saved: ReadonlyArray<Checkpoint>) => Effect.Effect<Connection, BridgeFailure, Scope.Scope>;
}

const decodeCapabilities = Schema.decodeUnknownSync(Capabilities, { onExcessProperty: "error" });

export const defineBridge = (source: Omit<Bridge, "capabilities"> & { readonly capabilities: unknown }): Bridge => {
  const capabilities = decodeCapabilities(source.capabilities);
  if (capabilities.site === "given" && source.checkSite === undefined) throw new Error("A bridge whose site is given has checkSite.");
  if (capabilities.site === "fixed" && source.checkSite !== undefined) throw new Error("A bridge whose site is fixed has no checkSite.");
  return { ...source, capabilities };
};
