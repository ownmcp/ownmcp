import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Carrier as Native, Connection as Handle, Statement as Prepared, Value } from "@ownmcp.dev/sqlcipher";
import { Clock, Duration, Effect, Layer, Predicate, Schedule, Schema, type Scope, Semaphore, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { Migrator, SqlClient, type SqlConnection, SqlError, Statement } from "effect/sql";
import { Carrier } from "./carrier.ts";
import type { Slot } from "./slot.ts";
import { cleaningPages, copiedPages, corrupt, isDamagedPage, limits, mostLoggedPages, notADatabase, provingPages, settings, waitedPages } from "./store-settings.ts";
import { makeStoreThread, type StoreThread, type ThreadOptions, within } from "./store-thread.ts";

export const applicationId = 0x6f6d6370;
export const keyBytes = 32;
export const migrationsTable = "effect_sql_migrations";
const statementCacheSize = 200;

export const RefusalReason = Schema.Literals([
  "KeyMissing",
  "KeyMalformed",
  "KeyRejected",
  "Damaged",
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

const suspectFile = (file: string) => `${file}.suspect`;

const suspect = (file: string) => Effect.runSync(Effect.ignore(Effect.try(() => writeFileSync(suspectFile(file), ""))));

export const isSetAside = (name: string) => /\.lost(?:-wal)?$/u.test(name);

export const setAsideIn = (directory: string) => (existsSync(directory) ? readdirSync(directory).filter(isSetAside).map((name) => path.join(directory, name)) : []);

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
  readonly onDamage?: () => void;
  readonly worker?: ThreadOptions["worker"];
  readonly within?: ThreadOptions["within"];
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

export const isDamage = (cause: unknown, depth = 0): boolean => {
  if (depth > 6 || typeof cause !== "object" || cause === null) return false;
  if ("code" in cause && typeof cause.code === "number") return cause.code === corrupt || cause.code === notADatabase;
  return ("reason" in cause && isDamage(cause.reason, depth + 1)) || ("cause" in cause && isDamage(cause.cause, depth + 1));
};

const isEmpty = (file: string) => {
  try {
    const stats = statSync(file, { throwIfNoEntry: false });
    return stats?.isFile() === true && stats.size === 0;
  } catch {
    return false;
  }
};

const pageBytes = 4096;

const isReadable = (file: string) => {
  try {
    const handle = openSync(file, "r");
    try {
      const page = new Uint8Array(pageBytes);
      for (let at = 0; readSync(handle, page, 0, pageBytes, at) > 0; at += pageBytes) continue;
      return true;
    } finally {
      closeSync(handle);
    }
  } catch {
    return false;
  }
};

const sqlError = (operation: string) => (cause: unknown) => new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause, { message: messageOf(cause), operation }) });
const attempt = <A>(operation: string, run: () => A) => Effect.try({ try: run, catch: sqlError(operation) });

const unread = () => sqlError("verify")(new Error("a page of the store cannot be read"));

const knownHistory = (migrations: Migrations) =>
  Object.keys(migrations)
    .flatMap((key) => {
      const [, id, name] = /^(\d+)_(.+)$/u.exec(key) ?? [];
      return id === undefined || name === undefined ? [] : [{ id: Number(id), name }];
    })
    .toSorted((left, right) => left.id - right.id);

