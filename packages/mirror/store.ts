import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { Carrier as Native, Connection as Handle, Statement as Prepared, Value } from "@ownmcp/sqlcipher";
import { Effect, Layer, Predicate, Schema, Semaphore, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { Migrator, SqlClient, type SqlConnection, SqlError, Statement } from "effect/sql";
import { Carrier } from "./carrier.ts";

export const applicationId = 0x6f6d6370;
export const keyBytes = 32;
export const migrationsTable = "effect_sql_migrations";
const statementCacheSize = 200;

export const RefusalReason = Schema.Literals([
  "KeyMissing",
  "KeyMalformed",
  "KeyRejected",
  "StoreMissing",
  "StoreExists",
  "IdentityMismatch",
  "FutureSchema",
  "UnknownHistory",
  "PragmaRejected",
]);
export type RefusalReason = typeof RefusalReason.Type;

export class StoreRefused extends Schema.TaggedError<StoreRefused>()("StoreRefused", { reason: RefusalReason, detail: Schema.String }) {}

export const mirrorStore = (account: string) => `the mirror of account ${account}`;

export const storeFiles = (file: string) => ({ store: file, wal: `${file}-wal`, shm: `${file}-shm` });

export const storeBytes = (file: string) => [file, `${file}-wal`].reduce((total, part) => total + (existsSync(part) ? statSync(part).size : 0), 0);

export const allocatedBytes = (file: string) => {
  const stats = statSync(file);
  return process.platform === "win32" ? stats.size : stats.blocks * 512;
};

export const pragmaNumber = (sql: SqlClient.SqlClient, name: "page_size" | "page_count" | "freelist_count" | "max_page_count") =>
  Effect.map(sql.unsafe<Record<string, unknown>>(`PRAGMA ${name}`), ([row]) => Number(Object.values(row ?? {})[0] ?? Number.NaN));

export type Migrations = Readonly<Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>>;

export interface StoreOptions {
  readonly path: string;
  readonly key: Uint8Array | undefined;
  readonly identity: string;
  readonly generation: "fresh" | "retained";
  readonly journal?: "wal" | "delete";
  readonly migrations: Migrations;
  readonly atRebuild?: (table: string) => Effect.Effect<void>;
}

type Rows = <A extends object>(rows: ReadonlyArray<A>) => ReadonlyArray<A>;

const absent = (file: string) => {
  try {
    return lstatSync(file, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
};
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const refused = (reason: RefusalReason, detail: string) => new StoreRefused({ reason, detail });
const sqlError = (operation: string) => (cause: unknown) => new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause, { message: messageOf(cause), operation }) });
const attempt = <A>(operation: string, run: () => A) => Effect.try({ try: run, catch: sqlError(operation) });

const settings = (journal: "wal" | "delete") => [
  { set: `PRAGMA journal_mode = ${journal.toUpperCase()}`, read: "PRAGMA journal_mode", expected: journal },
  { set: "PRAGMA synchronous = FULL", read: "PRAGMA synchronous", expected: 2 },
  { set: "PRAGMA temp_store = MEMORY", read: "PRAGMA temp_store", expected: 2 },
  { set: "PRAGMA secure_delete = ON", read: "PRAGMA secure_delete", expected: 1 },
  ...(process.platform === "darwin" ? [{ set: "PRAGMA fullfsync = ON", read: "PRAGMA fullfsync", expected: 1 }] : []),
];

const knownHistory = (migrations: Migrations) =>
  Object.keys(migrations)
    .flatMap((key) => {
      const [, id, name] = /^(\d+)_(.+)$/u.exec(key) ?? [];
      return id === undefined || name === undefined ? [] : [{ id: Number(id), name }];
    })
    .toSorted((left, right) => left.id - right.id);

