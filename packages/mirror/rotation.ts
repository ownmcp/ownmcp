import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { Effect, Exit, Redacted, Schema } from "effect";
import { type CredentialRef, Credentials, keyFor } from "./credential.ts";
import type { Fence } from "./fence.ts";
import { type Handles, StoreErased, type StoreRetired } from "./lifetime.ts";
import { copyFiles } from "./migrate.ts";
import type { Growth } from "./storage-authority.ts";
import { digestOf, engineOf, exported, searchChecked } from "./snapshot.ts";
import { allocatedBytes, keyBytes, type Migrations, mirrorStore, open, storeBytes, storeFiles, syncedDirectory } from "./store.ts";

export class RotationFailed extends Schema.TaggedError<RotationFailed>()("RotationFailed", { account: Schema.String, step: Schema.String, detail: Schema.String }) {}

export const Selector = Schema.Struct({ generation: Schema.String, file: Schema.String });
export type Selector = typeof Selector.Type;
const selectorJson = Schema.fromJsonString(Selector);
const decodeSelector = Schema.decodeUnknownSync(selectorJson);
const encodeSelector = Schema.encodeSync(selectorJson);

export const selectorName = "selector.json";

export const selected = (directory: string) =>
  Effect.sync(() => {
    const file = path.join(directory, selectorName);
    return lstatSync(file, { throwIfNoEntry: false }) === undefined ? undefined : decodeSelector(readFileSync(file, "utf8"));
  });

const synced = (file: string, write: (handle: number) => void) => {
  const handle = openSync(file, "w", 0o600);
  try {
    write(handle);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
};

export const stagedSelectorName = `${selectorName}.staged`;

const renamed = (directory: string, selector: Selector) =>
  Effect.sync(() => {
    const staged = path.join(directory, stagedSelectorName);
    synced(staged, (handle) => writeSync(handle, encodeSelector(selector)));
    renameSync(staged, path.join(directory, selectorName));
  });

const durable = (account: string, directory: string) =>
  Effect.try({ try: () => syncedDirectory(directory), catch: (cause) => new RotationFailed({ account, step: "published", detail: cause instanceof Error ? cause.message : String(cause) }) });

export const published = (directory: string, selector: Selector) => Effect.andThen(renamed(directory, selector), Effect.sync(() => syncedDirectory(directory)));

export type RotationStep = "credential" | "exported" | "reopened" | "verified" | "renamed" | "published" | "removed";

export interface RotationOptions {
  readonly handles: Handles;
  readonly fence: Fence;
  readonly migrations: Migrations;
  readonly directoryOf: (account: string) => string;
  readonly fileOf: (account: string, generation: string) => string;
  readonly growth: Growth;
  readonly removeCredential: (ref: CredentialRef) => Effect.Effect<boolean>;
  readonly at?: (step: RotationStep, account: string) => Effect.Effect<void>;
}

const sameBytes = (left: Uint8Array, right: Uint8Array) => Buffer.from(left).equals(Buffer.from(right));

export const makeRotator = (options: RotationOptions) => {
  const { handles, fence } = options;
  const at = options.at ?? (() => Effect.void);
  const refOf = (account: string, generation: string): CredentialRef => ({ purpose: "mirror", account, generation });
  const storeOf = (account: string, generation: string, key: Uint8Array) => ({ path: options.fileOf(account, generation), key, identity: account, generation: "retained" as const, migrations: options.migrations });

  const removedPair = (account: string, generation: string) =>
    Effect.gen(function* () {
      yield* Effect.sync(() => {
        for (const file of [...Object.values(storeFiles(options.fileOf(account, generation))), ...copyFiles(options.fileOf(account, generation))]) rmSync(file, { force: true });
      });
      yield* options.removeCredential(refOf(account, generation));
    });

  const settled = (account: string, source: string, target: string, reopen: (generation: string) => Effect.Effect<void, StoreRetired | StoreErased>) =>
    Effect.gen(function* () {
      const selector = yield* selected(options.directoryOf(account));
      if (selector !== undefined) yield* durable(account, options.directoryOf(account));
      const current = selector?.generation ?? source;
      yield* removedPair(account, current === target ? source : target);
      yield* at("removed", account);
      yield* reopen(current);
      yield* Effect.orDie(fence.rotated(account));
      return current;
    });

  const steps = (account: string, source: string, target: string) =>
    Effect.gen(function* () {
      const sourceFile = options.fileOf(account, source);
      const pool = options.growth.poolOf(sourceFile);
      const reservation = yield* options.growth.reserve({ operation: "rotation", purpose: "observation", peak: [{ pool, bytes: 2 * storeBytes(sourceFile) }] });
      const credentials = yield* Credentials;
      const key = crypto.getRandomValues(new Uint8Array(keyBytes));
      yield* credentials.create(refOf(account, target), key);
      const readBack = yield* credentials.lookup(refOf(account, target));
      if (readBack._tag !== "Found" || !sameBytes(Redacted.value(readBack.key), key)) return yield* new RotationFailed({ account, step: "credential", detail: "the new credential does not read back" });
      yield* at("credential", account);
      const before = yield* Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* open(storeOf(account, source, yield* keyFor(refOf(account, source), "retained")));
          const state = { digest: yield* digestOf(sql), engine: yield* engineOf(sql) };
          yield* options.growth.exhausted(mirrorStore(account), sql, options.fileOf(account, target))(exported(sql, options.fileOf(account, target), key));
          return state;
        }),
      );
      yield* Effect.orDie(reservation.grew(pool, allocatedBytes(options.fileOf(account, target))));
      yield* at("exported", account);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* open(storeOf(account, target, key));
          yield* at("reopened", account);
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          const digest = yield* digestOf(sql);
          const engine = yield* engineOf(sql);
          yield* searchChecked(sql);
          if (digest !== before.digest || engine.cipher !== before.engine.cipher || engine.sqlite !== before.engine.sqlite) return yield* new RotationFailed({ account, step: "verify", detail: "the new store differs from the old store" });
        }),
      );
      yield* at("verified", account);
      yield* renamed(options.directoryOf(account), { generation: target, file: path.relative(options.directoryOf(account), options.fileOf(account, target)) });
      yield* at("renamed", account);
      yield* durable(account, options.directoryOf(account));
      yield* at("published", account);
    });

  const erased = (account: string, source: string) =>
    Effect.orDie(Effect.map(Effect.all([fence.erasing(account), fence.lifetimes]), ([erasing, rows]) => erasing || !rows.some((row) => row.account === account && row.generation === source)));

  const rotate = (account: string, source: string, target: string) =>
    handles.exclusive(account, (release, _reopen, settle) =>
      Effect.gen(function* () {
        if (yield* erased(account, source)) return yield* new StoreErased({ account, generation: source });
        yield* release;
        yield* Effect.orDie(fence.rotating(account, source, target));
        const outcome = yield* Effect.exit(Effect.scoped(steps(account, source, target)));
        yield* settled(account, source, target, settle);
        return yield* Exit.map(outcome, () => target);
      }),
    );

  const recovered = Effect.gen(function* () {
    const exits = yield* Effect.forEach(yield* Effect.orDie(fence.rotations), ({ account, source, target }) =>
      Effect.exit(
        handles.exclusive(account, (release, _reopen, settle) =>
          Effect.gen(function* () {
            yield* release;
            return yield* settled(account, source, target, settle);
          }),
        ),
      ),
    );
    const failed = exits.find(Exit.isFailure);
    if (failed !== undefined) return yield* failed;
    return exits.flatMap((exit) => (Exit.isSuccess(exit) ? [exit.value] : []));
  });

  return { rotate, recovered };
};
