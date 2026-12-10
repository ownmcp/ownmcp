import { lstatSync, rmSync } from "node:fs";
import path from "node:path";
import { Effect, Schema } from "effect";
import type { CredentialRef } from "./credential.ts";
import type { Erasable, Erasure, Fence } from "./fence.ts";
import { type Handles, StoreRetired } from "./lifetime.ts";
import { copyFiles } from "./migrate.ts";
import { selectorName, stagedSelectorName } from "./rotation.ts";
import { storeFiles } from "./store.ts";

export class EraseFailed extends Schema.TaggedError<EraseFailed>()("EraseFailed", { account: Schema.String, part: Schema.String, detail: Schema.String }) {}

export interface EraseOptions {
  readonly handles: Handles;
  readonly fence: Fence;
  readonly storeOf: (account: string, generation: string) => string;
  readonly directoryOf: (account: string) => string;
  readonly removeCredential: (ref: CredentialRef) => Effect.Effect<boolean>;
  readonly afterIntent?: (account: string) => Effect.Effect<void>;
}

export const ownedParts: ReadonlyArray<Erasable> = ["store", "wal", "shm", "migrationCopy", "selector", "stagedSelector", "credential"];

export const makeEraser = (options: EraseOptions) => {
  const { handles, fence } = options;
  const afterIntent = options.afterIntent ?? (() => Effect.void);
  const filesOf = (account: string, generation: string, part: Exclude<Erasable, "credential">): ReadonlyArray<string> => {
    if (part === "selector") return [path.join(options.directoryOf(account), selectorName)];
    if (part === "stagedSelector") return [path.join(options.directoryOf(account), stagedSelectorName)];
    if (part === "migrationCopy") return copyFiles(options.storeOf(account, generation));
    return [storeFiles(options.storeOf(account, generation))[part]];
  };

  const removedFile = (account: string, part: Exclude<Erasable, "credential">, file: string) =>
    Effect.try({
      try: () => {
        if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return false;
        rmSync(file);
        return true;
      },
      catch: (cause) => new EraseFailed({ account, part, detail: cause instanceof Error ? cause.message : String(cause) }),
    });

  const removedAll = ({ account, generation, selection }: Erasure) =>
    Effect.gen(function* () {
      let removed = 0;
      for (const part of selection) {
        if (part === "credential") {
          if (yield* options.removeCredential({ purpose: "mirror", account, generation })) removed++;
          continue;
        }
        for (const file of filesOf(account, generation, part)) if (yield* removedFile(account, part, file)) removed++;
      }
      yield* fence.erased(account, generation, removed);
      return removed;
    });

  const completed = <E>(account: string, release: Effect.Effect<void>, durable: Effect.Effect<Erasure | undefined, E>) =>
    Effect.flatMap(
      Effect.uninterruptible(Effect.flatMap(durable, (row) => (row === undefined || row.removed !== null ? Effect.succeed(undefined) : Effect.as(Effect.andThen(afterIntent(account), release), row)))),
      (row) => (row === undefined ? Effect.succeed(0) : removedAll(row)),
    );

  const rotating = (account: string) => Effect.map(Effect.orDie(fence.rotations), (rows) => rows.some((row) => row.account === account));

  const erase = (account: string, generation: string, selection: ReadonlyArray<Erasable>) =>
    handles.exclusive(account, (release) =>
      Effect.gen(function* () {
        if (yield* rotating(account)) return yield* new StoreRetired({ account, reason: "Disconnected" });
        return yield* completed(account, release, fence.intended(account, generation, selection));
      }),
    );

  const recovered = Effect.flatMap(fence.pending, (pending) => Effect.forEach(pending, ({ account, generation }) => handles.exclusive(account, (release) => completed(account, release, fence.erasure(account, generation)))));

  return { erase, recovered };
};
