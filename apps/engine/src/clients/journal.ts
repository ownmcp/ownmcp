import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { fullOf } from "@ownmcp.dev/mirror/storage-authority";
import { Effect, type Scope } from "effect";
import { system } from "../system.ts";
import { daclOf, othersIn } from "../windows/acl.ts";
import { recordName, refusalOf, refused } from "./installation.ts";

export type Target = { readonly osUser: string; readonly scope: "personal"; readonly path: string; readonly alias: string };

export type Kind = "connect" | "undo";

export type Phase = "intent" | "staged" | "removed" | "applied" | "undone" | "unresolved" | "settled";

export type Terminal = Extract<Phase, "applied" | "undone" | "unresolved" | "settled">;

export type Planned = Target & {
  readonly kind: Kind;
  readonly program: string;
  readonly installation: string;
  readonly fingerprint: string;
  readonly target: string;
  readonly receipt: string | undefined;
  readonly undoWanted?: UndoWanted;
};

export type Operation = Omit<Planned, "undoWanted"> & { readonly id: string; readonly phase: Phase; readonly outcome: string | undefined; readonly generation: string | undefined };

export type ReceiptState = "applied" | "removed" | "absent";

export type Receipt = Target & {
  readonly id: string;
  readonly program: string;
  readonly installation: string;
  readonly fingerprint: string;
  readonly target: string;
  readonly generation: string;
  readonly state: ReceiptState;
};

export type Finish = {
  readonly phase: Terminal;
  readonly outcome: string;
  readonly generation?: string;
  readonly receipt?: Receipt;
  readonly receiptState?: { readonly id: string; readonly state: ReceiptState };
};

const undoWanted = "undo_wanted";

export type UndoWanted = { readonly onlyOn: ReadonlyArray<string> | undefined };

const outcomeOf = ({ onlyOn }: UndoWanted) => (onlyOn === undefined ? undoWanted : `${undoWanted}:${onlyOn.join(",")}`);

const both = (one: UndoWanted | undefined, other: UndoWanted): UndoWanted =>
  one === undefined ? other : { onlyOn: one.onlyOn === undefined || other.onlyOn === undefined ? undefined : [...new Set([...one.onlyOn, ...other.onlyOn])] };

export const undoWantedIn = (outcome: string | undefined): UndoWanted | undefined => {
  const [name, profiles] = outcome?.split(":") ?? [];
  return name === undoWanted ? { onlyOn: profiles?.split(",") } : undefined;
};

export type Journal = {
  readonly claim: (planned: Planned) => Effect.Effect<string, CatalogError>;
  readonly advance: (id: string, phase: "staged" | "removed", generation: string) => Effect.Effect<void, CatalogError>;
  readonly finish: (id: string, finish: Finish) => Effect.Effect<void, CatalogError>;
  readonly wantUndone: (id: string, wanted: UndoWanted) => Effect.Effect<void, CatalogError>;
  readonly open: Effect.Effect<ReadonlyArray<Operation>, CatalogError>;
  readonly latestReceipt: (osUser: string, programs: ReadonlyArray<string>, alias: string) => Effect.Effect<Receipt | undefined, CatalogError>;
  readonly remember: (osUser: string, program: string, alias: string, path: string) => Effect.Effect<void, CatalogError>;
  readonly pathsOf: (osUser: string, programs: ReadonlyArray<string>, alias: string) => Effect.Effect<ReadonlyArray<string>, CatalogError>;
  readonly receipt: (id: string) => Effect.Effect<Receipt | undefined, CatalogError>;
  readonly retire: (id: string) => Effect.Effect<void, CatalogError>;
  readonly unreported: (target: Target) => Effect.Effect<Operation | undefined, CatalogError>;
};

