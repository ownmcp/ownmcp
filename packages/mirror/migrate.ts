import { rmSync } from "node:fs";
import { Effect } from "effect";
import { keyFor } from "./credential.ts";
import { storeFiles } from "./erase.ts";
import type { Handles } from "./lifetime.ts";
import { exported, searchChecked } from "./snapshot.ts";
import { type Migrations, migrated, open, opened } from "./store.ts";

export type MigrationStep = "copied" | "committed";

export interface MigrationOptions {
  readonly handles: Handles;
  readonly migrations: Migrations;
  readonly fileOf: (account: string, generation: string) => string;
  readonly atRebuild?: (table: string) => Effect.Effect<void>;
  readonly at?: (step: MigrationStep, account: string) => Effect.Effect<void>;
}

export const copyOf = (file: string) => `${file}.migration`;

const removedCopy = (file: string) =>
  Effect.sync(() => {
    for (const part of Object.values(storeFiles(copyOf(file)))) rmSync(part, { force: true });
  });

export const makeMigrator = (options: MigrationOptions) => {
  const at = options.at ?? (() => Effect.void);

  const migrate = (account: string, generation: string) =>
    options.handles.exclusive(account, (release, reopen) =>
      Effect.gen(function* () {
        yield* release;
        const file = options.fileOf(account, generation);
        const key = yield* keyFor({ purpose: "mirror", account, generation }, "retained");
        const store = { path: file, key, identity: account, generation: "retained" as const, migrations: options.migrations, ...(options.atRebuild === undefined ? {} : { atRebuild: options.atRebuild }) };
        yield* removedCopy(file);
        const outcome = yield* Effect.exit(
          Effect.gen(function* () {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const sql = yield* opened(store);
                yield* exported(sql, copyOf(file), key);
                yield* at("copied", account);
                yield* migrated(sql, store.migrations, store.atRebuild);
              }),
            );
            yield* at("committed", account);
            yield* Effect.scoped(Effect.flatMap(open(store), searchChecked));
          }),
        );
        yield* removedCopy(file);
        yield* reopen(generation);
        return yield* outcome;
      }),
    );

  return { migrate };
};
