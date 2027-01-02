import { Cause, Clock, Duration, Effect, Exit, Latch, Schema } from "effect";
import { SqlClient, SqlError } from "effect/sql";
import { type Batch, type Committed, type Hidden, makeCommit, makeNumbers, type Shown } from "./changelog.ts";
import { type Migrations, openWithThread, proverOf, type StoreOptions } from "./store.ts";
import type { Answer } from "./store-worker.ts";
import { type AtCommitPoint, type Generation, makeGenerations, type RebuildGrowth, restingAfter, slotSchema, type Texts } from "./generation.ts";
import { leavingSchema, stays } from "./leaving.ts";
import type { StorageFull } from "./storage-authority.ts";
import { failureOf } from "./storage-limit.ts";
import { index, type Slot, slots } from "./slot.ts";
import { Unicode } from "./unicode.ts";

export const Author = Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) });
export const Attribution = Schema.Struct({ author: Schema.NullOr(Author) });
export type Attribution = typeof Attribution.Type;

const attributionJson = Schema.fromJsonString(Attribution);
const decodeAttribution = Schema.decodeUnknownSync(attributionJson);
const encodeAttribution = Schema.encodeSync(attributionJson);

export type Retention = { readonly class: "log" } | { readonly class: "cache"; readonly maxAgeMs: number };

export interface Observation {
  readonly kind: string;
  readonly id: string;
  readonly scope: string;
  readonly retention: Retention;
  readonly readAt: number;
  readonly attribution: Attribution;
  readonly body: string;
  readonly revision: number;
  readonly fenceEpoch?: number;
  readonly digest?: string;
  readonly text?: string;
}

export interface Mirrored {
  readonly kind: string;
  readonly id: string;
  readonly scope: string;
  readonly body: string;
  readonly source: "mirror";
  readonly readAt: number;
  readonly attribution: Attribution;
  readonly revision: number;
  readonly conflict: boolean;
  readonly fenceEpoch: number | null;
  readonly digest: string | null;
  readonly retentionClass: Retention["class"];
}

export type Written = "stored" | "unchanged" | "stale" | "conflict" | "discarded";

export interface Candidate {
  readonly entry: number;
  readonly kind: string;
  readonly id: string;
  readonly readAt: number;
  readonly expiresAt: number | null;
  readonly attribution: Attribution;
  readonly bytes: number;
  readonly revision: number;
  readonly fenceEpoch: number | null;
  readonly retentionClass: Retention["class"];
  readonly stamp: number | null;
}

type CandidateRow = Omit<Candidate, "attribution"> & { readonly attribution: string };

export type Verdict = "eligible" | "stale" | "held";

export type Fenceable = ({ readonly kind: string; readonly id: string } | { readonly scope: string; readonly entity: string }) & { readonly fenceEpoch: number };

export type FenceRow = Fenceable & { readonly account: string };

export type FenceCheck = (rows: ReadonlyArray<FenceRow>) => Effect.Effect<ReadonlyArray<Verdict>>;

export type Fenced = { readonly account: string; readonly check: FenceCheck };

export type Verified = { readonly scope: string; readonly entity: string; readonly start: number; readonly end: number; readonly fenceEpoch: number } & (
  | { readonly kind: "membership" }
  | { readonly kind: "searchable"; readonly members: ReadonlyArray<string> }
);

type Range = { readonly scope: string; readonly entity: string; readonly start: number; readonly end: number; readonly fenceEpoch: number | null };

type Verdicted = { readonly kind: string; readonly id: string; readonly retentionClass: Retention["class"]; readonly fenceEpoch: number | null };

const run = (...lines: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const line of lines) yield* sql.unsafe(line);
  });