const connectionOf = (carrier: Native, handle: Handle, onDamage: () => void) => {
  const attempted = <A>(operation: string, run: () => A) =>
    attempt(operation, () => {
      try {
        return run();
      } catch (cause) {
        if (isDamage(cause)) onDamage();
        throw cause;
      }
    });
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
  const execute = (sql: string, params: ReadonlyArray<unknown>, transformRows: Rows | undefined) => attempted("execute", () => rowsOf(prepared(sql), params, transformRows));
  const connection: SqlConnection.Connection = {
    execute,
    executeRaw: (sql, params) => attempted("executeRaw", () => carrier.run(prepared(sql), params)),
    executeStream: (sql, params, transformRows) => Stream.unwrap(Effect.map(execute(sql, params, transformRows), Stream.fromIterable)),
    executeValues: (sql, params) => attempted("executeValues", () => carrier.values(prepared(sql), params)),
    executeValuesUnprepared: (sql, params) => attempted("executeValuesUnprepared", () => once(sql, (statement) => carrier.values(statement, params))),
    executeUnprepared: (sql, params, transformRows) => attempted("executeUnprepared", () => once(sql, (statement) => rowsOf(statement, params, transformRows))),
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

const connectedOnce = (carrier: Native, options: StoreOptions, key: Uint8Array) =>
  Effect.acquireRelease(
    Effect.retry(Effect.try({
      try: () => connectionOf(carrier, options.generation === "fresh" ? carrier.create(options.path, key) : carrier.openExisting(options.path, key), () => {
        if (options.onDamage === undefined) return;
        suspect(options.path);
        options.onDamage();
      }),
      catch: (cause) => {
        if (isDamage(cause)) {
          if (!isReadable(options.path)) return unread();
          return Predicate.hasProperty(cause, "code") && cause.code === notADatabase ? refused("KeyRejected", "the key does not open the store") : refused("Damaged", messageOf(cause));
        }
        if (Predicate.hasProperty(cause, "operation") && cause.operation === "exists") return refused("StoreExists", messageOf(cause));
        if (Predicate.hasProperty(cause, "code") && cause.code === 14 && options.generation === "retained" && absent(options.path)) return refused("StoreMissing", "the store file is missing");
        return sqlError("open")(cause);
      },
    }), { times: 1, while: (error) => error instanceof StoreRefused && (error.reason === "KeyRejected" || error.reason === "Damaged") }),
    ({ close }) => Effect.sync(close),
  );

const betweenOpenings = 20;

const isHeldByAnother = (error: unknown) => error instanceof SqlError.SqlError && error.reason._tag === "LockTimeoutError";

const acquired = (carrier: Native, options: StoreOptions, key: Uint8Array) =>
  Effect.retry(connectedOnce(carrier, options, key), {
    while: isHeldByAnother,
    schedule: Schedule.spaced(Duration.millis(betweenOpenings)),
    times: Math.ceil((options.within?.opensWithin ?? limits.opensWithin) / betweenOpenings),
  });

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

const told = (reason: RefusalReason) => (cause: unknown) => (isDamage(cause) ? sqlError("verify")(cause) : refused(reason, messageOf(cause)));

const authenticated = ({ values }: Opened, options: StoreOptions) =>
  Effect.gen(function* () {
    const found = yield* Effect.try({
      try: () => ({ application: values("PRAGMA application_id")[0]?.[0], identity: values("SELECT identity FROM ownmcp_store WHERE id = 1")[0]?.[0] }),
      catch: told("IdentityMismatch"),
    });
    if (found.application !== applicationId || found.identity !== options.identity) return yield* refused("IdentityMismatch", "the store belongs to another identity");
    const history = yield* Effect.try({
      try: () => values(`SELECT migration_id, name FROM ${migrationsTable} ORDER BY migration_id`),
      catch: told("UnknownHistory"),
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

const logOf = ({ values }: Opened): Effect.Effect<"moved" | "held" | "refused"> =>
  Effect.catch(
    attempt("verify", () => {
      const [busy, logged, moved] = values("PRAGMA wal_checkpoint(PASSIVE)")[0] ?? [];
      return busy === 0 && logged === moved ? "moved" : "held";
    }),
    (error) => Effect.succeed(isDamage(error) ? "refused" : "held"),
  );

const pagesOf = ({ values }: Opened) =>
  Effect.orElseSucceed(
    attempt("verify", () => {
      const failures = values("PRAGMA cipher_integrity_check").map(([failure]) => String(failure));
      if (failures.length === 0) return "whole" as const;
      return failures.every(isDamagedPage) ? ("damaged" as const) : ("unread" as const);
    }),
    () => "unread" as const,
  );

const damagedPage = refused("Damaged", "the pages of the store do not verify");

const checkCacheKiB = 131_072;

type Look = "sound" | "broken" | "unread";

const looked = ({ values }: Opened) =>
  attempt("verify", (): Look => {
    values(`PRAGMA cache_size = -${checkCacheKiB}`);
    const lines = values("PRAGMA integrity_check").map(([line]) => String(line));
    if (lines.some((line) => /(?:unable|failed) to get (?:the )?page/u.test(line))) return "unread";
    return lines.some((line) => /^\*\*\* in database | index /u.test(line)) ? "broken" : "sound";
  });

const lookWith = (connection: Effect.Effect<Opened, StoreRefused | SqlError.SqlError, Scope.Scope>): Effect.Effect<Look> =>
  Effect.catch(Effect.scoped(Effect.flatMap(connection, looked)), (error) => Effect.succeed(isDamage(error) ? "broken" : "unread"));

const judged = (opened: Opened, look: Effect.Effect<Look>) =>
  Effect.gen(function* () {
    const log = yield* logOf(opened);
    if (log === "held") return yield* unread();
    const pages = log === "refused" ? "whole" : yield* pagesOf(opened);
    if (pages === "damaged") return yield* damagedPage;
    if (pages === "unread") return yield* unread();
    const seen = yield* look;
    if (seen === "broken") return yield* damagedPage;
    if (seen === "unread") return yield* unread();
  });

const proven = (judge: ReturnType<typeof judged>) => <E>(error: E): Effect.Effect<never, E | StoreRefused | SqlError.SqlError> => (isDamage(error) ? Effect.andThen(judge, Effect.fail(unread())) : Effect.fail(error));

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

const betweenTries = 100;
const betweenLooks = 1_000;

const makeLog = ({ values }: Opened, thread: StoreThread, waitedFor: number) => {
  let logged = 0;
  let uncopied = 0;
  let emptying: Promise<unknown> | undefined;
  const look = () => {
    const [, log, copied] = values("PRAGMA wal_checkpoint(NOOP)")[0] ?? [];
    logged = Number(log);
    uncopied = logged - Number(copied);
  };
  const committed = () => {
    look();
    if (thread.isGone() && uncopied > 0 && logged >= mostLoggedPages) values("PRAGMA wal_checkpoint(PASSIVE)");
    if (uncopied >= copiedPages) void thread.copied();
  };
  const emptied = async () => {
    for (let turn = 0; turn < 2; turn += 1) {
      const copy = await thread.copied();
      if (copy._tag !== "Copied") return;
      look();
      if (uncopied === 0) return;
    }
  };
  const emptiedOnce = () => {
    emptying ??= emptied()
      .catch(() => undefined)
      .finally(() => {
        emptying = undefined;
      });
    return emptying;
  };
  const isOver = (pages: number) => uncopied > 0 && logged > (thread.isProving() ? provingPages : pages) && !thread.isGone();
  const whileOver = (pages: number, wait: (signal: AbortSignal) => Promise<unknown>) => Effect.suspend(() => (isOver(pages) ? Effect.promise(wait) : Effect.void));
  const copiedWhole = async (signal: AbortSignal) => {
    while (!signal.aborted && isOver(cleaningPages)) {
      await within(emptiedOnce(), betweenLooks);
      if (isOver(cleaningPages)) await Bun.sleep(betweenTries);
    }
  };
  return { committed: Effect.ignore(attempt("copy", committed)), roomy: whileOver(waitedPages, () => within(emptiedOnce(), waitedFor)), whole: whileOver(cleaningPages, copiedWhole) };
};

const connected = (options: StoreOptions, begin: "BEGIN" | "BEGIN IMMEDIATE" = "BEGIN IMMEDIATE") =>
  Effect.gen(function* () {
    const key = yield* validKey(options.key);
    if (options.generation === "retained" && isEmpty(options.path)) return yield* refused("Damaged", "the store file is empty");
    const carrier = yield* Carrier;
    const opened = yield* acquired(carrier, options, key);
    const look = lookWith(acquired(carrier, { ...options, generation: "retained" }, key));
    const judge = judged(opened, look);
    if (options.generation === "fresh") yield* initialized(opened, options.identity);
    yield* Effect.catch(Effect.andThen(authenticated(opened, options), configured(opened, options.journal ?? "wal")), proven(judge));
    if (options.onDamage !== undefined && existsSync(suspectFile(options.path))) {
      if ((yield* look) !== "sound") yield* judge;
      yield* Effect.ignore(attempt("verify", () => removed([suspectFile(options.path)])));
    }
    const semaphore = yield* Semaphore.make(1);
    const acquirers = SqlClient.makeSqliteAcquirers({ connection: Effect.succeed(opened.connection), semaphore, isTransaction: opened.inTransaction });
    const { path: file, worker, within = {} } = options;
    const thread = yield* Effect.acquireRelease(
      Effect.sync(() => makeStoreThread({ addon: carrier.path, file, key, within, ...(worker === undefined ? {} : { worker }) })),
      ({ close }) => Effect.promise(close),
    );
    const log = begin === "BEGIN IMMEDIATE" && options.journal !== "delete" ? makeLog(opened, thread, within.waitedFor ?? limits.waitedFor) : undefined;
    const client = yield* SqlClient.make({
      ...acquirers,
      ...(log === undefined
        ? {}
        : {
            transactionAcquirer: Effect.andThen(log.roomy, acquirers.transactionAcquirer),
            commit: (connection: SqlConnection.Connection) => Effect.andThen(connection.executeUnprepared("COMMIT", [], undefined), log.committed),
          }),
      driver: "sqlcipher",
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [["db.system.name", "sqlite"]],
      beginTransaction: begin,
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    });
    return { client, judge, thread, whole: log?.whole ?? Effect.void };
  });

export const opened = (options: StoreOptions) => Effect.map(connected(options), ({ client }) => client);

export const readOpened = (options: StoreOptions) =>
  Effect.gen(function* () {
    const { client } = yield* connected(options, "BEGIN");
    yield* client`PRAGMA query_only = ON`;
    return client;
  });

export const openWithThread = (options: StoreOptions) =>
  Effect.flatMap(connected(options), ({ client, judge, thread, whole }) => Effect.as(Effect.catch(migrated(client, options.migrations, options.atRebuild), proven(judge)), { sql: client, thread, whole }));

export const proverOf = (thread: StoreThread) => (slot: Slot) => Effect.promise(() => thread.proven(slot));

export const open = (options: StoreOptions) => Effect.map(openWithThread(options), ({ sql }) => sql);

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

const freeName = (file: string, now: number, turn = 1): string => {
  const name = `${file}.${new Date(now).toISOString().slice(0, 19).replaceAll(":", "-")}Z${turn === 1 ? "" : `-${turn}`}.lost`;
  return existsSync(name) || existsSync(storeFiles(name).wal) ? freeName(file, now, turn + 1) : name;
};

const setAside = (file: string, now: number) => {
  const [from, to] = [storeFiles(file), storeFiles(freeName(file, now))];
  if (existsSync(from.wal)) linkSync(from.wal, to.wal);
  if (!absent(from.store)) renameSync(from.store, to.store);
};

export interface Creation<E> extends Omit<StoreOptions, "generation" | "journal"> {
  readonly prepared?: (sql: SqlClient.SqlClient) => Effect.Effect<void, E>;
  readonly renewing?: boolean;
}

export const create = <E = never>({ path: file, prepared = () => Effect.void, renewing = false, ...options }: Creation<E>) => {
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
        if (!renewing && !absent(file)) return yield* refused("StoreExists", "the path already holds a file");
        const now = yield* Clock.currentTimeMillis;
        yield* attempt("create", () => {
          if (renewing) setAside(file, now);
          removed(sidesOf(file));
          renameSync(partial, file);
          for (const directory of changed) syncedDirectory(directory);
        });
      }),
    () => Effect.ignore(attempt("create", cleared)),
  );
};

export const layer = (options: StoreOptions) => Layer.effect(SqlClient.SqlClient)(open(options)).pipe(Layer.provide(Reactivity.layer));