const schema = [
  `CREATE TABLE IF NOT EXISTS operation (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('connect', 'undo')),
    os_user TEXT NOT NULL,
    scope TEXT NOT NULL,
    path TEXT NOT NULL,
    alias TEXT NOT NULL,
    program TEXT NOT NULL,
    installation TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    target TEXT NOT NULL,
    receipt TEXT,
    phase TEXT NOT NULL CHECK (phase IN ('intent', 'staged', 'removed', 'applied', 'undone', 'unresolved', 'settled')),
    outcome TEXT,
    generation TEXT,
    reported INTEGER NOT NULL DEFAULT 0,
    at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS claim (
    os_user TEXT NOT NULL,
    scope TEXT NOT NULL,
    path TEXT NOT NULL,
    alias TEXT NOT NULL,
    operation TEXT NOT NULL REFERENCES operation (id),
    program TEXT NOT NULL,
    PRIMARY KEY (os_user, scope, path, alias)
  )`,
  `CREATE TABLE IF NOT EXISTS receipt (
    id TEXT PRIMARY KEY REFERENCES operation (id),
    os_user TEXT NOT NULL,
    scope TEXT NOT NULL,
    path TEXT NOT NULL,
    alias TEXT NOT NULL,
    program TEXT NOT NULL,
    installation TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    target TEXT NOT NULL,
    generation TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('applied', 'removed', 'absent')),
    at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS place (
    os_user TEXT NOT NULL,
    program TEXT NOT NULL,
    alias TEXT NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY (os_user, program, alias, path)
  )`,
];

type OperationRow = {
  readonly id: string;
  readonly kind: Kind;
  readonly os_user: string;
  readonly path: string;
  readonly alias: string;
  readonly program: string;
  readonly installation: string;
  readonly fingerprint: string;
  readonly target: string;
  readonly receipt: string | null;
  readonly phase: Phase;
  readonly outcome: string | null;
  readonly generation: string | null;
};

type ReceiptRow = {
  readonly id: string;
  readonly os_user: string;
  readonly path: string;
  readonly alias: string;
  readonly program: string;
  readonly installation: string;
  readonly fingerprint: string;
  readonly target: string;
  readonly generation: string;
  readonly state: ReceiptState;
};

const operationOf = (row: OperationRow): Operation => ({
  id: row.id,
  kind: row.kind,
  osUser: row.os_user,
  scope: "personal",
  path: row.path,
  alias: row.alias,
  program: row.program,
  installation: row.installation,
  fingerprint: row.fingerprint,
  target: row.target,
  receipt: row.receipt ?? undefined,
  phase: row.phase,
  outcome: row.outcome ?? undefined,
  generation: row.generation ?? undefined,
});

const receiptOf = (row: ReceiptRow): Receipt => ({
  id: row.id,
  osUser: row.os_user,
  scope: "personal",
  path: row.path,
  alias: row.alias,
  program: row.program,
  installation: row.installation,
  fingerprint: row.fingerprint,
  target: row.target,
  generation: row.generation,
  state: row.state,
});

const modeOf = (file: string) => fs.statSync(file).mode & 0o777;

const privateOnPosix = (directory: string, files: ReadonlyArray<string>) => {
  fs.chmodSync(directory, 0o700);
  for (const file of files) if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  return modeOf(directory) === 0o700 && files.every((file) => !fs.existsSync(file) || modeOf(file) === 0o600);
};

const privateOnWindows = (files: ReadonlyArray<string>, user: string) =>
  files.every((file) => {
    if (!fs.existsSync(file)) return true;
    const dacl = daclOf(file);
    return dacl !== undefined && othersIn(dacl, user).length === 0;
  });

export const journalFiles = (file: string) => [file, `${file}-wal`, `${file}-shm`];

