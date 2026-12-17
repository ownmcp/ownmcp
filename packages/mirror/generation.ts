import { createHash } from "node:crypto";
import { Clock, Effect, Exit, Fiber, Schema } from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import type { BoundReached, Growth } from "./storage-authority.ts";
import { pragmaNumber } from "./store.ts";
import type { UnicodeService } from "./unicode.ts";

export const slots = ["a", "b"] as const;
export type Slot = (typeof slots)[number];

export const batchRows = 500;

export const text = (slot: Slot) => `search_text_${slot}`;
export const index = (slot: Slot) => `search_${slot}`;
export const dirty = (slot: Slot) => `search_dirty_${slot}`;

export const triggers = (slot: Slot) => [
  `CREATE TRIGGER ${text(slot)}_insert AFTER INSERT ON ${text(slot)} BEGIN INSERT INTO ${index(slot)} (rowid, text) VALUES (new.entry, new.text); END`,
  `CREATE TRIGGER ${text(slot)}_delete AFTER DELETE ON ${text(slot)} BEGIN INSERT INTO ${index(slot)} (${index(slot)}, rowid, text) VALUES ('delete', old.entry, old.text); END`,
  `CREATE TRIGGER ${text(slot)}_update AFTER UPDATE ON ${text(slot)} BEGIN INSERT INTO ${index(slot)} (${index(slot)}, rowid, text) VALUES ('delete', old.entry, old.text); INSERT INTO ${index(slot)} (rowid, text) VALUES (new.entry, new.text); END`,
];

export const slotSchema = (slot: Slot) => [
  `CREATE TABLE ${text(slot)} (entry INTEGER PRIMARY KEY, text TEXT NOT NULL)`,
  `CREATE VIRTUAL TABLE ${index(slot)} USING fts5(text, content='${text(slot)}', content_rowid='entry', tokenize='trigram case_sensitive 1', detail=full)`,
  ...triggers(slot),
  `CREATE TABLE ${dirty(slot)} (entry INTEGER PRIMARY KEY)`,
];

export interface Versions {
  readonly icu: string;
  readonly unicode: string;
  readonly data: string;
  readonly dataSha256: string;
}

export interface Generation extends Versions {
  readonly slot: Slot;
}

const GenerationRow = Schema.Struct({
  slot: Schema.Literals(slots),
  state: Schema.Literals(["building", "validated", "failed"]),
  icu: Schema.String,
  unicode: Schema.String,
  data: Schema.String,
  dataSha256: Schema.String,
  cursor: Schema.NullOr(Schema.Number),
});
export type GenerationRow = typeof GenerationRow.Type;
const decodeRow = Schema.decodeUnknownSync(GenerationRow);

export class SearchUnavailable extends Schema.TaggedError<SearchUnavailable>()("SearchUnavailable", {
  reason: Schema.Literals(["Rebuilding", "GenerationFailed"]),
  detail: Schema.String,
}) {}

export type CommitPoint = "C0" | `C${number}` | "before C*" | "C*";
export type AtCommitPoint = (point: CommitPoint, slot: Slot) => Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
export type Settled = "current" | "rebuilt" | "failed";

type Written = <A, E>(change: Effect.Effect<A, E>) => Effect.Effect<A, E | SqlError.SqlError>;

export interface RebuildGrowth {
  readonly reserve: Growth["reserve"];
  readonly pool: string;
}

export const indexFactor = 8;

export const versionsOf = (unicode: UnicodeService): Versions => ({ ...unicode.info.versions, dataSha256: unicode.info.dataSha256 });

const same = (left: Versions, right: Versions) => left.icu === right.icu && left.unicode === right.unicode && left.data === right.data && left.dataSha256 === right.dataSha256;

export const generationRows = (sql: SqlClient.SqlClient) =>
  Effect.map(sql<object>`SELECT slot, state, icu, unicode, data, data_sha256 AS dataSha256, cursor FROM search_generation ORDER BY slot`, (rows) => rows.map((row) => decodeRow(row)));

export const unindexed = (sql: SqlClient.SqlClient, entry: number) => Effect.forEach(slots, (slot) => sql`DELETE FROM ${sql(text(slot))} WHERE entry = ${entry}`, { discard: true });

