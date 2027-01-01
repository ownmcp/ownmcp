import { type SessionStoreError, WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { HeldState, StateMigration, StateVersion } from "@ownmcp.dev/bridge-sdk/state-format";
import { Data, Effect, type Scope } from "effect";
import { limits } from "./limits.ts";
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

export type SignedSession = { readonly format: StateVersion; readonly site: SiteAddress | undefined; readonly folder: string; readonly held: HeldState };

const encoder = new TextEncoder();

const bytesIn = (held: HeldState) => [...held].reduce((sum, [name, value]) => sum + encoder.encode(name).length + value.length, 0);

const tooLarge = Effect.die(new Error("The session of a sign-in is too large."));

export const memoryKeeper = (saved: HeldState = new Map()) => {
  let held = saved;
  const change = (next: () => HeldState, isCurrent: () => boolean) =>
    Effect.suspend(() => {
      if (!isCurrent()) return Effect.fail(new WriterRetired());
      const changed = next();
      if (bytesIn(changed) > limits.sessionBytes) return tooLarge;
      held = changed;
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

export const copyingKeeper = (saved: SessionKeeper) => {
  const { keeper, held } = memoryKeeper();
  const copied = Effect.gen(function* () {
    const steps = yield* saved.opened;
    yield* keeper.replace(steps, yield* saved.read(yield* saved.names("")), () => true);
    return steps;
  });
  const opened = Effect.scoped(copied).pipe(
    Effect.catchDefect(() => Effect.as(Effect.logWarning("The saved session of an account could not be read, so its sign-in begins without it."), [])),
    Effect.orElseSucceed((): ReadonlyArray<StateMigration> => []),
  );
  return { keeper: { ...keeper, opened } satisfies SessionKeeper, held };
};