export const openJournal = (file: string, osUser: string): Effect.Effect<Journal, CatalogError, Scope.Scope> =>
  Effect.gen(function* () {
    const directory = path.dirname(file);
    const opening = <A>(open: () => A) => Effect.try({ try: open, catch: (cause) => refusalOf(directory, cause) });
    const db = yield* Effect.acquireRelease(
      opening(() => {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        fs.closeSync(fs.openSync(file, "a", 0o600));
        return new Database(file, { create: true, strict: true });
      }),
      (opened) => Effect.sync(() => opened.close()),
    );
    yield* opening(() => {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = FULL");
      db.exec("PRAGMA busy_timeout = 10000");
      for (const statement of schema) db.exec(statement);
    });
    const files = journalFiles(file);
    const sealed = yield* opening(() => (system === "win32" ? privateOnWindows(files, osUser) : privateOnPosix(directory, files)));
    if (!sealed) return yield* Effect.fail(refused);

    const claimed = db.query<{ operation: string }, [string, string, string, string]>("SELECT operation FROM claim WHERE os_user = ? AND scope = ? AND path = ? AND alias = ?");
    const insertOperation = db.query(
      "INSERT INTO operation (id, kind, os_user, scope, path, alias, program, installation, fingerprint, target, receipt, phase, outcome, at) VALUES ($id, $kind, $osUser, $scope, $path, $alias, $program, $installation, $fingerprint, $target, $receipt, 'intent', $outcome, $at)",
    );
    const insertClaim = db.query("INSERT INTO claim (os_user, scope, path, alias, operation, program) VALUES (?, ?, ?, ?, ?, ?)");
    const claimTransaction = db.transaction((planned: Planned, id: string): string => {
      const held = claimed.get(planned.osUser, planned.scope, planned.path, planned.alias);
      if (held !== null) return held.operation;
      insertOperation.run({
        id,
        kind: planned.kind,
        osUser: planned.osUser,
        scope: planned.scope,
        path: planned.path,
        alias: planned.alias,
        program: planned.program,
        installation: planned.installation,
        fingerprint: planned.fingerprint,
        target: planned.target,
        receipt: planned.receipt ?? null,
        outcome: planned.undoWanted === undefined ? null : outcomeOf(planned.undoWanted),
        at: Date.now(),
      });
      insertClaim.run(planned.osUser, planned.scope, planned.path, planned.alias, id, planned.program);
      return id;
    });
    const advanceStatement = db.query("UPDATE operation SET phase = ?, generation = ? WHERE id = ?");
    const openOutcome = db.query<{ outcome: string | null }, [string]>("SELECT outcome FROM operation WHERE id = ? AND id IN (SELECT operation FROM claim)");
    const wantStatement = db.query("UPDATE operation SET outcome = ? WHERE id = ?");
    const wantTransaction = db.transaction((id: string, wanted: UndoWanted) => {
      const open = openOutcome.get(id);
      if (open !== null) wantStatement.run(outcomeOf(both(undoWantedIn(open.outcome ?? undefined), wanted)), id);
    });
    const finishStatement = db.query("UPDATE operation SET phase = ?, outcome = ?, generation = coalesce(?, generation) WHERE id = ?");
    const insertReceipt = db.query(
      "INSERT INTO receipt (id, os_user, scope, path, alias, program, installation, fingerprint, target, generation, state, at) VALUES ($id, $osUser, $scope, $path, $alias, $program, $installation, $fingerprint, $target, $generation, $state, $at)",
    );
    const receiptState = db.query("UPDATE receipt SET state = ? WHERE id = ?");
    const release = db.query("DELETE FROM claim WHERE operation = ?");
    const finishTransaction = db.transaction((id: string, finish: Finish) => {
      finishStatement.run(finish.phase, finish.outcome, finish.generation ?? null, id);
      if (finish.receipt !== undefined) {
        const { receipt } = finish;
        insertReceipt.run({
          id: receipt.id,
          osUser: receipt.osUser,
          scope: receipt.scope,
          path: receipt.path,
          alias: receipt.alias,
          program: receipt.program,
          installation: receipt.installation,
          fingerprint: receipt.fingerprint,
          target: receipt.target,
          generation: receipt.generation,
          state: receipt.state,
          at: Date.now(),
        });
      }
      if (finish.receiptState !== undefined) receiptState.run(finish.receiptState.state, finish.receiptState.id);
      release.run(id);
    });
    const openOperations = db.query<OperationRow, []>("SELECT operation.* FROM operation JOIN claim ON claim.operation = operation.id ORDER BY operation.at");
    const latest = db.query<ReceiptRow, [string, string, string]>("SELECT * FROM receipt WHERE os_user = ? AND alias = ? AND program IN (SELECT value FROM json_each(?)) ORDER BY at DESC, rowid DESC LIMIT 1");
    const insertPlace = db.query<unknown, [string, string, string, string]>("INSERT OR IGNORE INTO place (os_user, program, alias, path) VALUES (?, ?, ?, ?)");
    const known = "os_user = ?1 AND alias = ?2 AND program IN (SELECT value FROM json_each(?3))";
    const knownPaths = db.query<{ readonly path: string }, [string, string, string]>(`SELECT path FROM place WHERE ${known} UNION SELECT path FROM operation WHERE ${known}`);
    const unreportedQuery = db.query<OperationRow, [string, string, string, string]>(
      "SELECT * FROM operation WHERE os_user = ? AND scope = ? AND path = ? AND alias = ? AND phase = 'unresolved' AND reported = 0 ORDER BY at DESC LIMIT 1",
    );
    const markReported = db.query("UPDATE operation SET reported = 1 WHERE id = ?");
    const receiptById = db.query<ReceiptRow, [string]>("SELECT * FROM receipt WHERE id = ?");
    const owed = new Map<string, Finish>();
    const stored = <A>(use: () => A): Effect.Effect<A, CatalogError> =>
      Effect.catchDefect(Effect.sync(use), (cause) => {
        const full = fullOf(recordName, directory, cause);
        return full === undefined ? Effect.die(cause) : Effect.fail(full);
      });

    return {
      claim: (planned) =>
        Effect.flatMap(
          stored(() => {
            const id = crypto.randomUUID();
            return [id, claimTransaction.immediate(planned, id)] as const;
          }),
          ([id, holder]) => (holder === id ? Effect.succeed(id) : Effect.fail<CatalogError>({ _tag: "ClientRegistrationBusy", operation: holder })),
        ),
      advance: (id, phase, generation) => stored(() => void advanceStatement.run(phase, generation, id)),
      finish: (id, finish) => Effect.tapError(stored(() => finishTransaction.immediate(id, finish)), () => Effect.sync(() => void owed.set(id, finish))),
      wantUndone: (id, wanted) => stored(() => wantTransaction.immediate(id, wanted)),
      open: stored(() => openOperations.all().map(operationOf)),
      latestReceipt: (osUser, programs, alias) =>
        stored(() => {
          for (const [id, finish] of owed) {
            finishTransaction.immediate(id, finish);
            owed.delete(id);
          }
          const row = latest.get(osUser, alias, JSON.stringify(programs));
          return row === null ? undefined : receiptOf(row);
        }),
      remember: (osUser, program, alias, file) => stored(() => void insertPlace.run(osUser, program, alias, file)),
      pathsOf: (osUser, programs, alias) => stored(() => knownPaths.all(osUser, alias, JSON.stringify(programs)).map((row) => row.path)),
      receipt: (id) =>
        stored(() => {
          const row = receiptById.get(id);
          return row === null ? undefined : receiptOf(row);
        }),
      retire: (id) => stored(() => void receiptState.run("absent", id)),
      unreported: (target) =>
        stored(() => {
          const row = unreportedQuery.get(target.osUser, target.scope, target.path, target.alias);
          if (row === null) return undefined;
          markReported.run(row.id);
          return operationOf(row);
        }),
    } satisfies Journal;
  });