export const mirrorMigrations = {
  "0001_mirror": run(
    `CREATE TABLE entity (
      entry INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      scope TEXT NOT NULL,
      class TEXT NOT NULL CHECK (class IN ('cache', 'log')),
      max_age_ms INTEGER,
      read_at INTEGER NOT NULL,
      attribution TEXT NOT NULL,
      body TEXT NOT NULL,
      body_bytes INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      removed_at INTEGER,
      conflict INTEGER NOT NULL DEFAULT 0,
      UNIQUE (kind, id),
      CHECK ((class = 'log' AND max_age_ms IS NULL) OR (class = 'cache' AND max_age_ms > 0))
    )`,
    "CREATE TABLE occurrence (scope TEXT NOT NULL, occurrence_id TEXT NOT NULL, position INTEGER NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (scope, occurrence_id), UNIQUE (scope, position))",
    "CREATE TABLE checkpoint (scope TEXT PRIMARY KEY, head INTEGER NOT NULL)",
    "CREATE TABLE coverage (scope TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, verified_at INTEGER NOT NULL, CHECK (start < end))",
  ),
  "0002_search": run(
    `CREATE TABLE search_generation (
      slot TEXT PRIMARY KEY CHECK (slot IN ('a', 'b')),
      state TEXT NOT NULL CHECK (state IN ('building', 'validated', 'failed')),
      icu TEXT NOT NULL,
      unicode TEXT NOT NULL,
      data TEXT NOT NULL,
      data_sha256 TEXT NOT NULL,
      cursor INTEGER,
      built_at INTEGER NOT NULL
    )`,
    "CREATE UNIQUE INDEX search_generation_validated ON search_generation (state) WHERE state = 'validated'",
    ...slots.flatMap(slotSchema),
  ),
  "0003_entity_expiry": run("CREATE INDEX entity_expiry ON entity (read_at + max_age_ms) WHERE class = 'cache' AND removed_at IS NULL"),
  "0004_fence_epoch": run(
    "ALTER TABLE entity ADD COLUMN fence_epoch INTEGER",
    "ALTER TABLE coverage ADD COLUMN fence_epoch INTEGER",
    "ALTER TABLE entity ADD COLUMN text TEXT",
    "ALTER TABLE entity ADD COLUMN stamp INTEGER",
  ),
  "0005_coverage_entity": run("ALTER TABLE coverage ADD COLUMN entity TEXT", "UPDATE coverage SET entity = scope"),
  "0006_coverage_kind": run(
    "ALTER TABLE coverage ADD COLUMN kind TEXT NOT NULL DEFAULT 'membership' CHECK (kind IN ('membership', 'searchable'))",
    "CREATE TABLE scope_version (scope TEXT PRIMARY KEY, version INTEGER NOT NULL)",
    `CREATE TRIGGER scope_version_insert AFTER INSERT ON entity WHEN NEW.removed_at IS NULL BEGIN
      INSERT INTO scope_version (scope, version) VALUES (NEW.scope, 1) ON CONFLICT (scope) DO UPDATE SET version = version + 1;
    END`,
    `CREATE TRIGGER scope_version_update AFTER UPDATE OF scope, text, body, removed_at ON entity
    WHEN (OLD.removed_at IS NULL OR NEW.removed_at IS NULL)
      AND (OLD.scope IS NOT NEW.scope OR (OLD.removed_at IS NULL) <> (NEW.removed_at IS NULL) OR COALESCE(OLD.text, OLD.body) IS NOT COALESCE(NEW.text, NEW.body))
    BEGIN
      INSERT INTO scope_version (scope, version) SELECT OLD.scope, 1 WHERE OLD.removed_at IS NULL ON CONFLICT (scope) DO UPDATE SET version = version + 1;
      INSERT INTO scope_version (scope, version) SELECT NEW.scope, 1 WHERE NEW.removed_at IS NULL AND (OLD.removed_at IS NOT NULL OR OLD.scope IS NOT NEW.scope) ON CONFLICT (scope) DO UPDATE SET version = version + 1;
      DELETE FROM coverage WHERE kind = 'searchable' AND scope = OLD.scope AND OLD.removed_at IS NULL AND OLD.scope IS NOT NEW.scope;
    END`,
    `CREATE TRIGGER scope_version_delete AFTER DELETE ON entity WHEN OLD.removed_at IS NULL BEGIN
      INSERT INTO scope_version (scope, version) VALUES (OLD.scope, 1) ON CONFLICT (scope) DO UPDATE SET version = version + 1;
    END`,
  ),
  "0007_answer_digest": run("ALTER TABLE entity ADD COLUMN digest TEXT"),
  "0008_change_log": run(
    "ALTER TABLE entity ADD COLUMN seq INTEGER NOT NULL DEFAULT 0 CHECK (seq >= 0 AND (class = 'log' OR seq = 0))",
    "ALTER TABLE entity ADD COLUMN source TEXT",
    "ALTER TABLE entity ADD COLUMN source_epoch TEXT",
    "ALTER TABLE entity ADD COLUMN source_revision INTEGER",
    "CREATE UNIQUE INDEX entity_seq ON entity (seq) WHERE seq > 0",
    "CREATE INDEX entity_log ON entity (id, kind) WHERE class = 'log'",
    "CREATE TABLE change_log (id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER, sequence INTEGER NOT NULL)",
    "INSERT INTO change_log (id, sequence) VALUES (1, 0)",
    `CREATE TABLE change_occurrence (
      seq INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      occurrence TEXT NOT NULL,
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
      body TEXT,
      digest TEXT,
      projection TEXT NOT NULL CHECK (projection IN ('applied', 'kept')),
      UNIQUE (source, occurrence)
    )`,
    "CREATE INDEX change_occurrence_entity ON change_occurrence (kind, id)",
    `CREATE TABLE change_gap (
      seq INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      scope TEXT,
      epoch TEXT NOT NULL,
      start TEXT,
      end TEXT,
      noticed_at INTEGER NOT NULL,
      kinds TEXT NOT NULL
    )`,
    "CREATE UNIQUE INDEX change_gap_identity ON change_gap (source, epoch, json_array(scope, kinds, start, end, CASE WHEN start IS NULL OR end IS NULL THEN noticed_at END))",
    "CREATE TABLE change_checkpoint (source TEXT NOT NULL, scope TEXT NOT NULL, epoch TEXT NOT NULL, token TEXT NOT NULL, PRIMARY KEY (source, scope))",
  ),
  "0009_change_times": run(
    "ALTER TABLE change_occurrence ADD COLUMN arrived_at INTEGER NOT NULL",
    "ALTER TABLE entity ADD COLUMN cleared_at INTEGER",
    "ALTER TABLE entity ADD COLUMN source_at INTEGER",
    "UPDATE entity SET cleared_at = removed_at WHERE removed_at IS NOT NULL",
  ),
  "0010_bridge_intake": run(
    "CREATE TABLE intake_alias (kind TEXT NOT NULL, id TEXT NOT NULL, saved TEXT NOT NULL, PRIMARY KEY (kind, id))",
    "CREATE INDEX intake_alias_saved ON intake_alias (kind, saved)",
    "CREATE TABLE intake_left (occurrence TEXT PRIMARY KEY)",
    "CREATE TABLE intake_trace (what TEXT NOT NULL CHECK (what IN ('deleted', 'missed', 'reaction')), id TEXT NOT NULL, thread TEXT NOT NULL, author TEXT NOT NULL, edited_at INTEGER, files_at INTEGER, PRIMARY KEY (what, id, thread, author))",
    "CREATE TABLE intake_marker (kind TEXT NOT NULL, id TEXT NOT NULL, removed_at INTEGER, unsure INTEGER NOT NULL CHECK (unsure IN (0, 1)), through INTEGER, applied INTEGER, PRIMARY KEY (kind, id))",
    "CREATE TABLE intake_history (request TEXT PRIMARY KEY, thread TEXT NOT NULL, direction TEXT NOT NULL, reached TEXT, more TEXT, done INTEGER NOT NULL)",
    "CREATE TABLE intake_open (id INTEGER PRIMARY KEY CHECK (id = 1))",
    "CREATE TABLE intake_file (entry INTEGER NOT NULL, attachment TEXT NOT NULL, locator TEXT NOT NULL, PRIMARY KEY (entry, attachment))",
    leavingSchema,
    "CREATE TRIGGER intake_file_removed AFTER UPDATE OF removed_at ON entity WHEN NEW.removed_at IS NOT NULL BEGIN DELETE FROM intake_file WHERE entry = NEW.entry; END",
    "CREATE TRIGGER intake_file_deleted AFTER DELETE ON entity BEGIN DELETE FROM intake_file WHERE entry = OLD.entry; END",
    "CREATE INDEX entity_scope ON entity (scope, kind) WHERE class = 'log' AND removed_at IS NULL",
    "CREATE INDEX entity_author ON entity (attribution ->> '$.author.id') WHERE kind = 'message' AND class = 'log' AND removed_at IS NULL AND attribution ->> '$.author.id' IS NOT NULL",
  ),
  "0011_bridge_session": run("CREATE TABLE bridge_session (kind TEXT NOT NULL CHECK (kind IN ('format', 'site', 'folder', 'key')), name TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY (kind, name), CHECK (kind = 'key' OR name = ''))"),
  "0012_own_posts": run("CREATE TABLE intake_post (request TEXT PRIMARY KEY, thread TEXT NOT NULL, content TEXT NOT NULL, asked_at INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0, emptied TEXT NOT NULL DEFAULT '[]')"),
} satisfies Migrations;