const connectionOf = (carrier: Native, handle: Handle) => {
  const cache = new Map<string, Prepared>();
  const prepared = (sql: string) => {
    const known = cache.get(sql);
    if (known !== undefined) return known;
    const [oldest] = cache;
    if (cache.size >= statementCacheSize && oldest !== undefined) {
      cache.delete(oldest[0]);
      carrier.finalize(oldest[1]);
    }
    const statement = carrier.prepare(handle, sql);
    cache.set(sql, statement);
    return statement;
  };
  const once = <A>(sql: string, use: (statement: Prepared) => A) => {
    const statement = carrier.prepare(handle, sql);
    try {
      return use(statement);
    } finally {
      carrier.finalize(statement);
    }
  };
  const rowsOf = (statement: Prepared, params: ReadonlyArray<unknown>, transformRows: Rows | undefined) => {
    const rows = carrier.all(statement, params);
    return transformRows === undefined ? rows : transformRows(rows);
  };
  const execute = (sql: string, params: ReadonlyArray<unknown>, transformRows: Rows | undefined) => attempt("execute", () => rowsOf(prepared(sql), params, transformRows));
  const connection: SqlConnection.Connection = {
    execute,
    executeRaw: (sql, params) => attempt("executeRaw", () => carrier.run(prepared(sql), params)),
    executeStream: (sql, params, transformRows) => Stream.unwrap(Effect.map(execute(sql, params, transformRows), Stream.fromIterable)),
    executeValues: (sql, params) => attempt("executeValues", () => carrier.values(prepared(sql), params)),
    executeValuesUnprepared: (sql, params) => attempt("executeValuesUnprepared", () => once(sql, (statement) => carrier.values(statement, params))),
    executeUnprepared: (sql, params, transformRows) => attempt("executeUnprepared", () => once(sql, (statement) => rowsOf(statement, params, transformRows))),
  };
  const values = (sql: string, params: ReadonlyArray<Value> = []) => once(sql, (statement) => carrier.values(statement, params));
  const close = () => {
    for (const statement of cache.values()) carrier.finalize(statement);
    cache.clear();
    carrier.close(handle);
  };
  return { connection, values, close, inTransaction: () => carrier.inTransaction(handle) };
};

type Opened = ReturnType<typeof connectionOf>;

const validKey = (key: Uint8Array | undefined) => {
  if (key === undefined) return Effect.fail(refused("KeyMissing", "no key was supplied"));
  if (!(key instanceof Uint8Array) || key.length !== keyBytes) return Effect.fail(refused("KeyMalformed", `the key must be ${keyBytes} bytes`));
  return Effect.succeed(key);
};

const acquired = (carrier: Native, options: StoreOptions, key: Uint8Array) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => connectionOf(carrier, options.generation === "fresh" ? carrier.create(options.path, key) : carrier.openExisting(options.path, key)),
      catch: (cause) => {
        if (Predicate.hasProperty(cause, "code") && cause.code === 26) return refused("KeyRejected", "the key does not open the store");
        if (Predicate.hasProperty(cause, "operation") && cause.operation === "exists") return refused("StoreExists", messageOf(cause));
        if (Predicate.hasProperty(cause, "code") && cause.code === 14 && options.generation === "retained" && absent(options.path)) return refused("StoreMissing", "the store file is missing");
        return sqlError("open")(cause);
      },
    }),
    ({ close }) => Effect.sync(close),
  );

const initialized = ({ values, inTransaction }: Opened, identity: string) =>
  attempt("initialize", () => {
    values("BEGIN IMMEDIATE");
    try {
      values(`PRAGMA application_id = ${applicationId}`);
      values("CREATE TABLE ownmcp_store (id INTEGER PRIMARY KEY CHECK (id = 1), identity TEXT NOT NULL)");
      values("INSERT INTO ownmcp_store (id, identity) VALUES (1, ?)", [identity]);
      values(`CREATE TABLE ${migrationsTable} (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL)`);
      values("COMMIT");
    } catch (cause) {
      if (inTransaction()) values("ROLLBACK");
      throw cause;
    }
  });

const authenticated = ({ values }: Opened, options: StoreOptions) =>
  Effect.gen(function* () {
    const found = yield* Effect.try({
      try: () => ({ application: values("PRAGMA application_id")[0]?.[0], identity: values("SELECT identity FROM ownmcp_store WHERE id = 1")[0]?.[0] }),
      catch: (cause) => refused("IdentityMismatch", messageOf(cause)),
    });
    if (found.application !== applicationId || found.identity !== options.identity) return yield* refused("IdentityMismatch", "the store belongs to another identity");
    const history = yield* Effect.try({
      try: () => values(`SELECT migration_id, name FROM ${migrationsTable} ORDER BY migration_id`),
      catch: (cause) => refused("UnknownHistory", messageOf(cause)),
    });
    const known = knownHistory(options.migrations);
    const latest = known.at(-1)?.id ?? 0;
    for (const [index, [id, name]] of history.entries()) {
      if (typeof id === "number" && id > latest) return yield* refused("FutureSchema", `migration ${id} is newer than ${latest}`);
      if (known[index]?.id !== id || known[index]?.name !== name) return yield* refused("UnknownHistory", `migration ${String(id)} is not a known migration`);
    }
  });

const configured = ({ values }: Opened, journal: "wal" | "delete") =>
  Effect.forEach(settings(journal), ({ set, read, expected }) =>
    Effect.gen(function* () {
      const actual = yield* attempt("configure", () => {
        values(set);
        return values(read)[0]?.[0];
      });
      if (actual !== expected) return yield* refused("PragmaRejected", `${read} reads ${String(actual)}, expected ${expected}`);
    }),
  );

