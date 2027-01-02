import { closeSync, openSync, rmSync, writeSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, type Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { addonFile } from "@ownmcp.dev/sqlcipher/build";
import { removeOnceReleased } from "../../browser/test/removal.ts";
import { Carrier, carrierAt } from "../carrier.ts";
import { type Growth, growthOf, makeAuthority, volumePool } from "../storage-authority.ts";
import { type Migrations, open, type StoreOptions } from "../store.ts";

const override = process.env["OWNMCP_TEST_ADDON"];

export const carrier = Effect.runSync(carrierAt(override ?? addonFile()));

if (override !== undefined) process.stderr.write(`mirror carrier ${carrier.path}\n`);

export const keyOf = (seed: number) => new Uint8Array(32).map((_, index) => (seed * 31 + index * 7) & 0xff);

export const migrations: Migrations = {
  "1_messages": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE messages (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;
    yield* sql`CREATE VIRTUAL TABLE search USING fts5(body, tokenize='trigram')`;
  }),
};

export const optionsOf = (file: string, overrides: Partial<StoreOptions> = {}): StoreOptions => ({
  path: file,
  key: keyOf(1),
  identity: "account-a",
  generation: "retained",
  migrations,
  ...overrides,
});

export const write = (body: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO messages (body) VALUES (${body})`;
    yield* sql`INSERT INTO search (rowid, body) VALUES (last_insert_rowid(), ${body})`;
  });

export const writtenLarge = (turn: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(Effect.andThen(sql`INSERT INTO messages (body) VALUES (${`${turn} ${"x".repeat(400_000)}`})`, sql`INSERT INTO search (rowid, body) VALUES (last_insert_rowid(), ${`turn ${turn}`})`));
  });

export const bodies = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly body: string }>`SELECT body FROM messages ORDER BY id`;
  return rows.map(({ body }) => body);
});

export const hits = (term: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: number }>`SELECT rowid AS id FROM search WHERE search MATCH ${term} ORDER BY rowid`;
    return rows.map(({ id }) => id);
  });

export const tempStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly temp_store: number }>`PRAGMA temp_store`;
  return rows[0]?.temp_store;
});

export const withStore = <A, E>(options: StoreOptions, use: Effect.Effect<A, E, SqlClient.SqlClient | Carrier | Reactivity.Reactivity | Scope.Scope>) =>
  Effect.runPromise(
    Effect.flatMap(open(options), (client) => Effect.provideService(use, SqlClient.SqlClient, client)).pipe(Effect.scoped, Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)),
  );

export const refusalOf = (options: StoreOptions) => Effect.runPromise(open(options).pipe(Effect.flip, Effect.scoped, Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)));

const releaseMs = 30_000;

export const removed = (directory: string) => removeOnceReleased(directory, releaseMs);

export const scratch = async <A>(use: (directory: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-mirror-test-"));
  try {
    return await use(directory);
  } finally {
    await removed(directory);
  }
};

export const hashes = async (directory: string) =>
  Object.fromEntries(
    await Promise.all(
      (await readdir(directory)).toSorted().map(async (name) => [name, createHash("sha256").update(await readFile(path.join(directory, name))).digest("hex")] as const),
    ),
  );

export const fixedGrowth = (directories: ReadonlyArray<string>, available: number) =>
  Effect.map(makeAuthority({ pools: directories.map(volumePool), sample: () => Effect.succeed(available), recovered: Effect.succeed({ obligations: [], staged: [] }) }), growthOf);

export const fullVolume = process.env["OWNMCP_TEST_FULL_VOLUME"];

export const quotaVolume = process.env["OWNMCP_TEST_QUOTA_VOLUME"];

export const limitedVolumes = [
  ["volume", fullVolume],
  ["quota", quotaVolume],
] as const;

export const onVolume = async <A>(base: string | undefined, use: (directory: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(base ?? tmpdir(), "limited-"));
  try {
    return await use(directory);
  } finally {
    await removed(directory);
  }
};

const filled = (directory: string) => {
  const file = path.join(directory, "filler");
  const handle = openSync(file, "w");
  try {
    for (const size of [1 << 16, 1 << 12, 1 << 9, 1]) {
      const chunk = new Uint8Array(size);
      let room = true;
      while (room) {
        try {
          writeSync(handle, chunk);
        } catch {
          room = false;
        }
      }
    }
  } finally {
    closeSync(handle);
  }
  return file;
};

export const fillingGrowth = (growth: Growth, directory: string): Growth => ({
  ...growth,
  reserve: (request) => Effect.tap(growth.reserve(request), () => Effect.acquireRelease(Effect.sync(() => filled(directory)), (file) => Effect.sync(() => rmSync(file, { force: true })))),
});
