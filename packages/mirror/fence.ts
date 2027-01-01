import { CancelledBy, CutoffSource } from "@ownmcp.dev/contracts/connect";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Brand, Clock, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Migrations } from "./store.ts";

export const fenceMigrations = {
  "0001_fence": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE lifetime (account TEXT PRIMARY KEY, generation TEXT NOT NULL, epoch INTEGER NOT NULL CHECK (epoch > 0), state TEXT NOT NULL CHECK (state IN ('open', 'fenced')))`;
    yield* sql`CREATE TABLE receipt (account TEXT NOT NULL, marker TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('acknowledged', 'reconciled')), PRIMARY KEY (account, marker))`;
    yield* sql`CREATE TABLE erasure (account TEXT NOT NULL, generation TEXT NOT NULL, selection TEXT NOT NULL, removed INTEGER, PRIMARY KEY (account, generation))`;
  }),
  "0002_rotation": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE rotation (account TEXT PRIMARY KEY, source TEXT NOT NULL, target TEXT NOT NULL)`;
  }),
  "0003_accounts": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE identity (account TEXT PRIMARY KEY, scope TEXT NOT NULL, subject TEXT NOT NULL, bindings TEXT NOT NULL, label TEXT NOT NULL, folder TEXT NOT NULL UNIQUE)`;
    yield* sql`CREATE TABLE candidate (attempt TEXT PRIMARY KEY, folder TEXT NOT NULL UNIQUE, generation TEXT NOT NULL, account TEXT UNIQUE, number INTEGER, former TEXT, CHECK ((account IS NULL) = (number IS NULL)), CHECK (former IS NULL OR account IS NOT NULL))`;
    yield* sql`CREATE TABLE removal (folder TEXT PRIMARY KEY, account TEXT, store TEXT, generation TEXT, CHECK ((store IS NULL) = (generation IS NULL)))`;
  }),
  "0004_proofs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE proof (account TEXT NOT NULL, probe TEXT NOT NULL, PRIMARY KEY (account, probe))`;
    for (const { account, scope } of yield* sql<{ readonly account: string; readonly scope: string }>`SELECT account, scope FROM identity`)
      yield* Option.match(decodeScope(scope), { onNone: () => Effect.void, onSome: ([, , , probe]) => Effect.asVoid(sql`INSERT INTO proof (account, probe) VALUES (${account}, ${probe})`) });
  }),
  "0005_captures": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE capture (kind TEXT NOT NULL CHECK (kind IN ('account', 'site')), id TEXT NOT NULL, generation TEXT NOT NULL, site TEXT, state TEXT NOT NULL CHECK (state IN ('new', 'open', 'deleting')), PRIMARY KEY (kind, id, generation), CHECK ((kind = 'site') = (site IS NOT NULL)))`;
    yield* sql`CREATE UNIQUE INDEX capture_kept ON capture (kind, id) WHERE state <> 'deleting'`;
    yield* sql`CREATE UNIQUE INDEX capture_site ON capture (site) WHERE state <> 'deleting'`;
    yield* sql`ALTER TABLE erasure ADD COLUMN requested TEXT`;
  }),
  "0006_files": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE file (id TEXT PRIMARY KEY, account TEXT NOT NULL, generation TEXT NOT NULL, source TEXT NOT NULL, version TEXT, class TEXT NOT NULL CHECK (class IN ('retained', 'cache')), type TEXT NOT NULL, size INTEGER NOT NULL, committed INTEGER NOT NULL CHECK (committed BETWEEN 0 AND size), sha256 TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('incomplete', 'publishing', 'ready')), path TEXT NOT NULL, inode TEXT, modified TEXT, progressed INTEGER NOT NULL, CHECK ((state = 'incomplete') = (inode IS NULL)), CHECK ((inode IS NULL) = (modified IS NULL)))`;
    yield* sql`CREATE UNIQUE INDEX file_unfinished ON file (account, source) WHERE state <> 'ready'`;
  }),
  "0007_sign_in_starts": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE sign_in_start (attempt TEXT PRIMARY KEY, caller TEXT NOT NULL, arguments TEXT NOT NULL, integration TEXT NOT NULL, account TEXT, number INTEGER, issued INTEGER NOT NULL, publishing INTEGER NOT NULL DEFAULT 0 CHECK (publishing = 0 OR (publishing = 1 AND number IS NOT NULL)), ended INTEGER, result TEXT, CHECK (number IS NULL OR account IS NOT NULL), CHECK ((ended IS NULL) = (result IS NULL)))`;
    yield* sql`CREATE INDEX sign_in_start_ended ON sign_in_start (ended)`;
    yield* sql`CREATE TABLE sign_in_start_left (id INTEGER PRIMARY KEY CHECK (id = 0), issued INTEGER NOT NULL)`;
  }),
} satisfies Migrations;

const Selection = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeSelection = Schema.decodeUnknownSync(Selection);
const encodeSelection = Schema.encodeSync(Selection);

const LifetimeRow = Schema.Struct({ account: Schema.String, generation: Schema.String, epoch: Schema.Number, state: Schema.Literals(["open", "fenced"]) });
export type LifetimeRow = typeof LifetimeRow.Type;
const decodeLifetime = Schema.decodeUnknownSync(LifetimeRow);

export interface Erasure {
  readonly account: string;
  readonly generation: string;
  readonly selection: ReadonlyArray<string>;
  readonly removed: number | null;
}

export interface Rotation {
  readonly account: string;
  readonly source: string;
  readonly target: string;
}

const Bindings = Schema.fromJsonString(Schema.Array(Schema.Struct({ origin: Schema.String, subject: Schema.String })));
const decodeBindings = Schema.decodeUnknownSync(Bindings);
const encodeBindings = Schema.encodeSync(Bindings);

export interface IdentityScope {
  readonly recipe: string;
  readonly origin: string;
  readonly selector: string;
  readonly probe: string;
}

export interface Person {
  readonly scope: IdentityScope;
  readonly sameId: ReadonlyArray<string>;
  readonly subject: string;
  readonly bindings: typeof Bindings.Type;
}

type Named = Pick<Person, "scope" | "sameId" | "subject">;

export interface AccountIdentity extends Pick<Person, "bindings"> {
  readonly account: string;
  readonly label: string;
  readonly folder: string;
  readonly probes: ReadonlyArray<string>;
}

export type Comparison = "same" | "other" | "incomparable";

export interface CandidateRow {
  readonly attempt: string;
  readonly folder: string;
  readonly generation: string;
  readonly account: string | null;
  readonly number: number | null;
  readonly former: string | null;
}

export interface Removal {
  readonly folder: string;
  readonly account: string | null;
  readonly store: string | null;
  readonly generation: string | null;
}

const CaptureRow = Schema.Struct({ kind: Schema.Literals(["account", "site"]), id: Schema.String, generation: Schema.String, site: Schema.NullOr(Schema.String), state: Schema.Literals(["new", "open", "deleting"]) });
export type CaptureRow = typeof CaptureRow.Type;
const decodeCapture = Schema.decodeUnknownSync(CaptureRow);

export type CaptureOwner = { readonly _tag: "Account"; readonly account: string } | { readonly _tag: "Site"; readonly site: string };

const FileSource = Schema.TaggedUnion({
  Attachment: { conversation: Schema.String, message: Schema.String, attachment: Schema.String },
  Entity: { entity: Schema.String, key: Schema.String },
  Upload: { principal: Schema.String, upload: Schema.String },
});
export type FileSource = typeof FileSource.Type;

const FileRow = Schema.Struct({
  id: Schema.String,
  account: Schema.String,
  generation: Schema.String,
  source: Schema.fromJsonString(FileSource),
  version: Schema.NullOr(Schema.String),
  class: Schema.Literals(["retained", "cache"]),
  type: Schema.String,
  size: Schema.Number,
  committed: Schema.Number,
  sha256: Schema.String,
  state: Schema.Literals(["incomplete", "publishing", "ready"]),
  path: Schema.String,
  inode: Schema.NullOr(Schema.String),
  modified: Schema.NullOr(Schema.String),
  progressed: Schema.Number,
});
export type FileRow = typeof FileRow.Type;
const decodeFile = Schema.decodeUnknownSync(FileRow);
const encodeFile = Schema.encodeSync(FileRow);

const StartResult = Schema.TaggedUnion({
  Connected: { account: Schema.String },
  Cancelled: { by: CancelledBy },
  Expired: { source: CutoffSource },
  Refused: { reason: Schema.optional(Schema.Literal("noKey")) },
  Failed: { error: CatalogError },
});
export type StartResult = typeof StartResult.Type;

const StartRow = Schema.Struct({
  attempt: Schema.String,
  caller: Schema.String,
  arguments: Schema.String,
  integration: Schema.String,
  account: Schema.NullOr(Schema.String),
  number: Schema.NullOr(Schema.Number),
  issued: Schema.Number,
  publishing: Schema.Number,
  ended: Schema.NullOr(Schema.Number),
  result: Schema.NullOr(Schema.fromJsonString(Schema.toCodecJson(StartResult))),
});
export type StartRow = typeof StartRow.Type;
export type AcceptedStart = Omit<StartRow, "publishing" | "ended" | "result">;
const decodeStart = Schema.decodeUnknownSync(StartRow);
const encodeStart = Schema.encodeSync(StartRow);

export type Unnamed = Removal & Brand.Brand<"Unnamed">;

const unnamed = Brand.nominal<Unnamed>();

const Scope = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String]));
const decodeScope = Schema.decodeUnknownOption(Scope);
const encodeScope = Schema.encodeSync(Scope);

const scopeText = ({ recipe, origin, selector, probe }: IdentityScope) => encodeScope([recipe, origin, selector, probe]);

const namesAlike = (saved: string, proven: ReadonlyArray<string>, { scope: { recipe, origin, selector, probe }, sameId }: Named) =>
  Option.exists(decodeScope(saved), ([savedRecipe, savedOrigin, savedSelector]) => savedRecipe === recipe && savedOrigin === origin && (savedSelector === selector || proven.some((held) => held === probe || sameId.includes(held))));

export const makeFence = (sql: SqlClient.SqlClient) => {
  const lifetimes = Effect.map(sql<object>`SELECT account, generation, epoch, state FROM lifetime ORDER BY account`, (rows) => rows.map((row) => decodeLifetime(row)));

  const registered = (account: string, generation: string) =>
    Effect.flatMap(
      sql`INSERT INTO lifetime (account, generation, epoch, state) VALUES (${account}, ${generation}, 1, 'open') ON CONFLICT (account) DO NOTHING`,
      () => Effect.map(sql<object>`SELECT account, generation, epoch, state FROM lifetime WHERE account = ${account}`, (rows) => decodeLifetime(rows[0])),
    );

  const fenced = (account: string, epoch: number) => Effect.asVoid(sql`UPDATE lifetime SET state = 'fenced', epoch = ${epoch} WHERE account = ${account}`);

  const opened = (account: string, generation: string, epoch: number) => Effect.asVoid(sql`UPDATE lifetime SET state = 'open', generation = ${generation}, epoch = ${epoch} WHERE account = ${account}`);

  const received = (account: string, marker: string, source: "acknowledged" | "reconciled") =>
    Effect.asVoid(sql`INSERT INTO receipt (account, marker, source) VALUES (${account}, ${marker}, ${source}) ON CONFLICT (account, marker) DO NOTHING`);

  const receipts = (account: string) => sql<{ readonly marker: string; readonly source: string }>`SELECT marker, source FROM receipt WHERE account = ${account} ORDER BY marker`;

  const erasureOf = (row: { readonly account: string; readonly generation: string; readonly selection: string; readonly removed: number | null }): Erasure => ({ ...row, selection: decodeSelection(row.selection) });

  const erasure = (account: string, generation: string) =>
    Effect.map(sql<{ readonly account: string; readonly generation: string; readonly selection: string; readonly removed: number | null }>`SELECT account, generation, selection, removed FROM erasure WHERE account = ${account} AND generation = ${generation}`, (rows) =>
      rows[0] === undefined ? undefined : erasureOf(rows[0]),
    );

  const pending = Effect.map(sql<{ readonly account: string; readonly generation: string; readonly selection: string; readonly removed: number | null }>`SELECT account, generation, selection, removed FROM erasure WHERE removed IS NULL ORDER BY account, generation`, (rows) =>
    rows.map(erasureOf),
  );

  const erasures = Effect.map(sql<{ readonly account: string }>`SELECT DISTINCT account FROM erasure ORDER BY account`, (rows) => rows.map(({ account }) => account));

  const requestsOf = (account: string) => Effect.map(sql<{ readonly requested: string }>`SELECT COALESCE(requested, selection) AS requested FROM erasure WHERE account = ${account}`, (rows) => rows.map(({ requested }) => decodeSelection(requested)));

  const erasing = (account: string) => Effect.map(pending, (rows) => rows.some((row) => row.account === account));

  const intended = (account: string, generation: string, selection: ReadonlyArray<string>, without: ReadonlyArray<string> = []) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const known = yield* erasure(account, generation);
        const merged = (names: ReadonlyArray<string>) => [...new Set(names)].filter((name) => !without.includes(name));
        const wanted = merged([...(known?.removed === null ? known.selection : []), ...selection]);
        const requested = merged([...(yield* requestsOf(account)).flat(), ...wanted]);
        yield* sql`INSERT INTO erasure (account, generation, selection, requested, removed) VALUES (${account}, ${generation}, ${encodeSelection(wanted)}, ${encodeSelection(requested)}, NULL) ON CONFLICT (account, generation) DO UPDATE SET selection = excluded.selection, requested = excluded.requested, removed = NULL`;
        yield* sql`INSERT INTO lifetime (account, generation, epoch, state) VALUES (${account}, ${generation}, 1, 'fenced') ON CONFLICT (account) DO UPDATE SET state = 'fenced'`;
        return { account, generation, selection: wanted, removed: null } satisfies Erasure;
      }),
    );

  const erased = (account: string, generation: string, removed: number, next: string) =>
    Effect.asVoid(
      sql.withTransaction(
        Effect.andThen(
          sql`UPDATE erasure SET removed = ${removed} WHERE account = ${account} AND generation = ${generation} AND removed IS NULL`,
          sql`UPDATE lifetime SET generation = ${next} WHERE account = ${account} AND generation = ${generation}`,
        ),
      ),
    );

  const superseded = (account: string) => Effect.asVoid(sql`DELETE FROM erasure WHERE account = ${account} AND removed IS NOT NULL`);

  const rotating = (account: string, source: string, target: string) => Effect.asVoid(sql`INSERT INTO rotation (account, source, target) VALUES (${account}, ${source}, ${target})`);

  const rotations = sql<Rotation>`SELECT account, source, target FROM rotation ORDER BY account`;

  const rotated = (account: string) => Effect.asVoid(sql`DELETE FROM rotation WHERE account = ${account}`);

  const proofs = Effect.map(sql<{ readonly account: string; readonly probe: string }>`SELECT account, probe FROM proof ORDER BY account, probe`, (rows) => (account: string) => rows.flatMap((row) => (row.account === account ? [row.probe] : [])));

  const proven = (account: string, probe: string) => Effect.asVoid(sql`INSERT INTO proof (account, probe) VALUES (${account}, ${probe}) ON CONFLICT (account, probe) DO NOTHING`);

  const identities = Effect.map(
    Effect.all([sql<{ readonly account: string; readonly bindings: string; readonly folder: string; readonly label: string }>`SELECT account, bindings, folder, label FROM identity ORDER BY account`, proofs]),
    ([rows, probesOf]) => rows.map((row): AccountIdentity => ({ ...row, bindings: decodeBindings(row.bindings), probes: probesOf(row.account) })),
  );

  const forgotten = (account: string) =>
    Effect.asVoid(
      sql.withTransaction(
        Effect.andThen(
          sql`INSERT INTO removal (folder, account, store, generation) SELECT folder, account, NULL, NULL FROM identity WHERE account = ${account} ON CONFLICT (folder) DO NOTHING`,
          Effect.andThen(sql`DELETE FROM identity WHERE account = ${account}`, sql`DELETE FROM proof WHERE account = ${account}`),
        ),
      ),
    );

  const accountsOf = (person: Named) =>
    Effect.map(Effect.all([sql<{ readonly account: string; readonly scope: string }>`SELECT account, scope FROM identity WHERE subject = ${person.subject} ORDER BY account`, proofs]), ([rows, probesOf]) =>
      rows.flatMap((row) => (namesAlike(row.scope, probesOf(row.account), person) ? [row.account] : [])),
    );

  const compared = (account: string, person: Named) =>
    Effect.map(Effect.all([sql<{ readonly scope: string; readonly subject: string }>`SELECT scope, subject FROM identity WHERE account = ${account}`, proofs]), ([[saved], probesOf]): Comparison => {
      const probes = probesOf(account);
      if (saved === undefined || !namesAlike(saved.scope, probes, person)) return "incomparable";
      if (saved.subject === person.subject) return "same";
      return probes.includes(person.scope.probe) ? "other" : "incomparable";
    });

  const reproven = (account: string, { scope, subject }: Pick<Person, "scope" | "subject">) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [saved] = yield* sql`UPDATE identity SET scope = ${scopeText(scope)} WHERE account = ${account} AND subject = ${subject} RETURNING account`;
        if (saved !== undefined) yield* proven(account, scope.probe);
      }),
    );

  const candidates = sql<CandidateRow>`SELECT attempt, folder, generation, account, number, former FROM candidate ORDER BY attempt`;

  const candidate = (attempt: string) => Effect.map(sql<CandidateRow>`SELECT attempt, folder, generation, account, number, former FROM candidate WHERE attempt = ${attempt}`, ([row]) => row);

  const removals = sql<Removal>`SELECT folder, account, store, generation FROM removal ORDER BY folder`;

  const proposed = (attempt: string, folder: string, generation: string) => Effect.asVoid(sql`INSERT INTO candidate (attempt, folder, generation) VALUES (${attempt}, ${folder}, ${generation})`);

  const claimed = (attempt: string, person: Person, beside: ReadonlyArray<string>, label = "") =>
    sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* candidate(attempt);
        if (row === undefined || row.account !== null) return "ended" as const;
        if ((yield* accountsOf(person)).some((account) => !beside.includes(account))) return "taken" as const;
        yield* sql`INSERT INTO identity (account, scope, subject, bindings, label, folder) VALUES (${row.folder}, ${scopeText(person.scope)}, ${person.subject}, ${encodeBindings(person.bindings)}, ${label}, ${row.folder})`;
        yield* proven(row.folder, person.scope.probe);
        yield* sql`INSERT INTO lifetime (account, generation, epoch, state) VALUES (${row.folder}, ${row.generation}, 1, 'open')`;
        yield* sql`UPDATE candidate SET account = ${row.folder}, number = 0 WHERE attempt = ${attempt}`;
        return "written" as const;
      }),
    );

  const rejoined = (attempt: string, account: string, number: number, scope: IdentityScope) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* candidate(attempt);
        const [former] = yield* sql<{ readonly folder: string }>`SELECT folder FROM identity WHERE account = ${account}`;
        if (row === undefined || row.account !== null || former === undefined) return "ended" as const;
        yield* sql`UPDATE identity SET folder = ${row.folder}, scope = ${scopeText(scope)} WHERE account = ${account}`;
        yield* proven(account, scope.probe);
        yield* sql`UPDATE candidate SET account = ${account}, number = ${number}, former = ${former.folder} WHERE attempt = ${attempt}`;
        return "written" as const;
      }),
    );

  const handedOver = ({ attempt }: CandidateRow, removal: Removal) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO removal (folder, account, store, generation) VALUES (${removal.folder}, ${removal.account}, ${removal.store}, ${removal.generation})`;
      yield* sql`DELETE FROM candidate WHERE attempt = ${attempt}`;
      return removal;
    });

  const ownFiles = ({ folder, generation }: CandidateRow): Removal => ({ folder, account: null, store: folder, generation });

  const start = (attempt: string) => Effect.map(sql<object>`SELECT * FROM sign_in_start WHERE attempt = ${attempt}`, ([row]) => (row === undefined ? undefined : decodeStart(row)));

  const startsOpen = Effect.map(sql<object>`SELECT * FROM sign_in_start WHERE ended IS NULL ORDER BY attempt`, (rows) => rows.map((row) => decodeStart(row)));

  const acceptedIn = ({ attempt, caller, arguments: given, integration, account, number, issued }: AcceptedStart) => ({ attempt, caller, arguments: given, integration, account, number, issued, publishing: 0 });

  const startAccepted = (row: AcceptedStart) => Effect.asVoid(sql`INSERT INTO sign_in_start ${sql.insert(encodeStart({ ...acceptedIn(row), ended: null, result: null }))}`);

  const startDropped = (attempt: string) => Effect.asVoid(sql`DELETE FROM sign_in_start WHERE attempt = ${attempt} AND ended IS NULL`);

  const startPublishing = (attempt: string, publishing: boolean) => Effect.asVoid(sql`UPDATE sign_in_start SET publishing = ${publishing ? 1 : 0} WHERE attempt = ${attempt} AND ended IS NULL`);

  const startEnded = (row: AcceptedStart, result: StartResult, ended: number) =>
    Effect.gen(function* () {
      const given = { ...acceptedIn(row), ended, result };
      yield* sql`INSERT INTO sign_in_start ${sql.insert(encodeStart(given))} ON CONFLICT (attempt) DO UPDATE SET ended = excluded.ended, result = excluded.result WHERE sign_in_start.ended IS NULL`;
      const kept = yield* start(row.attempt);
      return kept?.result == null || kept.ended === null ? given : { ...kept, result: kept.result, ended: kept.ended };
    });

  const newestStartLeft = Effect.map(sql<{ readonly issued: number }>`SELECT issued FROM sign_in_start_left`, ([row]) => row?.issued);

  const startsLeft = (before: number) =>
    Effect.gen(function* () {
      const [{ issued } = { issued: null }] = yield* sql<{ readonly issued: number | null }>`SELECT max(issued) AS issued FROM sign_in_start WHERE ended < ${before} AND issued < ${before}`;
      if (issued === null) return;
      yield* sql.withTransaction(
        Effect.andThen(
          sql`INSERT INTO sign_in_start_left (id, issued) VALUES (0, ${issued}) ON CONFLICT (id) DO UPDATE SET issued = max(issued, excluded.issued)`,
          sql`DELETE FROM sign_in_start WHERE ended < ${before} AND issued < ${before}`,
        ),
      );
    });

  const startFinished = (attempt: string, result: StartResult) =>
    Effect.gen(function* () {
      const row = yield* start(attempt);
      if (row !== undefined) yield* startEnded(row, result, yield* Clock.currentTimeMillis);
    });

  const finished = (attempt: string, end?: StartResult) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* candidate(attempt);
        if (row === undefined) return undefined;
        if (row.account !== null) yield* startFinished(attempt, end ?? { _tag: "Connected", account: row.account });
        if (row.former !== null) return yield* handedOver(row, { ...ownFiles(row), folder: row.former, account: row.account });
        yield* sql`DELETE FROM candidate WHERE attempt = ${attempt}`;
        return undefined;
      }),
    );

  const withdrawn = (attempt: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* candidate(attempt);
        if (row === undefined) return undefined;
        if (row.former !== null) yield* sql`UPDATE identity SET folder = ${row.former} WHERE account = ${row.account}`;
        else if (row.account !== null) {
          yield* sql`DELETE FROM identity WHERE account = ${row.account}`;
          yield* sql`DELETE FROM proof WHERE account = ${row.account}`;
          yield* sql`DELETE FROM lifetime WHERE account = ${row.account}`;
        }
        return yield* handedOver(row, { ...ownFiles(row), account: row.former === null ? null : row.account });
      }),
    );

  const abandoned = (attempt: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* candidate(attempt);
        return row === undefined || row.account !== null ? undefined : yield* handedOver(row, ownFiles(row));
      }),
    );

  const unsettled = Effect.map(Effect.all([pending, rotations]), (rows) => new Set(rows.flat().map(({ account }) => account)));

  const aligned = (connected: ReadonlySet<string>, present: (account: string, generation: string) => boolean) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const changing = yield* unsettled;
        for (const { account, generation, epoch, state } of yield* lifetimes) {
          if (state === "open" && !connected.has(account)) yield* fenced(account, epoch);
          if (state === "fenced" && connected.has(account) && !changing.has(account) && present(account, generation)) yield* opened(account, generation, epoch + 1);
        }
      }),
    );

  const removable = (folder: string) =>
    Effect.map(
      sql<Removal>`SELECT folder, account, store, generation FROM removal WHERE folder = ${folder} AND folder NOT IN (SELECT folder FROM identity) AND (store IS NULL OR store NOT IN (SELECT account FROM lifetime))`,
      ([row]) => (row === undefined ? undefined : unnamed(row)),
    );

  const captures = Effect.map(sql<object>`SELECT kind, id, generation, site, state FROM capture ORDER BY kind, id, generation`, (rows) => rows.map((row) => decodeCapture(row)));

  const ownedBy = (owner: CaptureOwner) => (owner._tag === "Account" ? sql`kind = 'account' AND id = ${owner.account}` : sql`kind = 'site' AND site = ${owner.site}`);

  const capturesOf = (owner: CaptureOwner) => Effect.map(sql<object>`SELECT kind, id, generation, site, state FROM capture WHERE ${ownedBy(owner)} ORDER BY generation`, (rows) => rows.map((row) => decodeCapture(row)));

  const captureProposed = (owner: CaptureOwner, fresh: { readonly id: string; readonly generation: string }) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE capture SET state = 'deleting' WHERE ${ownedBy(owner)} AND state = 'new'`;
        const rows = yield* capturesOf(owner);
        const kept = rows.find(({ state }) => state === "open");
        if (kept !== undefined) return kept;
        const row: CaptureRow = { ...(owner._tag === "Account" ? { kind: "account", id: owner.account, site: null } : { kind: "site", id: rows[0]?.id ?? fresh.id, site: owner.site }), generation: fresh.generation, state: "new" };
        yield* sql`INSERT INTO capture (kind, id, generation, site, state) VALUES (${row.kind}, ${row.id}, ${row.generation}, ${row.site}, ${row.state})`;
        return row;
      }),
    );

  const captureOpened = ({ kind, id, generation }: CaptureRow) => Effect.asVoid(sql`UPDATE capture SET state = 'open' WHERE kind = ${kind} AND id = ${id} AND generation = ${generation} AND state = 'new'`);

  const capturesDeleting = (owner: CaptureOwner) => Effect.asVoid(sql`UPDATE capture SET state = 'deleting' WHERE ${ownedBy(owner)}`);

  const capturesAbandoned = Effect.asVoid(sql`UPDATE capture SET state = 'deleting' WHERE state = 'new'`);

  const captureGone = ({ kind, id, generation }: CaptureRow) => Effect.asVoid(sql`DELETE FROM capture WHERE kind = ${kind} AND id = ${id} AND generation = ${generation}`);

  const files = Effect.map(sql<object>`SELECT * FROM file ORDER BY id`, (rows) => rows.map((row) => decodeFile(row)));

  const fileAdded = (row: FileRow) => Effect.asVoid(sql`INSERT INTO file ${sql.insert(encodeFile(row))}`);

  const fileSaved = (row: FileRow) => Effect.map(sql`UPDATE file SET ${sql.update(encodeFile(row), ["id"])} WHERE id = ${row.id} RETURNING id`, (rows) => rows.length > 0);

  const fileGone = (id: string) => Effect.asVoid(sql`DELETE FROM file WHERE id = ${id}`);

  const removed = ({ folder }: Unnamed) => Effect.asVoid(sql`DELETE FROM removal WHERE folder = ${folder}`);

  return { captures, capturesOf, captureProposed, captureOpened, capturesDeleting, capturesAbandoned, captureGone, files, fileAdded, fileSaved, fileGone, identities, forgotten, accountsOf, compared, reproven, candidates, removals, proposed, claimed, rejoined, start, startsOpen, startAccepted, startDropped, startPublishing, startEnded, startsLeft, newestStartLeft, finished, withdrawn, abandoned, unsettled, aligned, removable, removed, lifetimes, registered, fenced, opened, received, receipts, erasure, pending, erasures, requestsOf, erasing, intended, erased, superseded, rotating, rotations, rotated };
};

export type Fence = ReturnType<typeof makeFence>;
