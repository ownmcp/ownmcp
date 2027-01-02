import { type Effect, Result, Schema, type Scope } from "effect";
import type { ChatError } from "effect/chat";
import type { SignIn, WaitEnded } from "./attempt.ts";
import { Capabilities, SiteAddress } from "./capabilities.ts";
import type { BridgeFailure, Checkpoint, Connection } from "./connect.ts";
import type { Binding, ProvenIdentity } from "./identity.ts";
import type { SessionStore } from "./session-store.ts";
import { migrationPath, type StateChanges } from "./state-format.ts";

export { ChatError } from "effect/chat";

export class RequestRefused extends Schema.TaggedError<RequestRefused>()("RequestRefused", { origin: Schema.String }) {}

export class NotConnected extends Schema.TaggedError<NotConnected>()("NotConnected", { origin: Schema.String, code: Schema.String }) {}

export interface WebSocketOptions {
  readonly protocols?: ReadonlyArray<string>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal | null;
}

export interface Network {
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly webSocket: (address: string, options?: WebSocketOptions) => Promise<WebSocket>;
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
  readonly state?: StateChanges;
  readonly signIn: (host: Host, signIn: SignIn) => Effect.Effect<ProvenIdentity, BridgeFailure | WaitEnded, Scope.Scope>;
  readonly connect: (host: Host, saved: ReadonlyArray<Checkpoint>) => Effect.Effect<Connection, BridgeFailure, Scope.Scope>;
}

const decodeCapabilities = Schema.decodeUnknownSync(Capabilities, { onExcessProperty: "error" });

export const defineBridge = (source: Omit<Bridge, "capabilities"> & { readonly capabilities: unknown }): Bridge => {
  const capabilities = decodeCapabilities(source.capabilities);
  if (capabilities.site === "given" && source.checkSite === undefined) throw new Error("A bridge whose site is given has checkSite.");
  if (capabilities.site === "fixed" && source.checkSite !== undefined) throw new Error("A bridge whose site is fixed has no checkSite.");
  const { state } = capabilities;
  if (state.migrations.length > 0 && source.state === undefined) throw new Error("A bridge with migrations has state.");
  if (state.migrations.length === 0 && source.state !== undefined) throw new Error("A bridge without migrations has no state.");
  const stranded = state.reads.find((version) => Result.isFailure(migrationPath(state, version)));
  if (stranded !== undefined) throw new Error(`The format ${stranded} has no path to the format ${state.writes}, which the bridge writes.`);
  return { ...source, capabilities };
};
