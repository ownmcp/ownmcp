import { existsSync, rmSync } from "node:fs";
import { Effect, Schema } from "effect";
import type { CredentialRef } from "./credential.ts";
import type { Erasable, Fence } from "./fence.ts";
import type { Handles } from "./lifetime.ts";

export class EraseFailed extends Schema.TaggedError<EraseFailed>()("EraseFailed", { account: Schema.String, part: Schema.String, detail: Schema.String }) {}

export interface EraseOptions {
  readonly handles: Handles;
  readonly fence: Fence;
  readonly fileOf: (account: string, generation: string, part: Exclude<Erasable, "credential">) => string;
  readonly removeCredential: (ref: CredentialRef) => Effect.Effect<boolean>;
  readonly afterIntent?: (account: string) => Effect.Effect<void>;
}

export const storeFiles = (file: string) => ({ store: file, wal: `${file}-wal`, shm: `${file}-shm` });

export const makeEraser = (options: EraseOptions) => {
  const { handles, fence } = options;
  const afterIntent = options.afterIntent ?? (() => Effect.void);

  const removedFile = (account: string, part: Exclude<Erasable, "credential">, file: string) =>
    Effect.try({
      try: () => {
        if (!existsSync(file)) return false;
        rmSync(file);
        return true;
      },
      catch: (cause) => new EraseFailed({ account, part, detail: cause instanceof Error ? cause.message : String(cause) }),
    });

  const completed = (account: string, generation: string, selection: ReadonlyArray<Erasable>) =>
    Effect.gen(function* () {
      yield* afterIntent(account);
      yield* handles.retire(account, "Disconnected");
      let removed = 0;
      for (const part of selection) {
        const done = part === "credential" ? yield* options.removeCredential({ purpose: "mirror", account, generation }) : yield* removedFile(account, part, options.fileOf(account, generation, part));
        if (done) removed++;
      }
      yield* fence.erased(account, generation, removed);
      return removed;
    });

  const erase = (account: string, generation: string, selection: ReadonlyArray<Erasable>) =>
    Effect.gen(function* () {
      const known = yield* fence.erasure(account, generation);
      if (known !== undefined && known.removed !== null) return 0;
      const chosen = known?.selection ?? selection;
      yield* fence.intended(account, generation, chosen);
      return yield* completed(account, generation, chosen);
    });

  const recovered = Effect.flatMap(fence.pending, (pending) => Effect.forEach(pending, ({ account, generation, selection }) => completed(account, generation, selection)));

  return { erase, recovered };
};
