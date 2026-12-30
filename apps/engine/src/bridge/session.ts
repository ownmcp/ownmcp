import { type SessionStoreError, WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import type { HeldState, StateMigration } from "@ownmcp.dev/bridge-sdk/state-format";
import { Data, Effect, type Scope } from "effect";
import type { Health } from "./remote.ts";

export type SessionChanges = { readonly set: HeldState; readonly remove: ReadonlyArray<string> };

export class SessionClosed extends Data.TaggedError("SessionClosed")<{ readonly health: Pick<Health, "state" | "symptom"> }> {}

export type SessionKeeper = {
  readonly opened: Effect.Effect<ReadonlyArray<StateMigration>, SessionClosed, Scope.Scope>;
  readonly read: (keys: ReadonlyArray<string>) => Effect.Effect<HeldState, SessionStoreError>;
  readonly names: (prefix: string) => Effect.Effect<ReadonlyArray<string>, SessionStoreError>;
  readonly save: (changes: SessionChanges, isCurrent: () => boolean) => Effect.Effect<void, SessionStoreError>;
  readonly replace: (steps: ReadonlyArray<StateMigration>, next: HeldState, isCurrent: () => boolean) => Effect.Effect<void, SessionStoreError>;
};

export const memoryKeeper = (saved: HeldState = new Map()) => {
  let held = saved;
  const change = (next: () => HeldState, isCurrent: () => boolean) =>
    Effect.suspend(() => {
      if (!isCurrent()) return Effect.fail(new WriterRetired());
      held = next();
      return Effect.void;
    });
  const keeper: SessionKeeper = {
    opened: Effect.succeed([]),
    read: (keys) => Effect.sync(() => new Map([...held].filter(([key]) => keys.includes(key)))),
    names: (prefix) => Effect.sync(() => [...held.keys()].filter((key) => key.startsWith(prefix))),
    save: ({ set, remove }, isCurrent) => change(() => new Map([...[...held].filter(([key]) => !remove.includes(key)), ...set]), isCurrent),
    replace: (_, next, isCurrent) => change(() => next, isCurrent),
  };
  return { keeper, held: () => held };
};