export const slotDigest = (sql: SqlClient.SqlClient, slot: Slot) =>
  Effect.gen(function* () {
    const hash = createHash("sha256");
    const tables = [
      [text(slot), "entry"],
      [`${index(slot)}_data`, "id"],
      [`${index(slot)}_idx`, "segid, term"],
      [`${index(slot)}_docsize`, "id"],
      [`${index(slot)}_config`, "k"],
      [dirty(slot), "entry"],
    ] as const;
    for (const [table, order] of tables) {
      for (const row of yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY ${order}`)) {
        hash.update(table);
        for (const value of Object.values(row)) hash.update(value instanceof Uint8Array ? Buffer.from(value).toString("hex") : JSON.stringify(value));
      }
    }
    hash.update(JSON.stringify((yield* generationRows(sql)).find((row) => row.slot === slot) ?? null));
    return hash.digest("hex");
  });

const unchanged: AtCommitPoint = () => Effect.void;

export const makeGenerations = (sql: SqlClient.SqlClient, unicode: UnicodeService, written: Written, growth?: RebuildGrowth) => {
  const loaded = versionsOf(unicode);
  const now = Clock.currentTimeMillis;
  const rows = generationRows(sql);

  const upserted = (slot: Slot, entry: number, body: string) =>
    sql`INSERT INTO ${sql(text(slot))} (entry, text) VALUES (${entry}, ${unicode.nfc(body).text}) ON CONFLICT (entry) DO UPDATE SET text = excluded.text WHERE text IS NOT excluded.text`;

  const created = written(
    Effect.gen(function* () {
      if ((yield* rows).length > 0) return;
      yield* sql`INSERT INTO search_generation (slot, state, icu, unicode, data, data_sha256, cursor, built_at) VALUES ('a', 'validated', ${loaded.icu}, ${loaded.unicode}, ${loaded.data}, ${loaded.dataSha256}, NULL, ${yield* now})`;
    }),
  );

  const active: Effect.Effect<Generation, SearchUnavailable | SqlError.SqlError> = Effect.gen(function* () {
    const all = yield* rows;
    const validated = all.find(({ state }) => state === "validated");
    if (validated !== undefined && same(validated, loaded)) return { slot: validated.slot, icu: validated.icu, unicode: validated.unicode, data: validated.data, dataSha256: validated.dataSha256 };
    if (all.some((row) => row.state === "failed" && same(row, loaded)))
      return yield* new SearchUnavailable({ reason: "GenerationFailed", detail: `the search generation under ICU ${loaded.icu} data ${loaded.data} failed its validation` });
    if (validated !== undefined || all.some((row) => row.state === "building" && same(row, loaded)))
      return yield* new SearchUnavailable({ reason: "Rebuilding", detail: `the index is rebuilding for ICU ${loaded.icu} data ${loaded.data}` });
    return yield* new SearchUnavailable({ reason: "GenerationFailed", detail: "no search generation of this store is validated" });
  });

  const indexed = (entry: number, body: string) =>
    Effect.gen(function* () {
      for (const generation of yield* rows) {
        if (generation.state === "validated" && same(generation, loaded)) {
          yield* upserted(generation.slot, entry, body);
        } else {
          yield* sql`DELETE FROM ${sql(text(generation.slot))} WHERE entry = ${entry}`;
          yield* sql`INSERT OR IGNORE INTO ${sql(dirty(generation.slot))} (entry) VALUES (${entry})`;
        }
      }
    });

  const refreshed = (slot: Slot, limit: number) =>
    Effect.gen(function* () {
      const batch = yield* sql<{ readonly entry: number; readonly body: string | null }>`SELECT d.entry, COALESCE(e.text, e.body) AS body FROM ${sql(dirty(slot))} d LEFT JOIN entity e ON e.entry = d.entry AND e.removed_at IS NULL ORDER BY d.entry LIMIT ${limit}`;
      for (const { entry, body } of batch) {
        if (body === null) yield* sql`DELETE FROM ${sql(text(slot))} WHERE entry = ${entry}`;
        else yield* upserted(slot, entry, body);
        yield* sql`DELETE FROM ${sql(dirty(slot))} WHERE entry = ${entry}`;
      }
      return batch.length;
    });

  const drained = (slot: Slot) =>
    Effect.gen(function* () {
      let count = batchRows;
      while (count === batchRows) count = yield* written(refreshed(slot, batchRows));
    });

  const emptied = (slot: Slot) =>
    written(
      Effect.gen(function* () {
        for (const name of ["insert", "update", "delete"]) yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${text(slot)}_${name}`);
        yield* sql`DELETE FROM ${sql(text(slot))}`;
        yield* sql.unsafe(`INSERT INTO ${index(slot)} (${index(slot)}) VALUES ('delete-all')`);
        yield* sql`DELETE FROM ${sql(dirty(slot))}`;
        for (const statement of triggers(slot)) yield* sql.unsafe(statement);
        yield* sql`INSERT INTO search_generation (slot, state, icu, unicode, data, data_sha256, cursor, built_at) VALUES (${slot}, 'building', ${loaded.icu}, ${loaded.unicode}, ${loaded.data}, ${loaded.dataSha256}, 0, ${yield* now})
          ON CONFLICT (slot) DO UPDATE SET state = excluded.state, icu = excluded.icu, unicode = excluded.unicode, data = excluded.data, data_sha256 = excluded.data_sha256, cursor = excluded.cursor, built_at = excluded.built_at`;
      }),
    );

  const advanced = (slot: Slot) =>
    written(
      Effect.gen(function* () {
        const [generation] = yield* sql<{ readonly cursor: number | null }>`SELECT cursor FROM search_generation WHERE slot = ${slot} AND state = 'building'`;
        if (generation === undefined || generation.cursor === null) return false;
        const batch = yield* sql<{ readonly entry: number; readonly body: string }>`SELECT entry, COALESCE(text, body) AS body FROM entity WHERE entry > ${generation.cursor} AND removed_at IS NULL ORDER BY entry LIMIT ${batchRows}`;
        const last = batch.at(-1);
        if (last === undefined) return false;
        for (const { entry, body } of batch) yield* upserted(slot, entry, body);
        yield* sql`UPDATE search_generation SET cursor = ${last.entry} WHERE slot = ${slot}`;
        return true;
      }),
    );

  const committed = (slot: Slot, grown: Effect.Effect<void, BoundReached | SqlError.SqlError>) =>
    written(
      Effect.gen(function* () {
        yield* refreshed(slot, -1);
        yield* grown;
        const integrity = yield* Effect.exit(sql.unsafe(`INSERT INTO ${index(slot)} (${index(slot)}, rank) VALUES ('integrity-check', 1)`));
        const [counted] = yield* sql<{ readonly texts: number; readonly live: number }>`SELECT (SELECT count(*) FROM ${sql(text(slot))}) AS texts, (SELECT count(*) FROM entity WHERE removed_at IS NULL) AS live`;
        if (Exit.isFailure(integrity) || counted === undefined || counted.texts !== counted.live) {
          yield* sql`UPDATE search_generation SET state = 'failed', cursor = NULL WHERE slot = ${slot}`;
          return false;
        }
        yield* sql`UPDATE search_generation SET state = 'building', cursor = NULL WHERE state = 'validated' AND slot <> ${slot}`;
        yield* sql`UPDATE search_generation SET state = 'validated', cursor = NULL, built_at = ${yield* now} WHERE slot = ${slot}`;
        return true;
      }),
    );

  const pageBytes = Effect.map(Effect.all([pragmaNumber(sql, "page_count"), pragmaNumber(sql, "page_size")]), ([count, size]) => count * size);
  const liveBytes = Effect.map(sql<{ readonly bytes: number }>`SELECT coalesce(sum(body_bytes), 0) AS bytes FROM entity WHERE removed_at IS NULL`, ([row]) => row?.bytes ?? 0);

  const growing = Effect.gen(function* () {
    if (growth === undefined) return Effect.void;
    const { pool } = growth;
    const reservation = yield* growth.reserve({ operation: "index rebuild", purpose: "optional", peak: [{ pool, bytes: indexFactor * (yield* liveBytes) }] });
    let counted = yield* pageBytes;
    return Effect.gen(function* () {
      const now = yield* pageBytes;
      if (now > counted) yield* reservation.grew(pool, now - counted);
      counted = Math.max(counted, now);
    });
  });

  const rebuilt = (slot: Slot, fresh: boolean, atCommitPoint: AtCommitPoint) =>
    Effect.scoped(Effect.gen(function* () {
      const grown = yield* growing;
      const reached = (point: CommitPoint) => Effect.provideService(atCommitPoint(point, slot), SqlClient.SqlClient, sql);
      const at = (point: CommitPoint) => Effect.andThen(grown, reached(point));
      if (fresh) {
        yield* emptied(slot);
        yield* at("C0");
      }
      let batches = 0;
      while (yield* advanced(slot)) {
        batches += 1;
        yield* at(`C${batches}`);
      }
      yield* drained(slot);
      yield* at("before C*");
      if (!(yield* committed(slot, grown))) return "failed" as const;
      yield* reached("C*");
      return "rebuilt" as const;
    }));

  const prepared = (at: AtCommitPoint) =>
    Effect.gen(function* () {
      const all = yield* rows;
      const own = all.find((row) => row.state !== "validated" && same(row, loaded));
      if (own?.state === "failed") return "failed" as const;
      const free = slots.find((slot) => all.find((row) => row.slot === slot)?.state !== "validated") ?? "a";
      return yield* rebuilt(own?.slot ?? free, own === undefined, at);
    });

  const opened = (at: AtCommitPoint = unchanged) =>
    Effect.gen(function* () {
      yield* created;
      const current = (yield* rows).find((row) => row.state === "validated" && same(row, loaded));
      if (current !== undefined) {
        yield* drained(current.slot);
        return Effect.succeed<Settled>("current");
      }
      return Fiber.join(yield* Effect.forkScoped(prepared(at)));
    });

  const checked = Effect.gen(function* () {
    const generation = yield* active;
    const outcome = yield* Effect.exit(sql.unsafe(`INSERT INTO ${index(generation.slot)} (${index(generation.slot)}, rank) VALUES ('integrity-check', 1)`));
    if (Exit.isSuccess(outcome)) return true;
    yield* sql`UPDATE search_generation SET state = 'failed' WHERE slot = ${generation.slot}`;
    return false;
  });

  const reindexed = (slot: Slot) => Effect.map(rebuilt(slot, true, unchanged), (outcome) => outcome === "rebuilt");

  return { active, indexed, opened, checked, reindexed };
};
