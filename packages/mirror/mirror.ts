import { Clock, Effect, Exit, Schema } from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import type { Migrations } from "./store.ts";
import { Unicode, type UnicodeService } from "./unicode.ts";

export const Author = Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) });
export const Attribution = Schema.Struct({ author: Schema.NullOr(Author) });
export type Attribution = typeof Attribution.Type;

const attributionJson = Schema.fromJsonString(Attribution);
const decodeAttribution = Schema.decodeUnknownSync(attributionJson);
const encodeAttribution = Schema.encodeSync(attributionJson);

export const slots = ["a", "b"] as const;
export type Slot = (typeof slots)[number];
const decodeSlot = Schema.decodeUnknownSync(Schema.Literals(slots));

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
}

type CandidateRow = Omit<Candidate, "attribution"> & { readonly attribution: string };

export interface Versions {
  readonly icu: string;
  readonly unicode: string;
  readonly data: string;
  readonly dataSha256: string;
}

export interface Generation extends Versions {
  readonly slot: Slot;
}

export class SearchUnavailable extends Schema.TaggedError<SearchUnavailable>()("SearchUnavailable", {
  reason: Schema.Literals(["Rebuilding", "GenerationFailed"]),
  detail: Schema.String,
}) {}

const run = (...lines: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const line of lines) yield* sql.unsafe(line);
  });

const text = (slot: Slot) => `search_text_${slot}`;
const index = (slot: Slot) => `search_${slot}`;
const dirty = (slot: Slot) => `search_dirty_${slot}`;

const triggers = (slot: Slot) => [
  `CREATE TRIGGER ${text(slot)}_insert AFTER INSERT ON ${text(slot)} BEGIN INSERT INTO ${index(slot)} (rowid, text) VALUES (new.entry, new.text); END`,
  `CREATE TRIGGER ${text(slot)}_delete AFTER DELETE ON ${text(slot)} BEGIN INSERT INTO ${index(slot)} (${index(slot)}, rowid, text) VALUES ('delete', old.entry, old.text); END`,
  `CREATE TRIGGER ${text(slot)}_update AFTER UPDATE ON ${text(slot)} BEGIN INSERT INTO ${index(slot)} (${index(slot)}, rowid, text) VALUES ('delete', old.entry, old.text); INSERT INTO ${index(slot)} (rowid, text) VALUES (new.entry, new.text); END`,
];

const slotSchema = (slot: Slot) => [
  `CREATE TABLE ${text(slot)} (entry INTEGER PRIMARY KEY, text TEXT NOT NULL)`,
  `CREATE VIRTUAL TABLE ${index(slot)} USING fts5(text, content='${text(slot)}', content_rowid='entry', tokenize='trigram case_sensitive 1', detail=full)`,
  ...triggers(slot),
  `CREATE TABLE ${dirty(slot)} (entry INTEGER PRIMARY KEY)`,
];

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
} satisfies Migrations;

export const versionsOf = (unicode: UnicodeService): Versions => ({ ...unicode.info.versions, dataSha256: unicode.info.dataSha256 });

const same = (left: Versions, right: Versions) => left.icu === right.icu && left.unicode === right.unicode && left.data === right.data && left.dataSha256 === right.dataSha256;

const live = "e.removed_at IS NULL AND (e.class = 'log' OR e.read_at + e.max_age_ms > ?)";

interface EntityRow {
  readonly entry: number;
  readonly kind: string;
  readonly id: string;
  readonly scope: string;
  readonly readAt: number;
  readonly attribution: string;
  readonly body: string;
  readonly revision: number;
  readonly removedAt: number | null;
  readonly conflict: number;
}

const stale = (known: EntityRow | undefined, revision: number) => known !== undefined && (revision < known.revision || (known.removedAt !== null && revision <= known.revision));

const columns = "e.entry, e.kind, e.id, e.scope, e.read_at AS readAt, e.attribution, e.body, e.revision, e.removed_at AS removedAt, e.conflict";

