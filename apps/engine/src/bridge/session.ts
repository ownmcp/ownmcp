import type { SessionStoreError } from "@ownmcp.dev/bridge-sdk/session-store";
import { WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import { Effect } from "effect";

export type SessionChanges = { readonly set: ReadonlyMap<string, Uint8Array>; readonly remove: ReadonlyArray<string> };

export type SessionKeeper = {
  readonly read: (keys: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, Uint8Array>, SessionStoreError>;
  readonly names: (prefix: string) => Effect.Effect<ReadonlyArray<string>, SessionStoreError>;
  readonly save: (changes: SessionChanges, isCurrent: () => boolean) => Effect.Effect<void, SessionStoreError>;
};

export const memoryKeeper = (saved: ReadonlyMap<string, Uint8Array> = new Map()) => {
  let held = saved;
  const keeper: SessionKeeper = {
    read: (keys) => Effect.sync(() => new Map([...held].filter(([key]) => keys.includes(key)))),
    names: (prefix) => Effect.sync(() => [...held.keys()].filter((key) => key.startsWith(prefix))),
    save: ({ set, remove }, isCurrent) =>
      Effect.suspend(() => {
        if (!isCurrent()) return Effect.fail(new WriterRetired());
        held = new Map([...[...held].filter(([key]) => !remove.includes(key)), ...set]);
        return Effect.void;
      }),
  };
  return { keeper, held: () => held };
};
