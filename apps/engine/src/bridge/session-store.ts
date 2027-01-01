import { existsSync, readdirSync } from "node:fs";
import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import { type HeldState, migrationPath, type StateFormats, type StateVersion } from "@ownmcp.dev/bridge-sdk/state-format";
import { Credentials, keyFor, storeStateOf } from "@ownmcp.dev/mirror/credential";
import { type ErasedScope, ClassHeld, heldBy } from "@ownmcp.dev/mirror/erase";
import type { Fence } from "@ownmcp.dev/mirror/fence";
import { StoreLocked } from "@ownmcp.dev/mirror/gate";
import type { Handles } from "@ownmcp.dev/mirror/lifetime";
import { mirrorMigrations } from "@ownmcp.dev/mirror/mirror";
import { opened as openedStore, StoreRefused } from "@ownmcp.dev/mirror/store";
import { type Cause, type Context, Deferred, Effect, Exit, Result } from "effect";
import type { SqlClient } from "effect/sql";
import type { JournalServices } from "../daemon.ts";
import type { mirrorLayout } from "../mirror-layout.ts";
import { limits } from "./limits.ts";
import { SessionClosed, type SessionKeeper, type SignedSession } from "./session.ts";

export type SavedSession = { readonly borrow: Handles["borrow"]; readonly account: string; readonly folder: string; readonly site?: SiteAddress; readonly formats: StateFormats };

type Sql = SqlClient.SqlClient;

type Head = { readonly format: number | null; readonly site: string | null; readonly folder: string | null; readonly keys: number; readonly bytes: number };

const headOf = (sql: Sql) =>
  Effect.map(
    sql<Head>`SELECT max(CASE kind WHEN 'format' THEN value END) AS format, max(CASE kind WHEN 'site' THEN value END) AS site, max(CASE kind WHEN 'folder' THEN value END) AS folder, count(CASE kind WHEN 'key' THEN 1 END) AS keys, coalesce(sum(CASE kind WHEN 'key' THEN length(CAST(name AS BLOB)) + length(value) END), 0) AS bytes FROM bridge_session`,
    ([head]): Head => head ?? { format: null, site: null, folder: null, keys: 0, bytes: 0 },
  );

const put = (sql: Sql, kind: "format" | "site" | "folder" | "key", name: string, value: number | string | Uint8Array) =>
  sql`INSERT INTO bridge_session (kind, name, value) VALUES (${kind}, ${name}, ${value}) ON CONFLICT (kind, name) DO UPDATE SET value = excluded.value`;

const closedBy = (cause: Cause.Cause<unknown>) => {
  const isLocked = storeStateOf(Exit.failCause(cause), true) === "locked";
  return new SessionClosed({ health: { state: isLocked ? "locked" : "disconnected" } });
};

const unsaved = Effect.die(new Error("The saved session of the account could not be used."));

const placed = (sql: Sql, format: StateVersion, site: string, folder: string) => Effect.andThen(Effect.andThen(put(sql, "format", "", format), put(sql, "site", "", site)), put(sql, "folder", "", folder));

const stored = (sql: Sql, values: HeldState) => Effect.forEach(values, ([name, value]) => put(sql, "key", name, value), { discard: true });