export const expiredEntries = "SELECT entry FROM entity WHERE class = 'cache' AND removed_at IS NULL AND read_at + max_age_ms <= ?";

const live = `e.removed_at IS NULL AND (e.class = 'log' OR e.read_at + e.max_age_ms > ?) AND ${stays}`;

interface EntityRow extends Verdicted {
  readonly entry: number;
  readonly kind: string;
  readonly id: string;
  readonly scope: string;
  readonly readAt: number;
  readonly attribution: string;
  readonly body: string;
  readonly revision: number;
  readonly removedAt: number | null;
  readonly clearedAt: number | null;
  readonly maxAgeMs: number | null;
  readonly conflict: number;
  readonly digest: string | null;
  readonly seq: number;
  readonly source: string | null;
  readonly sourceEpoch: string | null;
  readonly sourceRevision: number | null;
  readonly sourceAt: number | null;
}

type Outdated = Pick<EntityRow, "entry" | "kind" | "id" | "fenceEpoch">;

const stale = (known: EntityRow | undefined, revision: number) => known !== undefined && (revision < known.revision || (known.removedAt !== null && revision <= known.revision));

const columns = "e.entry, e.kind, e.id, e.scope, e.read_at AS readAt, e.attribution, e.body, e.revision, e.removed_at AS removedAt, e.cleared_at AS clearedAt, e.max_age_ms AS maxAgeMs, e.conflict, e.class AS retentionClass, e.fence_epoch AS fenceEpoch, e.digest, e.seq, e.source, e.source_epoch AS sourceEpoch, e.source_revision AS sourceRevision, e.source_at AS sourceAt";

const newStamp = "random() & 9007199254740991";

const reconcileBatch = 500;

const mostPurged = 500;
const mostInPairs = 300;
const pair = 2;

const retryAfter = Duration.seconds(30);
const latestRetry = Duration.hours(1);

