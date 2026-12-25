import { type Effect, type Option, Schema } from "effect";

export class WriterRetired extends Schema.TaggedError<WriterRetired>()("WriterRetired", {}) {}

export class SessionLocked extends Schema.TaggedError<SessionLocked>()("SessionLocked", {}) {}

export class KeyUnread extends Schema.TaggedError<KeyUnread>()("KeyUnread", { key: Schema.String }) {}

export type SessionStoreError = WriterRetired | SessionLocked | KeyUnread;

export interface SessionChange<A> {
  readonly set?: ReadonlyMap<string, Uint8Array>;
  readonly remove?: ReadonlyArray<string>;
  readonly result: A;
}

export interface SessionStore {
  readonly get: (key: string) => Effect.Effect<Option.Option<Uint8Array>, SessionStoreError>;
  readonly keys: (prefix: string) => Effect.Effect<ReadonlyArray<string>, SessionStoreError>;
  readonly transact: <A>(reads: ReadonlyArray<string>, merge: (held: ReadonlyMap<string, Uint8Array>) => SessionChange<A>) => Effect.Effect<A, SessionStoreError>;
}