export const sessionWritten = (borrow: SavedSession["borrow"], account: string, { format, site = "", folder, held }: SignedSession) =>
  borrow(account, ({ sql }) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM bridge_session`;
        yield* placed(sql, format, site, folder);
        yield* stored(sql, held);
      }),
    ),
  );

export const savedKeeper = ({ borrow, account, folder, site = "", formats }: SavedSession): SessionKeeper => {
  const inStore = <A, E>(use: (sql: Sql) => Effect.Effect<A, E>) => borrow(account, ({ sql }) => use(sql));

  const used = <A, E>(use: (sql: Sql) => Effect.Effect<A, E>) =>
    Effect.catch(inStore(use), (error): Effect.Effect<never, WriterRetired> => (error instanceof WriterRetired ? Effect.fail(error) : unsaved));

  const heldOpen = Effect.gen(function* () {
    const open = yield* Deferred.make<void, SessionClosed>();
    const holding = inStore(() => Effect.andThen(Deferred.succeed(open, undefined), Effect.never));
    yield* Effect.forkScoped(Effect.catchCause(holding, (cause) => Deferred.fail(open, closedBy(cause))));
    yield* Deferred.await(open);
  });

  const committed = (format: StateVersion, isCurrent: () => boolean, change: (sql: Sql, head: Head) => Effect.Effect<void, unknown>) =>
    used((sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* change(sql, yield* headOf(sql));
          yield* placed(sql, format, site, folder);
          if ((yield* headOf(sql)).bytes > limits.sessionBytes) return yield* unsaved;
          if (!isCurrent()) return yield* new WriterRetired();
        }),
      ),
    );

  return {
    opened: Effect.gen(function* () {
      yield* heldOpen;
      const { format, site: savedAt, folder: savedBeside, keys } = yield* Effect.catchCause(inStore(headOf), (cause) => Effect.fail(closedBy(cause)));
      if (keys === 0) return [];
      const steps = migrationPath(formats, format ?? 0);
      if (Result.isFailure(steps)) return yield* new SessionClosed({ health: { state: "incompatible", symptom: `unknown_session_format: found ${format ?? "none"}, supported ${formats.reads.join(", ")}` } });
      if (savedAt !== site) return yield* new SessionClosed({ health: { state: "signed_out", symptom: "session_of_another_site" } });
      if (savedBeside !== folder) return yield* new SessionClosed({ health: { state: "signed_out", symptom: "session_of_another_folder" } });
      return steps.success;
    }),
    read: (keys) =>
      used((sql) =>
        Effect.map(
          sql<{ readonly name: string; readonly value: Uint8Array }>`SELECT name, value FROM bridge_session WHERE kind = 'key' AND name IN (SELECT value FROM json_each(${JSON.stringify(keys)})) AND EXISTS (SELECT 1 FROM bridge_session WHERE kind = 'site' AND value = ${site})`,
          (rows) => new Map(rows.map(({ name, value }) => [name, value])),
        ),
      ),
    names: (prefix) =>
      used((sql) =>
        Effect.map(sql<{ readonly name: string }>`SELECT name FROM bridge_session WHERE kind = 'key' AND EXISTS (SELECT 1 FROM bridge_session WHERE kind = 'site' AND value = ${site}) ORDER BY name`, (rows) =>
          rows.map(({ name }) => name).filter((name) => name.startsWith(prefix)),
        ),
      ),
    save: ({ set, remove }, isCurrent) =>
      committed(formats.writes, isCurrent, (sql, { format, site: savedAt, folder: savedBeside, keys }) =>
        Effect.gen(function* () {
          if (keys > 0 && (format !== formats.writes || savedAt !== site || savedBeside !== folder)) return yield* new WriterRetired();
          yield* sql`DELETE FROM bridge_session WHERE kind = 'key' AND name IN (SELECT value FROM json_each(${JSON.stringify(remove)}))`;
          yield* stored(sql, set);
        }),
      ),
    replace: (steps, next, isCurrent) => {
      const [first, last] = [steps[0], steps.at(-1)];
      if (first === undefined || last === undefined || next.size === 0) return unsaved;
      return committed(last.to, isCurrent, (sql, { format, site: savedAt, folder: savedBeside }) =>
        Effect.gen(function* () {
          if (format !== first.from || savedAt !== site || savedBeside !== folder) return yield* new WriterRetired();
          yield* sql`DELETE FROM bridge_session WHERE kind = 'key'`;
          yield* stored(sql, next);
        }),
      );
    },
  };
};

const heldKey = (error: StoreLocked | StoreRefused) => new ClassHeld({ cause: error instanceof StoreLocked && error.cause !== "Malformed" ? "locked" : "fileError" });

export const sessionEraser = ({ directoryOf, fileOf }: Pick<ReturnType<typeof mirrorLayout>, "directoryOf" | "fileOf">, fence: Fence, services: Context.Context<JournalServices>) => {
  const storesOf = (account: string) =>
    Effect.map(Effect.orDie(Effect.all([fence.removals, fence.lifetimes])), ([removals, lifetimes]) => [
      account,
      ...removals.flatMap(({ account: owner, store }) => (owner === account && store !== null && !lifetimes.some((held) => held.account === store) ? [store] : [])),
    ]);

  const filesOf = (store: string) =>
    Effect.try({
      try: () =>
        existsSync(directoryOf(store))
          ? readdirSync(directoryOf(store), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() && existsSync(fileOf(store, entry.name)) ? [{ store, generation: entry.name, file: fileOf(store, entry.name) }] : []))
          : [],
      catch: heldBy,
    });

  const inFile = ({ store, generation, file }: { readonly store: string; readonly generation: string; readonly file: string }, use: (sql: Sql) => Effect.Effect<number, unknown>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { keyring } = yield* Credentials;
        if ((yield* keyring)._tag !== "Ready") return yield* new ClassHeld({ cause: "locked" });
        const looked = yield* Effect.result(keyFor({ purpose: "mirror", account: store, generation }, "retained"));
        if (Result.isFailure(looked)) return looked.failure instanceof StoreRefused && looked.failure.reason === "KeyMissing" ? 0 : yield* heldKey(looked.failure);
        const sql = yield* Effect.mapError(openedStore({ path: file, key: looked.success, identity: store, generation: "retained", migrations: mirrorMigrations }), heldBy);
        const tables = yield* Effect.mapError(sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bridge_session'`, heldBy);
        return tables.length === 0 ? 0 : yield* Effect.mapError(use(sql), (error) => (error instanceof ClassHeld ? error : heldBy(error)));
      }),
    );

  const inEach = (account: string, use: (sql: Sql) => Effect.Effect<number, unknown>) =>
    Effect.gen(function* () {
      const files = (yield* Effect.forEach(yield* storesOf(account), filesOf)).flat();
      const counts = yield* Effect.forEach(files, (file) => Effect.result(inFile(file, use)));
      return (yield* Effect.fromResult(Result.all(counts))).reduce((sum, count) => sum + count, 0);
    }).pipe(Effect.provideContext(services));

  const emptied = (sql: Sql) =>
    Effect.gen(function* () {
      const { keys } = yield* headOf(sql);
      yield* sql`DELETE FROM bridge_session`;
      const [log] = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
      return log?.busy === 0 ? keys : yield* new ClassHeld({ cause: "inUse" });
    });

  return {
    erase: ({ account }: Pick<ErasedScope, "account">) => inEach(account, emptied),
    present: ({ account }: Pick<ErasedScope, "account">) => Effect.map(inEach(account, (sql) => Effect.map(headOf(sql), ({ keys }) => keys)), (keys) => keys > 0),
  };
};