export const pendingOf = (sql: SqlClient.SqlClient, migrations: Migrations) =>
  Effect.map(sql<{ readonly applied: number }>`SELECT count(*) AS applied FROM ${sql(migrationsTable)}`, ([row]) => knownHistory(migrations).length - (row?.applied ?? 0));

const searchTables = (sql: SqlClient.SqlClient) =>
  Effect.map(sql<{ readonly name: string; readonly sql: string }>`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%USING fts5%'`, (rows) => new Map(rows.map((row) => [row.name, row.sql])));

export const migrated = (sql: SqlClient.SqlClient, migrations: Migrations, atRebuild: (table: string) => Effect.Effect<void> = () => Effect.void) =>
  sql
    .withTransaction(
      Effect.gen(function* () {
        const before = yield* searchTables(sql);
        yield* Migrator.make({})({ loader: Migrator.fromRecord(migrations), table: migrationsTable });
        for (const [name, definition] of yield* searchTables(sql)) {
          const known = before.get(name);
          if (known === undefined || known === definition) continue;
          yield* sql.unsafe(`INSERT INTO "${name}" ("${name}") VALUES ('rebuild')`);
          yield* atRebuild(name);
          yield* sql.unsafe(`INSERT INTO "${name}" ("${name}", rank) VALUES ('integrity-check', 1)`);
        }
      }),
    )
    .pipe(Effect.provideService(SqlClient.SqlClient, sql));

export const opened = (options: StoreOptions) =>
  Effect.gen(function* () {
    const key = yield* validKey(options.key);
    const carrier = yield* Carrier;
    const opened = yield* acquired(carrier, options, key);
    if (options.generation === "fresh") yield* initialized(opened, options.identity);
    yield* authenticated(opened, options);
    yield* configured(opened, options.journal ?? "wal");
    const semaphore = yield* Semaphore.make(1);
    const acquirers = SqlClient.makeSqliteAcquirers({ connection: Effect.succeed(opened.connection), semaphore, isTransaction: opened.inTransaction });
    const client = yield* SqlClient.make({
      ...acquirers,
      driver: "sqlcipher",
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [["db.system.name", "sqlite"]],
      beginTransaction: "BEGIN IMMEDIATE",
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    });
    return client;
  });

export const open = (options: StoreOptions) => Effect.tap(opened(options), (client) => migrated(client, options.migrations, options.atRebuild));

export const syncedDirectory = (directory: string) => {
  if (process.platform === "win32") return;
  const handle = openSync(directory, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
};

const changedBy = (directory: string): ReadonlyArray<string> => (existsSync(directory) || path.dirname(directory) === directory ? [directory] : [directory, ...changedBy(path.dirname(directory))]);

const sidesOf = (file: string) => [`${file}-wal`, `${file}-shm`, `${file}-journal`];

export const partialFiles = (file: string) => [`${file}.partial`, ...sidesOf(`${file}.partial`)];

const removed = (files: ReadonlyArray<string>) => {
  for (const file of files) rmSync(file, { force: true });
};

export interface Creation extends Omit<StoreOptions, "generation" | "journal"> {
  readonly prepared?: (sql: SqlClient.SqlClient) => Effect.Effect<void, SqlError.SqlError>;
  readonly keptLog?: string;
}

export const create = ({ path: file, prepared = () => Effect.void, keptLog, ...options }: Creation) => {
  const partial = `${file}.partial`;
  const cleared = () => removed(partialFiles(file));
  return Effect.acquireUseRelease(
    attempt("create", () => {
      const changed = changedBy(path.dirname(file));
      mkdirSync(path.dirname(file), { recursive: true });
      cleared();
      return changed;
    }),
    (changed) =>
      Effect.gen(function* () {
        yield* Effect.scoped(open({ ...options, path: partial, generation: "fresh", journal: "delete" }).pipe(Effect.flatMap(prepared)));
        if (!absent(file)) return yield* refused("StoreExists", "the path already holds a file");
        yield* attempt("create", () => {
          if (keptLog !== undefined && existsSync(storeFiles(file).wal)) renameSync(storeFiles(file).wal, keptLog);
          removed(sidesOf(file));
          renameSync(partial, file);
          for (const directory of changed) syncedDirectory(directory);
        });
      }),
    () => Effect.ignore(attempt("create", cleared)),
  );
};

export const layer = (options: StoreOptions) => Layer.effect(SqlClient.SqlClient)(open(options)).pipe(Layer.provide(Reactivity.layer));
