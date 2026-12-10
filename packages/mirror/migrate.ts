import { renameSync, rmSync } from "node:fs";
import { Effect, Exit } from "effect";
import { keyFor } from "./credential.ts";
import type { Handles } from "./lifetime.ts";
import type { Growth } from "./storage-authority.ts";
import { exported, searchChecked } from "./snapshot.ts";
import { allocatedBytes, type Migrations, migrated, mirrorStore, open, opened, pendingOf, storeBytes, storeFiles } from "./store.ts";

export type MigrationStep = "partial" | "copied" | "committed";

export interface MigrationOptions {
  readonly handles: Handles;
  readonly migrations: Migrations;
  readonly fileOf: (account: string, generation: string) => string;
  readonly growth: Growth;
  readonly atRebuild?: (table: string) => Effect.Effect<void>;
  readonly at?: (step: MigrationStep, account: string) => Effect.Effect<void>;
}

export const copyOf = (file: string) => `${file}.migration`;
export const partialOf = (file: string) => `${copyOf(file)}.partial`;
const partialFiles = (file: string) => [...Object.values(storeFiles(partialOf(file))), `${partialOf(file)}-journal`];
export const copyFiles = (file: string) => [...Object.values(storeFiles(copyOf(file))), ...partialFiles(file)];

const removed = (files: ReadonlyArray<string>) =>
  Effect.sync(() => {
    for (const file of files) rmSync(file, { force: true });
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
        yield* removed(partialFiles(file));
        const outcome = yield* Effect.exit(
          Effect.gen(function* () {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const sql = yield* opened(store);
                if ((yield* pendingOf(sql, store.migrations)) === 0) return;
                const pool = options.growth.poolOf(file);
                const reservation = yield* options.growth.reserve({ operation: "migration", purpose: "observation", peak: [{ pool, bytes: 2 * storeBytes(file) }] });
                yield* options.growth.exhausted(mirrorStore(account), sql, partialOf(file))(exported(sql, partialOf(file), key));
                yield* Effect.orDie(reservation.grew(pool, allocatedBytes(partialOf(file))));
                const { wal, shm } = storeFiles(copyOf(file));
                yield* removed([wal, shm]);
                yield* at("partial", account);
                yield* Effect.sync(() => renameSync(partialOf(file), copyOf(file)));
                yield* at("copied", account);
                yield* migrated(sql, store.migrations, store.atRebuild);
              }),
            );
            yield* at("committed", account);
            yield* Effect.scoped(Effect.flatMap(open(store), searchChecked));
          }),
        );
        if (Exit.isSuccess(outcome)) yield* removed(copyFiles(file));
        yield* reopen(generation);
        return yield* outcome;
      }),
    );

  return { migrate };
};