export const makeMirror = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const unicode = yield* Unicode;
  const loaded = versionsOf(unicode);
  const now = Clock.currentTimeMillis;

  const generations = Effect.map(
    sql<Versions & { readonly slot: string; readonly state: string }>`SELECT slot, state, icu, unicode, data, data_sha256 AS dataSha256 FROM search_generation ORDER BY slot`,
    (rows) => rows.map((row) => ({ ...row, slot: decodeSlot(row.slot) })),
  );

  yield* sql.withTransaction(
    Effect.gen(function* () {
      if ((yield* generations).length > 0) return;
      yield* sql`INSERT INTO search_generation (slot, state, icu, unicode, data, data_sha256, cursor, built_at) VALUES ('a', 'validated', ${loaded.icu}, ${loaded.unicode}, ${loaded.data}, ${loaded.dataSha256}, NULL, ${yield* now})`;
    }),
  );

  for (const slot of slots) {
    const setting = yield* sql<{ readonly v: number }>`SELECT v FROM ${sql(`${index(slot)}_config`)} WHERE k = 'secure-delete'`;
    if (setting[0]?.v === 1) continue;
    yield* sql.unsafe(`INSERT INTO ${index(slot)} (${index(slot)}, rank) VALUES ('secure-delete', 1)`);
    yield* sql.unsafe(`INSERT INTO ${index(slot)} (${index(slot)}) VALUES ('optimize')`);
  }

  const active: Effect.Effect<Generation, SearchUnavailable | SqlError.SqlError> = Effect.gen(function* () {
    const validated = (yield* generations).find(({ state }) => state === "validated");
    if (validated === undefined) return yield* new SearchUnavailable({ reason: "GenerationFailed", detail: "no search generation of this store is validated" });
    if (!same(validated, loaded))
      return yield* new SearchUnavailable({ reason: "Rebuilding", detail: `the index holds ICU ${validated.icu} data ${validated.data}, and the engine loads ICU ${loaded.icu} data ${loaded.data}` });
    return { slot: validated.slot, icu: validated.icu, unicode: validated.unicode, data: validated.data, dataSha256: validated.dataSha256 };
  });

  const indexed = (entry: number, body: string) =>
    Effect.gen(function* () {
      const normalized = unicode.nfc(body).text;
      for (const generation of yield* generations) {
        if (generation.state === "validated" && same(generation, loaded)) {
          yield* sql`INSERT INTO ${sql(text(generation.slot))} (entry, text) VALUES (${entry}, ${normalized}) ON CONFLICT (entry) DO UPDATE SET text = excluded.text WHERE text IS NOT excluded.text`;
        } else {
          yield* sql`DELETE FROM ${sql(text(generation.slot))} WHERE entry = ${entry}`;
          yield* sql`INSERT OR IGNORE INTO ${sql(dirty(generation.slot))} (entry) VALUES (${entry})`;
        }
      }
    });

  const unindexed = (entry: number) => Effect.forEach(slots, (slot) => sql`DELETE FROM ${sql(text(slot))} WHERE entry = ${entry}`, { discard: true });

  const purged = Effect.gen(function* () {
    const expired = yield* sql<{ readonly entry: number }>`SELECT entry FROM entity WHERE class = 'cache' AND removed_at IS NULL AND read_at + max_age_ms <= ${yield* now}`;
    for (const { entry } of expired) {
      yield* unindexed(entry);
      yield* sql`DELETE FROM entity WHERE entry = ${entry}`;
    }
  });

  const written = <A, E>(change: Effect.Effect<A, E>) => sql.withTransaction(Effect.andThen(purged, change));

  yield* written(Effect.void);

  const existing = (kind: string, id: string) => Effect.map(sql<EntityRow>`SELECT ${sql.literal(columns)} FROM entity e WHERE e.kind = ${kind} AND e.id = ${id}`, (rows) => rows[0]);

  const put = (observation: Observation): Effect.Effect<Written, SqlError.SqlError> =>
    written(
      Effect.gen(function* () {
        const { kind, id, retention, revision, body } = observation;
        const known = yield* existing(kind, id);
        if (stale(known, revision)) return "stale";
        if (retention.class === "cache" && (retention.maxAgeMs <= 0 || observation.readAt + retention.maxAgeMs <= (yield* now))) {
          if (known !== undefined && known.removedAt === null) {
            yield* unindexed(known.entry);
            yield* sql`DELETE FROM entity WHERE entry = ${known.entry}`;
          }
          return "discarded";
        }
        if (known !== undefined && revision === known.revision) {
          if (known.body === body) {
            yield* sql`UPDATE entity SET read_at = ${observation.readAt}, attribution = ${encodeAttribution(observation.attribution)} WHERE entry = ${known.entry}`;
            return "unchanged";
          }
          yield* sql`UPDATE entity SET conflict = 1 WHERE entry = ${known.entry}`;
          return "conflict";
        }
        const maxAge = retention.class === "cache" ? retention.maxAgeMs : null;
        const [stored] = yield* sql<{ readonly entry: number }>`
          INSERT INTO entity (kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision, removed_at, conflict)
          VALUES (${kind}, ${id}, ${observation.scope}, ${retention.class}, ${maxAge}, ${observation.readAt}, ${encodeAttribution(observation.attribution)}, ${body}, ${Buffer.byteLength(body, "utf8")}, ${revision}, NULL, 0)
          ON CONFLICT (kind, id) DO UPDATE SET scope = excluded.scope, class = excluded.class, max_age_ms = excluded.max_age_ms, read_at = excluded.read_at,
            attribution = excluded.attribution, body = excluded.body, body_bytes = excluded.body_bytes, revision = excluded.revision, removed_at = NULL, conflict = 0
          RETURNING entry`;
        if (stored === undefined) return yield* Effect.die(new Error("the entity insert returned no entry"));
        yield* indexed(stored.entry, body);
        return "stored";
      }),
    );

  const remove = (kind: string, id: string, scope: string, revision: number): Effect.Effect<Written, SqlError.SqlError> =>
    written(
      Effect.gen(function* () {
        const known = yield* existing(kind, id);
        if (stale(known, revision)) return "stale";
        const at = yield* now;
        if (known === undefined) {
          yield* sql`INSERT INTO entity (kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision, removed_at) VALUES (${kind}, ${id}, ${scope}, 'log', NULL, ${at}, ${encodeAttribution({ author: null })}, '', 0, ${revision}, ${at})`;
          return "stored";
        }
        yield* unindexed(known.entry);
        yield* sql`UPDATE entity SET body = '', body_bytes = 0, revision = ${revision}, removed_at = ${at}, conflict = 0 WHERE entry = ${known.entry}`;
        return "stored";
      }),
    );

  const invalidate = (kind: string, id: string) =>
    written(
      Effect.gen(function* () {
        const known = yield* sql<{ readonly entry: number }>`SELECT entry FROM entity WHERE kind = ${kind} AND id = ${id} AND class = 'cache' AND removed_at IS NULL`;
        for (const { entry } of known) {
          yield* unindexed(entry);
          yield* sql`DELETE FROM entity WHERE entry = ${entry}`;
        }
      }),
    );

  const get = (kind: string, id: string): Effect.Effect<Mirrored | undefined, SqlError.SqlError> =>
    Effect.gen(function* () {
      const [row] = yield* sql.unsafe<EntityRow>(`SELECT ${columns} FROM entity e WHERE e.kind = ? AND e.id = ? AND ${live}`, [kind, id, yield* now]);
      if (row === undefined) return undefined;
      return { kind: row.kind, id: row.id, scope: row.scope, body: row.body, source: "mirror", readAt: row.readAt, attribution: decodeAttribution(row.attribution), revision: row.revision, conflict: row.conflict === 1 };
    });

  const candidates = (generation: Generation, options: { readonly needle: string; readonly scopes: ReadonlyArray<string>; readonly after: number; readonly limit: number }) =>
    Effect.gen(function* () {
      const at = yield* now;
      const filter = `e.entry > ? AND ${live} AND e.scope IN (SELECT value FROM json_each(?))`;
      const fields = "e.entry, e.kind, e.id, e.read_at AS readAt, e.read_at + e.max_age_ms AS expiresAt, e.attribution, e.body_bytes AS bytes, e.revision";
      const rows = yield* ([...options.needle].length >= 3
        ? sql.unsafe<CandidateRow>(`SELECT ${fields} FROM ${index(generation.slot)} JOIN entity e ON e.entry = ${index(generation.slot)}.rowid WHERE ${index(generation.slot)} MATCH ? AND ${filter} ORDER BY e.entry LIMIT ?`, [
            `"${options.needle.replaceAll('"', '""')}"`,
            options.after,
            at,
            JSON.stringify(options.scopes),
            options.limit,
          ])
        : sql.unsafe<CandidateRow>(`SELECT ${fields} FROM entity e WHERE ${filter} ORDER BY e.entry LIMIT ?`, [options.after, at, JSON.stringify(options.scopes), options.limit]));
      return rows.map((row): Candidate => ({ ...row, attribution: decodeAttribution(row.attribution) }));
    });

  const body = (candidate: Candidate, scopes: ReadonlyArray<string>) =>
    Effect.map(
      sql<{ readonly body: string }>`SELECT body FROM entity WHERE entry = ${candidate.entry} AND kind = ${candidate.kind} AND id = ${candidate.id} AND revision = ${candidate.revision} AND read_at = ${candidate.readAt} AND body_bytes = ${candidate.bytes} AND removed_at IS NULL AND scope IN (SELECT value FROM json_each(${JSON.stringify(scopes)}))`,
      (rows) => rows[0]?.body,
    );

  const occurrence = (scope: string, occurrenceId: string, kind: string, id: string) =>
    written(
      Effect.gen(function* () {
        const [known] = yield* sql<{ readonly position: number }>`SELECT position FROM occurrence WHERE scope = ${scope} AND occurrence_id = ${occurrenceId}`;
        if (known !== undefined) return known.position;
        const position = (yield* checkpoint(scope)) + 1;
        yield* sql`INSERT INTO occurrence (scope, occurrence_id, position, kind, id) VALUES (${scope}, ${occurrenceId}, ${position}, ${kind}, ${id})`;
        yield* sql`INSERT INTO checkpoint (scope, head) VALUES (${scope}, ${position}) ON CONFLICT (scope) DO UPDATE SET head = excluded.head`;
        return position;
      }),
    );

  const checkpoint = (scope: string) => Effect.map(sql<{ readonly head: number }>`SELECT head FROM checkpoint WHERE scope = ${scope}`, (rows) => rows[0]?.head ?? 0);

  const verified = (scope: string, start: number, end: number) =>
    written(Effect.flatMap(now, (at) => sql`INSERT INTO coverage (scope, start, end, verified_at) VALUES (${scope}, ${start}, ${end}, ${at})`));

  const covers = (scope: string, start: number, end: number) =>
    Effect.map(sql<{ readonly start: number; readonly end: number }>`SELECT start, end FROM coverage WHERE scope = ${scope} ORDER BY start`, (intervals) => {
      let reached = start;
      for (const interval of intervals) {
        if (interval.start > reached) break;
        reached = Math.max(reached, interval.end);
      }
      return reached >= end;
    });

  const checked = Effect.gen(function* () {
    const generation = yield* active;
    const outcome = yield* Effect.exit(sql.unsafe(`INSERT INTO ${index(generation.slot)} (${index(generation.slot)}, rank) VALUES ('integrity-check', 1)`));
    if (Exit.isSuccess(outcome)) return true;
    yield* sql`UPDATE search_generation SET state = 'failed' WHERE slot = ${generation.slot}`;
    return false;
  });

  const reindexed = (slot: Slot) =>
    written(
      Effect.gen(function* () {
        const generation = (yield* generations).find((candidate) => candidate.slot === slot);
        if (generation === undefined || !same(generation, loaded)) return false;
        for (const name of ["insert", "update", "delete"]) yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${text(slot)}_${name}`);
        yield* sql`DELETE FROM ${sql(text(slot))}`;
        const rows = yield* sql.unsafe<{ readonly entry: number; readonly body: string }>(`SELECT e.entry, e.body FROM entity e WHERE ${live}`, [yield* now]);
        for (const row of rows) yield* sql`INSERT INTO ${sql(text(slot))} (entry, text) VALUES (${row.entry}, ${unicode.nfc(row.body).text})`;
        yield* sql`DELETE FROM ${sql(dirty(slot))}`;
        for (const statement of triggers(slot)) yield* sql.unsafe(statement);
        yield* sql.unsafe(`INSERT INTO ${index(slot)} (${index(slot)}) VALUES ('rebuild')`);
        const integrity = yield* Effect.exit(sql.unsafe(`INSERT INTO ${index(slot)} (${index(slot)}, rank) VALUES ('integrity-check', 1)`));
        const [counted] = yield* sql<{ readonly texts: number }>`SELECT count(*) AS texts FROM ${sql(text(slot))}`;
        if (Exit.isFailure(integrity) || counted?.texts !== rows.length) return false;
        yield* sql`UPDATE search_generation SET state = 'validated' WHERE slot = ${slot} AND state = 'failed'`;
        return true;
      }),
    );

  return { active, put, remove, invalidate, get, candidates, body, occurrence, checkpoint, verified, covers, checked, reindexed };
});

export type Mirror = Effect.Success<typeof makeMirror>;