export const pauseAfter = (failures: number) => Duration.min(Duration.times(retryAfter, 2 ** Math.min(failures, 10)), latestRetry);

export interface MirrorOptions {
  readonly proven: (slot: Slot) => Effect.Effect<Answer>;
  readonly copied?: Effect.Effect<void>;
  readonly epoch?: number;
  readonly wake?: Effect.Effect<void>;
  readonly fence?: Fenced;
  readonly atCommitPoint?: AtCommitPoint;
  readonly beforeRange?: Effect.Effect<void>;
  readonly growth?: RebuildGrowth;
  readonly storage?: { readonly store: string; readonly diagnose: (cause: SqlError.SqlError) => Effect.Effect<StorageFull["limit"] | undefined> };
}

export const makeMirror = (options: MirrorOptions) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const unicode = yield* Unicode;
    const now = Clock.currentTimeMillis;

    const dropped = (entries: ReadonlyArray<number>): Effect.Effect<void, SqlError.SqlError> =>
      Effect.gen(function* () {
        if (entries.length === 0) return;
        yield* generations.indexed(new Map(entries.map((entry) => [entry, null])));
        yield* sql`DELETE FROM entity WHERE entry IN (SELECT value FROM json_each(${JSON.stringify(entries)}))`;
      });

    const expired = (most: number) => Effect.flatMap(now, (at) => Effect.map(sql.unsafe<{ readonly entry: number }>(`${expiredEntries} LIMIT ?`, [at, most]), (rows) => rows.map(({ entry }) => entry)));

    const due = Latch.makeUnsafe(true);
    const tidy = Latch.makeUnsafe(false);

    const later = Effect.sync(() => {
      tidy.closeUnsafe();
      due.openUnsafe();
    });

    const purged = Effect.gen(function* () {
      const entries = yield* expired(pair + 1);
      yield* dropped(entries.slice(0, pair));
      if (entries.length > pair) yield* sql.afterCommit(later);
    });

    const purgedBefore = Effect.gen(function* () {
      if ((yield* expired(mostInPairs + 1)).length <= mostInPairs) return;
      while ((yield* expired(1)).length > 0) yield* Effect.andThen(sql.withTransaction(Effect.flatMap(expired(mostPurged), dropped)), Effect.yieldNow);
    });

    const transacted = <A, E, R>(change: Effect.Effect<A, E, R>) => Effect.andThen(purgedBefore, sql.withTransaction(Effect.andThen(purged, change)));

    const failed = (cause: SqlError.SqlError): Effect.Effect<never, SqlError.SqlError | StorageFull> => {
      const { storage } = options;
      if (storage === undefined) return Effect.fail(cause);
      return Effect.flatMap(storage.diagnose(cause), (limit) => Effect.fail(limit === undefined ? cause : ({ _tag: "StorageFull", store: storage.store, limit } satisfies StorageFull)));
    };

    const written = <A, E>(change: Effect.Effect<A, E>): Effect.Effect<A, E | SqlError.SqlError | StorageFull> =>
      Effect.catch(transacted(change), (error: E | SqlError.SqlError): Effect.Effect<never, E | SqlError.SqlError | StorageFull> => (error instanceof SqlError.SqlError ? failed(error) : Effect.fail(error)));

    const work = Latch.makeUnsafe(true);
    const clean = Latch.makeUnsafe(false);
    const onMarked = Effect.sync(() => {
      clean.closeUnsafe();
      work.openUnsafe();
    });

    const generations = makeGenerations(sql, unicode, transacted, { proven: options.proven, ...(options.copied === undefined ? {} : { copied: options.copied }), growth: options.growth, onMarked });
    const { active, indexed, opened, checked, reindexed } = generations;

    yield* sql.withTransaction(generations.configuredAtFirst);

    const numbers = makeNumbers(sql, options.wake);
    yield* transacted(options.epoch === undefined ? Effect.void : numbers.started(options.epoch));

    const judged = (questions: ReadonlyArray<Fenceable | Verdict>): Effect.Effect<ReadonlyArray<Verdict>> =>
      Effect.gen(function* () {
        const { fence } = options;
        if (fence === undefined) return questions.map((): Verdict => "eligible");
        const asked = questions.flatMap((question): ReadonlyArray<FenceRow> => (typeof question === "string" ? [] : [{ ...question, account: fence.account }]));
        const answers = asked.length === 0 ? [] : yield* fence.check(asked);
        let at = 0;
        return questions.map((question): Verdict => (typeof question === "string" ? question : (answers[at++] ?? "held")));
      });

    const verdicts = (rows: ReadonlyArray<Verdicted>) =>
      judged(rows.map((row): Fenceable | Verdict => (row.retentionClass === "log" ? "eligible" : row.fenceEpoch === null ? "stale" : { kind: row.kind, id: row.id, fenceEpoch: row.fenceEpoch })));

    const rangeVerdicts = (ranges: ReadonlyArray<Range>) => judged(ranges.map(({ scope, entity, fenceEpoch }): Fenceable | Verdict => (fenceEpoch === null ? "stale" : { scope, entity, fenceEpoch })));

    const staleOf = <R>(rows: ReadonlyArray<R>, judge: (batch: ReadonlyArray<R>) => Effect.Effect<ReadonlyArray<Verdict>>) =>
      Effect.gen(function* () {
        const removed: Array<R> = [];
        for (let start = 0; start < rows.length; start += reconcileBatch) {
          const batch = rows.slice(start, start + reconcileBatch);
          const answers = yield* judge(batch);
          for (const [at, row] of batch.entries()) if (answers[at] === "stale") removed.push(row);
        }
        return removed;
      });

    let outdated: ReadonlyArray<Outdated> = [];

    const withoutOutdated = (most: number) =>
      Effect.gen(function* () {
        const some = JSON.stringify(outdated.slice(0, most));
        const held = yield* sql<{ readonly entry: number }>`SELECT e.entry FROM json_each(${some}) s CROSS JOIN entity e ON e.entry = s.value ->> 'entry' AND e.kind = s.value ->> 'kind' AND e.id = s.value ->> 'id' AND e.class = 'cache' AND e.fence_epoch IS s.value ->> 'fenceEpoch'`;
        yield* dropped(held.map(({ entry }) => entry));
        outdated = outdated.slice(most);
      });

    const stepped = <A, E>(change: Effect.Effect<A, E>) => Effect.andThen(options.copied ?? Effect.void, restingAfter(sql.withTransaction(change)));

    const tidied = Effect.gen(function* () {
      while (outdated.length > 0) yield* stepped(withoutOutdated(pair));
      while ((yield* expired(1)).length > 0) yield* stepped(Effect.flatMap(expired(pair), dropped));
    });

    const reconciled = Effect.gen(function* () {
      if (options.fence === undefined) return;
      const rows = yield* sql<Outdated & Verdicted>`SELECT entry, kind, id, class AS retentionClass, fence_epoch AS fenceEpoch FROM entity WHERE class = 'cache' AND removed_at IS NULL ORDER BY entry`;
      const ranges = yield* sql<Range & { readonly range: number }>`SELECT rowid AS range, scope, entity, start, end, fence_epoch AS fenceEpoch FROM coverage ORDER BY rowid`;
      const removed = yield* staleOf(rows, verdicts);
      const uncovered = yield* staleOf(ranges, rangeVerdicts);
      if (removed.length === 0 && uncovered.length === 0) return;
      yield* sql.withTransaction(Effect.forEach(uncovered, ({ range }) => sql`DELETE FROM coverage WHERE rowid = ${range}`, { discard: true }));
      outdated = removed.map(({ entry, kind, id, fenceEpoch }) => ({ entry, kind, id, fenceEpoch }));
      if (outdated.length <= pair) return yield* sql.withTransaction(withoutOutdated(pair));
      if (outdated.length > mostInPairs) while (outdated.length > 0) yield* sql.withTransaction(withoutOutdated(mostPurged));
    });

    yield* reconciled;
    const settled = yield* opened(options.atCommitPoint);

    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          yield* due.await;
          due.closeUnsafe();
          if (Exit.isFailure(yield* Effect.exit(tidied))) yield* Effect.andThen(Effect.sleep(retryAfter), due.open);
          else if (!due.isOpen()) tidy.openUnsafe();
        }),
      ),
    );

    let rest: boolean | undefined;

    const told = (cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.as(Effect.logWarning(`The store could not finish the cleaning of its search index: ${failureOf(Cause.squash(cause))}.`), "failed" as const);

    yield* Effect.forkScoped(
      Effect.gen(function* () {
        yield* Effect.catchCause(settled, told);
        let failures = 0;
        for (;;) {
          yield* work.await;
          work.closeUnsafe();
          const outcome = yield* Effect.catchCause(generations.cleaned(options.atCommitPoint), told);
          if (outcome !== "waiting") rest = outcome !== "clean" && (yield* Effect.catchCause(generations.hasRest, () => Effect.succeed(true)));
          if (outcome === "unproven") return;
          if (outcome === "clean") {
            failures = 0;
            if (!work.isOpen()) clean.openUnsafe();
          } else if (outcome === "waiting" || outcome === "stuck") yield* Effect.andThen(Effect.race(work.await, Effect.sleep(retryAfter)), work.open);
          else {
            yield* Effect.sleep(pauseAfter(failures));
            failures += 1;
            work.openUnsafe();
          }
        }
      }),
    );

    const existing = (kind: string, id: string) => Effect.map(sql<EntityRow>`SELECT ${sql.literal(columns)} FROM entity e WHERE e.kind = ${kind} AND e.id = ${id}`, (rows) => rows[0]);

    const isOver = (row: EntityRow, at: number) =>
      row.retentionClass === "cache" && (row.readAt + (row.maxAgeMs ?? 0) <= at || outdated.some(({ entry, kind, id, fenceEpoch }) => entry === row.entry && kind === row.kind && id === row.id && fenceEpoch === row.fenceEpoch));

    const current = (kind: string, id: string) =>
      Effect.gen(function* () {
        const row = yield* existing(kind, id);
        if (row === undefined || !isOver(row, yield* now)) return row;
        yield* dropped([row.entry]);
        return undefined;
      });

    const shown = (row: Shown & { readonly retentionClass?: Retention["class"]; readonly maxAgeMs?: number | null; readonly readAt?: number; readonly fenceEpoch?: number | null }) =>
      Effect.gen(function* () {
        const { kind, id, scope, retentionClass = "log", maxAgeMs = null, time, readAt = time, attribution, body, conflict, fenceEpoch = null, digest, text, seq } = row;
        const [stored] = yield* sql<{ readonly entry: number }>`
          INSERT INTO entity (kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision, removed_at, conflict, fence_epoch, digest, text, seq, stamp)
          VALUES (${kind}, ${id}, ${scope}, ${retentionClass}, ${maxAgeMs}, ${readAt}, ${encodeAttribution(attribution)}, ${body}, ${Buffer.byteLength(body, "utf8")}, ${time}, NULL, ${conflict}, ${fenceEpoch}, ${digest}, ${text}, ${seq}, ${sql.literal(newStamp)})
          ON CONFLICT (kind, id) DO UPDATE SET scope = excluded.scope, class = excluded.class, max_age_ms = excluded.max_age_ms, read_at = excluded.read_at,
            attribution = excluded.attribution, body = excluded.body, body_bytes = excluded.body_bytes, revision = excluded.revision, removed_at = NULL, conflict = excluded.conflict,
            fence_epoch = excluded.fence_epoch, digest = excluded.digest, text = excluded.text, seq = excluded.seq, stamp = excluded.stamp
          RETURNING entry`;
        if (stored === undefined) return yield* Effect.die(new Error("the entity insert returned no entry"));
        return new Map([[stored.entry, text ?? body]]);
      });

    const hidden = (known: EntityRow | undefined, { kind, id, scope, removedAt, revision, seq }: Hidden) =>
      Effect.gen(function* () {
        if (known === undefined) {
          yield* sql`INSERT INTO entity (kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision, removed_at, cleared_at, seq) VALUES (${kind}, ${id}, ${scope}, 'log', NULL, ${removedAt}, ${encodeAttribution({ author: null })}, '', 0, ${revision}, ${removedAt}, ${removedAt}, ${seq})`;
          return new Map<number, null>();
        }
        yield* sql`UPDATE entity SET class = 'log', max_age_ms = NULL, attribution = ${encodeAttribution({ author: null })}, body = '', body_bytes = 0, text = NULL, digest = NULL, revision = ${revision}, removed_at = ${removedAt}, cleared_at = ${removedAt}, conflict = 0, seq = ${seq}, source = NULL, source_epoch = NULL, source_revision = NULL, source_at = NULL WHERE entry = ${known.entry}`;
        yield* sql`UPDATE change_occurrence SET body = NULL, digest = NULL WHERE kind = ${kind} AND id = ${id} AND body IS NOT NULL`;
        return new Map([[known.entry, null]]);
      });

    const contradicted = ({ entry }: EntityRow) => Effect.asVoid(sql`UPDATE entity SET conflict = 1, stamp = ${sql.literal(newStamp)} WHERE entry = ${entry}`);

    const put = (observation: Observation): Effect.Effect<Written, SqlError.SqlError | StorageFull> =>
      written(
        Effect.gen(function* () {
          const { kind, id, retention, revision, body, digest = null } = observation;
          const row = yield* current(kind, id);
          const known = row?.retentionClass === "cache" && retention.class === "log" ? undefined : row;
          if (stale(known, revision)) return "stale";
          if (known?.retentionClass === "log" && retention.class === "cache") return "discarded";
          if (retention.class === "cache" && (retention.maxAgeMs <= 0 || observation.readAt + retention.maxAgeMs <= (yield* now))) {
            if (known !== undefined) yield* dropped([known.entry]);
            return "discarded";
          }
          const same = known !== undefined && revision === known.revision;
          if (same && known.body !== body) {
            yield* contradicted(known);
            return "conflict";
          }
          const changed = retention.class === "log" && (known === undefined || known.removedAt !== null || known.body !== body || known.digest !== digest);
          const seq = changed ? yield* numbers.next : (known?.seq ?? 0);
          const text = observation.text ?? null;
          if (same) {
            yield* sql`UPDATE entity SET read_at = ${observation.readAt}, attribution = ${encodeAttribution(observation.attribution)}, digest = ${digest}, text = ${text}, seq = ${seq}, stamp = ${sql.literal(newStamp)} WHERE entry = ${known.entry}`;
            yield* indexed(new Map([[known.entry, text ?? body]]));
            return "unchanged";
          }
          const texts = yield* shown({
            kind,
            id,
            scope: observation.scope,
            retentionClass: retention.class,
            maxAgeMs: retention.class === "cache" ? retention.maxAgeMs : null,
            readAt: observation.readAt,
            attribution: observation.attribution,
            body,
            digest,
            text,
            time: revision,
            conflict: 0,
            fenceEpoch: observation.fenceEpoch ?? null,
            seq,
          });
          yield* indexed(texts);
          return "stored";
        }),
      );

    const remove = (kind: string, id: string, scope: string, revision: number): Effect.Effect<Written, SqlError.SqlError | StorageFull> =>
      written(
        Effect.gen(function* () {
          const known = yield* current(kind, id);
          if (stale(known, revision)) return "stale";
          const seq = known === undefined || known.removedAt === null ? yield* numbers.next : known.seq;
          yield* indexed(yield* hidden(known, { kind, id, scope, removedAt: yield* now, revision, seq }));
          return "stored";
        }),
      );

    const invalidate = (kind: string, id: string) =>
      written(
        Effect.gen(function* () {
          const known = yield* sql<{ readonly entry: number }>`SELECT entry FROM entity WHERE kind = ${kind} AND id = ${id} AND class = 'cache' AND removed_at IS NULL`;
          yield* dropped(known.map(({ entry }) => entry));
        }),
      );

    const get = (kind: string, id: string): Effect.Effect<Mirrored | undefined, SqlError.SqlError> =>
      Effect.gen(function* () {
        const [row] = yield* sql.unsafe<EntityRow>(`SELECT ${columns} FROM entity e WHERE e.kind = ? AND e.id = ? AND ${live}`, [kind, id, yield* now]);
        if (row === undefined || (yield* verdicts([row]))[0] !== "eligible") return undefined;
        return { kind: row.kind, id: row.id, scope: row.scope, body: row.body, source: "mirror", readAt: row.readAt, attribution: decodeAttribution(row.attribution), revision: row.revision, conflict: row.conflict === 1, fenceEpoch: row.fenceEpoch, digest: row.digest, retentionClass: row.retentionClass };
      });

    const candidates = (generation: Generation, options: { readonly needle: string; readonly scopes: ReadonlyArray<string>; readonly kinds?: ReadonlyArray<string>; readonly after: number; readonly limit: number }) =>
      Effect.gen(function* () {
        const at = yield* now;
        const visible = `${live} AND e.scope IN (SELECT value FROM json_each(?))${options.kinds === undefined ? "" : " AND +e.kind IN (SELECT value FROM json_each(?))"}`;
        const kinds = options.kinds === undefined ? [] : [JSON.stringify(options.kinds)];
        const fields = "e.entry, e.kind, e.id, e.read_at AS readAt, e.read_at + e.max_age_ms AS expiresAt, e.attribution, e.body_bytes AS bytes, e.revision, e.fence_epoch AS fenceEpoch, e.class AS retentionClass, e.stamp";
        const matched = (slot: Slot): Effect.Effect<ReadonlyArray<CandidateRow>, SqlError.SqlError> => {
          const table = index(slot);
          const isServed = "NOT EXISTS (SELECT 1 FROM search_generation WHERE state = 'validated' AND slot <> ?)";
          return Effect.gen(function* () {
            const rows = yield* sql.unsafe<CandidateRow>(`SELECT ${fields} FROM ${table} JOIN entity e ON e.entry = ${table}.rowid WHERE ${table} MATCH ? AND ${table}.rowid > ? AND ${isServed} AND ${visible} ORDER BY ${table}.rowid LIMIT ?`, [
              `"${options.needle.replaceAll('"', '""')}"`,
              options.after,
              slot,
              at,
              JSON.stringify(options.scopes),
              ...kinds,
              options.limit,
            ]);
            if (rows.length > 0) return rows;
            const [served] = yield* sql<{ readonly slot: Slot }>`SELECT slot FROM search_generation WHERE state = 'validated' AND slot <> ${slot}`;
            return served === undefined ? rows : yield* matched(served.slot);
          });
        };
        const scanning: Effect.Effect<ReadonlyArray<CandidateRow>, SqlError.SqlError> = [...options.needle].length >= 3
          ? matched(generation.slot)
          : sql.unsafe<CandidateRow>(`SELECT ${fields} FROM entity e WHERE e.entry > ? AND (e.text IS NULL OR e.text <> '') AND ${visible} ORDER BY e.entry LIMIT ?`, [
              options.after,
              at,
              JSON.stringify(options.scopes),
              ...kinds,
              options.limit,
            ]);
        const scanned = yield* scanning;
        const answers = yield* verdicts(scanned);
        const rows = scanned.flatMap((row, position): ReadonlyArray<Candidate> => (answers[position] === "eligible" ? [{ ...row, attribution: decodeAttribution(row.attribution) }] : []));
        return { rows, withheld: scanned.length - rows.length, after: scanned.at(-1)?.entry ?? options.after, done: scanned.length < options.limit };
      });

    const body = (candidate: Candidate, scopes: ReadonlyArray<string>) =>
      Effect.map(
        sql<{ readonly body: string }>`SELECT COALESCE(text, body) AS body FROM entity e WHERE entry = ${candidate.entry} AND kind = ${candidate.kind} AND id = ${candidate.id} AND revision = ${candidate.revision} AND read_at = ${candidate.readAt} AND body_bytes = ${candidate.bytes} AND removed_at IS NULL AND ${sql.literal(stays)} AND scope IN (SELECT value FROM json_each(${JSON.stringify(scopes)}))`,
        (rows) => rows[0]?.body,
      );

    const proved = (range: Verified): Effect.Effect<boolean, SqlError.SqlError> =>
      Effect.gen(function* () {
        const { scope, entity, start, end, fenceEpoch, kind } = range;
        if (kind === "searchable") {
          const members = [...new Set(range.members)];
          const [held] = yield* sql<{ readonly live: number }>`SELECT count(*) AS live FROM entity e WHERE kind = ${entity} AND +scope = ${scope} AND class = 'log' AND removed_at IS NULL AND ${sql.literal(stays)} AND id IN (SELECT value FROM json_each(${JSON.stringify(members)}))`;
          if (held?.live !== members.length) return false;
          yield* options.beforeRange ?? Effect.void;
        }
        yield* sql`INSERT INTO coverage (scope, entity, kind, start, end, verified_at, fence_epoch) VALUES (${scope}, ${entity}, ${kind}, ${start}, ${end}, ${yield* now}, ${fenceEpoch})`;
        return true;
      });

    const verified = (range: Verified): Effect.Effect<boolean, SqlError.SqlError | StorageFull> => written(proved(range));

    const committed = (batch: Batch) =>
      Effect.suspend(() => {
        const texts = new Map<number, string | null>();
        const noted = Effect.map((entries: Texts) => entries.forEach((body, entry) => texts.set(entry, body)));
        const commits = makeCommit(sql, numbers, { existing, contradicted, proved, shown: (row) => noted(shown(row)), hidden: (known, row) => noted(hidden(known, row)) });
        return Effect.tap(commits(batch), () => indexed(texts));
      });

    const commit = (batch: Batch): Effect.Effect<Committed, SqlError.SqlError | StorageFull> => written(committed(batch));

    const covers = (scope: string, start: number, end: number, { verifiedSince = Number.MIN_SAFE_INTEGER, kinds }: { readonly verifiedSince?: number | undefined; readonly kinds?: ReadonlyArray<string> | undefined } = {}) =>
      Effect.gen(function* () {
        const recorded = yield* sql<Range>`SELECT scope, entity, start, end, fence_epoch AS fenceEpoch FROM coverage WHERE scope = ${scope} AND kind = 'searchable' AND verified_at >= ${verifiedSince} ORDER BY start`;
        const ranges = recorded.filter(({ entity }) => kinds === undefined || kinds.includes(entity));
        const answers = yield* rangeVerdicts(ranges);
        let reached = start;
        for (const [at, range] of ranges.entries()) {
          if (answers[at] !== "eligible") continue;
          if (range.start > reached) break;
          reached = Math.max(reached, range.end);
        }
        return reached >= end;
      });

    const versions = (scopes: ReadonlyArray<string>) =>
      Effect.map(sql<{ readonly scope: string; readonly version: number }>`SELECT scope, version FROM scope_version WHERE scope IN (SELECT value FROM json_each(${JSON.stringify(scopes)}))`, (rows) => {
        const known = new Map(rows.map(({ scope, version }) => [scope, version]));
        return scopes.map((scope) => known.get(scope) ?? 0);
      });

    const atomically = <A, E, R>(change: Effect.Effect<A, E, R>) => Effect.andThen(purgedBefore, sql.withTransaction(change));

    const present = (candidates: ReadonlyArray<Candidate>): Effect.Effect<ReadonlyArray<boolean>, SqlError.SqlError> =>
      Effect.gen(function* () {
        if (candidates.length === 0) return [];
        const rows = yield* sql.unsafe<{ readonly entry: number; readonly stamp: number | null; readonly expiresAt: number | null }>(
          `SELECT entry, stamp, CASE WHEN class = 'log' THEN NULL ELSE read_at + max_age_ms END AS expiresAt FROM entity e WHERE removed_at IS NULL AND ${stays} AND entry IN (SELECT value FROM json_each(?))`,
          [JSON.stringify(candidates.map((candidate) => candidate.entry))],
        );
        const at = yield* now;
        const live = new Map(rows.map((row) => [row.entry, row]));
        return candidates.map((candidate) => {
          const row = live.get(candidate.entry);
          return row !== undefined && row.stamp === candidate.stamp && (row.expiresAt === null || row.expiresAt > at);
        });
      });

    return { fence: options.fence, active, settled, put, remove, invalidate, get, candidates, body, present, commit, verified, covers, versions, atomically, checked, reindexed, hasRest: () => rest, cleaned: Effect.andThen(tidy.await, clean.await) };
  });

export type Mirror = Effect.Success<ReturnType<typeof makeMirror>>;

export const openMirror = (store: StoreOptions, options: Partial<MirrorOptions> = {}) =>
  Effect.gen(function* () {
    const { sql, thread, whole } = yield* openWithThread(store);
    const mirror = yield* makeMirror({ proven: proverOf(thread), copied: whole, ...options }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    return { sql, mirror };
  });
