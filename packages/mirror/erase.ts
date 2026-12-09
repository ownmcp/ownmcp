import { existsSync, rmSync } from "node:fs";
import { Effect, Schema } from "effect";
import type { CredentialRef } from "./credential.ts";
import type { Erasable, Erasure, Fence } from "./fence.ts";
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

  const completed = ({ account, generation, selection }: Erasure, release: Effect.Effect<void>) =>
    Effect.gen(function* () {
      yield* afterIntent(account);
      yield* release;
      let removed = 0;
      for (const part of selection) {
        const done = part === "credential" ? yield* options.removeCredential({ purpose: "mirror", account, generation }) : yield* removedFile(account, part, options.fileOf(account, generation, part));
        if (done) removed++;
      }
      yield* fence.erased(account, generation, removed);
      return removed;
    });

  const erase = (account: string, generation: string, selection: ReadonlyArray<Erasable>) =>
    handles.exclusive(account, (release) => Effect.flatMap(fence.intended(account, generation, selection), (durable) => (durable.removed === null ? completed(durable, release) : Effect.succeed(0))));

  const recovered = Effect.flatMap(fence.pending, (pending) =>
    Effect.forEach(pending, ({ account, generation }) =>
      handles.exclusive(account, (release) => Effect.flatMap(fence.erasure(account, generation), (durable) => (durable !== undefined && durable.removed === null ? completed(durable, release) : Effect.succeed(0)))),
    ),
  );

  return { erase, recovered };
};
