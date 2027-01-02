import { createHash } from "node:crypto";
import { Clock, Effect, Exit, Fiber, Schema, Semaphore } from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import type { BoundReached, Growth } from "./storage-authority.ts";
import { segmentsIn, structureRow, withoutUnfinishedMerges } from "./segments.ts";
import { dirty, index, type Slot, slots, text } from "./slot.ts";
import { pragmaNumber } from "./store.ts";
import { joinedPages } from "./store-settings.ts";
import type { Answer } from "./store-worker.ts";
import type { UnicodeService } from "./unicode.ts";

export const batchRows = 500;
export const largeDeletion = 10;

const blockRows = 100;
const mostSegments = 16;
const passedRows = 2_000;
const batchBytes = 65_536;
const removedBytes = 262_144;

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

export type CommitPoint = "C0" | `C${number}` | `emptied ${number}` | `joined ${number}` | "before C*" | `caught up ${number}` | "C*";
export type AtCommitPoint = (point: CommitPoint, slot: Slot) => Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
type Reached = (point: CommitPoint) => Effect.Effect<void, BoundReached | SqlError.SqlError>;

export type Settled = "current" | "rebuilt" | "failed" | "unproven";

type Written = <A, E>(change: Effect.Effect<A, E>) => Effect.Effect<A, E | SqlError.SqlError>;

export const restingAfter = <A, E, R>(step: Effect.Effect<A, E, R>) => Effect.flatMap(Effect.timed(step), ([took, value]) => Effect.as(Effect.sleep(took), value));

export interface RebuildGrowth {
  readonly reserve: Growth["reserve"];
  readonly pool: string;
}

export const indexFactor = 8;

export const versionsOf = (unicode: UnicodeService): Versions => ({ ...unicode.info.versions, dataSha256: unicode.info.dataSha256 });

const same = (left: Versions, right: Versions) => left.icu === right.icu && left.unicode === right.unicode && left.data === right.data && left.dataSha256 === right.dataSha256;

export const generationRows = (sql: SqlClient.SqlClient) =>
  Effect.map(sql<object>`SELECT slot, state, icu, unicode, data, data_sha256 AS dataSha256, cursor FROM search_generation ORDER BY slot`, (rows) => rows.map((row) => decodeRow(row)));

interface Sized {
  readonly entry: number;
  readonly bytes: number;
}

export type Texts = ReadonlyMap<number, string | null>;

const careful = { "secure-delete": 1, automerge: 4, crisismerge: 16 };
const hasty = { "secure-delete": 0, automerge: 64, crisismerge: 1_999 };
const filling = { automerge: 0, crisismerge: 1_999 };

const configured = (sql: SqlClient.SqlClient, slot: Slot, options: Readonly<Record<string, number>>) =>
  Effect.forEach(Object.entries(options), ([name, value]) => sql.unsafe(`INSERT INTO ${index(slot)} (${index(slot)}, rank) VALUES ('${name}', ${value})`), { discard: true });

const isMarked = (sql: SqlClient.SqlClient, slot: Slot) =>
  Effect.map(sql<{ readonly v: number }>`SELECT v FROM ${sql(`${index(slot)}_config`)} WHERE k = 'secure-delete'`, ([setting]) => setting?.v !== 1);

export const isEmptying = (sql: SqlClient.SqlClient, slot: Slot) =>
  Effect.map(sql`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ${`${text(slot)}_insert`}`, (found) => found.length === 0);

const structureOf = (sql: SqlClient.SqlClient, slot: Slot) =>
  Effect.map(sql<{ readonly block: Uint8Array }>`SELECT block FROM ${sql(`${index(slot)}_data`)} WHERE id = ${structureRow}`, ([row]) => row?.block ?? new Uint8Array());

const marked = (sql: SqlClient.SqlClient, slot: Slot) =>
  Effect.gen(function* () {
    yield* configured(sql, slot, { ...hasty, merge: 0 });
    yield* sql`UPDATE ${sql(`${index(slot)}_data`)} SET block = ${withoutUnfinishedMerges(yield* structureOf(sql, slot))} WHERE id = ${structureRow}`;
  });

const within = <Row extends { readonly bytes: number }>(rows: ReadonlyArray<Row>, most: number): ReadonlyArray<Row> => {
  let bytes = 0;
  const end = rows.findIndex((row, at) => (bytes += row.bytes) > most && at > 0);
  return end < 0 ? rows : rows.slice(0, end);
};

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

export interface GenerationOptions {
  readonly proven: (slot: Slot) => Effect.Effect<Answer>;
  readonly copied?: Effect.Effect<void>;
  readonly growth?: RebuildGrowth | undefined;
  readonly onMarked?: Effect.Effect<void>;
}

export const makeGenerations = (sql: SqlClient.SqlClient, unicode: UnicodeService, written: Written, { proven, copied = Effect.void, growth, onMarked = Effect.void }: GenerationOptions) => {
  const loaded = versionsOf(unicode);
  const now = Clock.currentTimeMillis;
  const rows = generationRows(sql);

  const oneAtATime = Semaphore.makeUnsafe(1).withPermit;

  let catchingUp: Slot | undefined;

  const patient: Written = (change) => Effect.andThen(copied, written(change));
  const resting: Written = (change) => Effect.andThen(copied, restingAfter(written(change)));

  const isCurrent = (row: GenerationRow) => row.state === "validated" && same(row, loaded);

  const stored = (slot: Slot, texts: Texts) =>
    Effect.gen(function* () {
      const ordered = [...texts].toSorted(([left], [right]) => left - right).map(([entry, body]) => [entry, body === null ? null : unicode.nfc(body).text]);
      const given = sql`json_each(${JSON.stringify(ordered)}) n`;
      if (texts.size > largeDeletion && !(yield* isMarked(sql, slot))) {
        const [left] = yield* sql<{ readonly texts: number }>`SELECT count(*) AS texts FROM ${given} CROSS JOIN ${sql(text(slot))} t ON t.entry = n.value ->> 0 WHERE t.text IS NOT n.value ->> 1`;
        if ((left?.texts ?? 0) > largeDeletion) yield* marked(sql, slot);
      }
      if (ordered.some(([, body]) => body === null)) yield* sql`DELETE FROM ${sql(text(slot))} WHERE entry IN (SELECT n.value ->> 0 FROM ${given} WHERE n.value ->> 1 IS NULL)`;
      if (ordered.some(([, body]) => body !== null)) yield* sql`INSERT INTO ${sql(text(slot))} (entry, text) SELECT n.value ->> 0, n.value ->> 1 FROM ${given} WHERE n.value ->> 1 IS NOT NULL ON CONFLICT (entry) DO UPDATE SET text = excluded.text WHERE text IS NOT excluded.text`;
    });

  const created = written(
    Effect.gen(function* () {
      if ((yield* rows).length > 0) return;
      yield* sql`INSERT INTO search_generation (slot, state, icu, unicode, data, data_sha256, cursor, built_at) VALUES ('a', 'validated', ${loaded.icu}, ${loaded.unicode}, ${loaded.data}, ${loaded.dataSha256}, NULL, ${yield* now})`;
    }),
  );

  const active: Effect.Effect<Generation, SearchUnavailable | SqlError.SqlError> = Effect.gen(function* () {
    const all = yield* rows;
    const validated = all.find(({ state }) => state === "validated");
    if (validated !== undefined && isCurrent(validated)) return { slot: validated.slot, icu: validated.icu, unicode: validated.unicode, data: validated.data, dataSha256: validated.dataSha256 };
    if (all.some((row) => row.state === "failed" && same(row, loaded)))
      return yield* new SearchUnavailable({ reason: "GenerationFailed", detail: `the search generation under ICU ${loaded.icu} data ${loaded.data} failed its validation` });
    if (validated !== undefined || all.some((row) => row.state === "building" && same(row, loaded)))
      return yield* new SearchUnavailable({ reason: "Rebuilding", detail: `the index is rebuilding for ICU ${loaded.icu} data ${loaded.data}` });
    return yield* new SearchUnavailable({ reason: "GenerationFailed", detail: "no search generation of this store is validated" });
  });

  const indexed = (texts: Texts) =>
    Effect.gen(function* () {
      if (texts.size === 0) return;
      const generations = yield* rows;
      let isAnyMarked = false;
      for (const slot of slots) {
        const generation = generations.find((row) => row.slot === slot);
        if (generation !== undefined && (isCurrent(generation) || slot === catchingUp)) yield* stored(slot, texts);
        else {
          yield* stored(slot, new Map([...texts.keys()].map((entry) => [entry, null])));
          const later = [...texts].flatMap(([entry, body]) => (body === null ? [] : [entry]));
          if (generation !== undefined && later.length > 0) yield* sql`INSERT OR IGNORE INTO ${sql(dirty(slot))} (entry) SELECT value FROM json_each(${JSON.stringify(later)})`;
        }
        isAnyMarked ||= yield* isMarked(sql, slot);
      }
      if (isAnyMarked) yield* sql.afterCommit(onMarked);
    });

  const textsOf = (batch: ReadonlyArray<Sized>) =>
    Effect.map(
      sql<{ readonly entry: number; readonly body: string | null }>`SELECT n.value AS entry, COALESCE(e.text, e.body) AS body FROM json_each(${JSON.stringify(batch.map(({ entry }) => entry))}) n LEFT JOIN entity e ON e.entry = n.value AND e.removed_at IS NULL`,
      (rows): Texts => new Map(rows.map(({ entry, body }) => [entry, body])),
    );

  const refreshed = (slot: Slot) =>
    Effect.gen(function* () {
      const found = yield* sql<Sized>`SELECT d.entry, COALESCE(octet_length(e.text), octet_length(e.body), 0) AS bytes FROM ${sql(dirty(slot))} d LEFT JOIN entity e ON e.entry = d.entry AND e.removed_at IS NULL ORDER BY d.entry LIMIT ${batchRows}`;
      const batch = within(found, batchBytes);
      if (batch.length === 0) return 0;
      yield* stored(slot, yield* textsOf(batch));
      yield* sql`DELETE FROM ${sql(dirty(slot))} WHERE entry IN (SELECT value FROM json_each(${JSON.stringify(batch.map(({ entry }) => entry))}))`;
      return batch.length;
    });

  const drained = <E = never>(slot: Slot, write: Written, after: Effect.Effect<void, E> = Effect.void) =>
    Effect.gen(function* () {
      const [waiting] = yield* sql<{ readonly texts: number }>`SELECT count(*) AS texts FROM ${sql(dirty(slot))}`;
      for (let left = waiting?.texts ?? 0; left > 0; ) {
        const taken = yield* write(refreshed(slot));
        if (taken === 0) return;
        left -= taken;
        yield* after;
        yield* Effect.yieldNow;
      }
    });

  const begun = (slot: Slot) =>
    Effect.gen(function* () {
      yield* configured(sql, slot, filling);
      yield* sql`INSERT INTO search_generation (slot, state, icu, unicode, data, data_sha256, cursor, built_at) VALUES (${slot}, 'building', ${loaded.icu}, ${loaded.unicode}, ${loaded.data}, ${loaded.dataSha256}, 0, ${yield* now})
        ON CONFLICT (slot) DO UPDATE SET state = excluded.state, icu = excluded.icu, unicode = excluded.unicode, data = excluded.data, data_sha256 = excluded.data_sha256, cursor = excluded.cursor, built_at = excluded.built_at`;
    });

  const forgotten = (slot: Slot) => sql`DELETE FROM search_generation WHERE slot = ${slot}`;

  const emptied = (slot: Slot, last: Effect.Effect<unknown, SqlError.SqlError>, reached: (point: CommitPoint) => Effect.Effect<void, SqlError.SqlError>, write: Written) =>
    Effect.gen(function* () {
      let steps = 0;
      const step = <A>(part: Effect.Effect<A, SqlError.SqlError>) => Effect.tap(write(part), () => Effect.andThen(reached(`emptied ${++steps}`), Effect.yieldNow));
      yield* step(
        Effect.gen(function* () {
          yield* sql`UPDATE search_generation SET state = 'building', cursor = NULL WHERE slot = ${slot}`;
          for (const name of ["insert", "update", "delete"]) yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${text(slot)}_${name}`);
          yield* configured(sql, slot, { ...hasty, merge: 0 });
          yield* sql.unsafe(`UPDATE ${index(slot)}_data SET block = CAST(substr(block, 1, 4) || x'000000' AS BLOB) WHERE id = ${structureRow}`);
        }),
      );
      const removed = Effect.gen(function* () {
        const rows = within(yield* sql<Sized>`SELECT entry, octet_length(text) AS bytes FROM ${sql(text(slot))} ORDER BY entry LIMIT ${batchRows}`, removedBytes);
        yield* sql`DELETE FROM ${sql(text(slot))} WHERE entry <= ${rows.at(-1)?.entry ?? 0}`;
        return rows.length;
      });
      while ((yield* step(removed)) > 0) continue;
      for (const [table, above, limit] of [
        [`${index(slot)}_data`, structureRow, blockRows],
        [`${index(slot)}_docsize`, 0, batchRows],
      ] as const) {
        const part = sql.unsafe(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE id > ${above} ORDER BY id LIMIT ${limit}) RETURNING 1`);
        while ((yield* step(part)).length === limit) continue;
      }
      yield* step(
        Effect.gen(function* () {
          yield* sql.unsafe(`INSERT INTO ${index(slot)} (${index(slot)}) VALUES ('delete-all')`);
          yield* configured(sql, slot, careful);
          yield* sql`DELETE FROM ${sql(dirty(slot))}`;
          for (const statement of triggers(slot)) yield* sql.unsafe(statement);
          yield* last;
        }),
      );
    });

  const lastEntry = Effect.map(sql<{ readonly last: number | null }>`SELECT max(entry) AS last FROM entity`, ([row]) => row?.last ?? 0);

  const advanced = (slot: Slot, end: number, write: Written) =>
    write(
      Effect.gen(function* () {
        const [generation] = yield* sql<{ readonly cursor: number | null }>`SELECT cursor FROM search_generation WHERE slot = ${slot} AND state = 'building'`;
        if (generation === undefined || generation.cursor === null) return false;
        const { cursor } = generation;
        const [passed] = yield* sql<{ readonly last: number | null }>`SELECT max(entry) AS last FROM (SELECT entry FROM entity WHERE entry > ${cursor} AND entry <= ${end} ORDER BY entry LIMIT ${passedRows})`;
        if (passed === undefined || passed.last === null) return false;
        const found = yield* sql<Sized>`SELECT entry, COALESCE(octet_length(text), octet_length(body)) AS bytes FROM entity WHERE entry > ${cursor} AND entry <= ${passed.last} AND removed_at IS NULL ORDER BY entry LIMIT ${batchRows}`;
        const batch = within(found, batchBytes);
        const last = found.length < batchRows && batch.length === found.length ? passed.last : (batch.at(-1)?.entry ?? passed.last);
        yield* stored(slot, yield* textsOf(batch));
        yield* sql`UPDATE search_generation SET cursor = ${last} WHERE slot = ${slot}`;
        return true;
      }),
    );

  const changesMade = Effect.map(sql<{ readonly made: number }>`SELECT total_changes() AS made`, ([row]) => row?.made ?? 0);

  const joined = (slot: Slot, pages: number, write: Written) =>
    write(
      Effect.gen(function* () {
        if (yield* isMarked(sql, slot)) return false;
        const before = yield* changesMade;
        yield* configured(sql, slot, { merge: pages });
        return (yield* changesMade) - before > 1;
      }),
    );

  const failed = (slot: Slot) => written(sql`UPDATE search_generation SET state = 'failed', cursor = NULL WHERE slot = ${slot}`);

  const caughtUp = (slot: Slot, at: Reached, write: Written) =>
    Effect.gen(function* () {
      let steps = 0;
      const after = Effect.suspend(() => at(`caught up ${++steps}`));
      yield* write(
        Effect.gen(function* () {
          if (!(yield* isMarked(sql, slot))) yield* configured(sql, slot, careful);
          catchingUp = slot;
        }),
      );
      yield* after;
      yield* drained(slot, write, after);
    });

  const committed = (slot: Slot, grown: Effect.Effect<void, BoundReached | SqlError.SqlError>, write: Written) =>
    write(
      Effect.gen(function* () {
        yield* grown;
        yield* sql`UPDATE search_generation SET state = 'building', cursor = NULL WHERE state = 'validated' AND slot <> ${slot}`;
        yield* sql`UPDATE search_generation SET state = 'validated', cursor = NULL, built_at = ${yield* now} WHERE slot = ${slot}`;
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

  const rebuilt = (slot: Slot, fresh: boolean, atCommitPoint: AtCommitPoint, write: Written) =>
    Effect.scoped(Effect.gen(function* () {
      const grown = yield* growing;
      const reached = (point: CommitPoint) => Effect.provideService(atCommitPoint(point, slot), SqlClient.SqlClient, sql);
      const at = (point: CommitPoint) => Effect.andThen(grown, reached(point));
      if (fresh) {
        yield* emptied(slot, begun(slot), reached, write);
        yield* at("C0");
      }
      let joins = 0;
      const allJoined = (pages: number) =>
        Effect.gen(function* () {
          while (yield* joined(slot, pages, write)) {
            yield* at(`joined ${++joins}`);
            yield* Effect.yieldNow;
          }
        });
      const fewSegments = Effect.gen(function* () {
        if (segmentsIn(yield* structureOf(sql, slot)) >= mostSegments) yield* allJoined(joinedPages);
      });
      let batches = 0;
      const end = yield* lastEntry;
      while (yield* advanced(slot, end, write)) {
        batches += 1;
        yield* at(`C${batches}`);
        yield* fewSegments;
        yield* Effect.yieldNow;
      }
      yield* drained(slot, write, fewSegments);
      yield* allJoined(-joinedPages);
      yield* drained(slot, write, fewSegments);
      yield* allJoined(joinedPages);
      yield* at("before C*");
      const proof = yield* proven(slot);
      if (proof._tag !== "Proven") {
        yield* Effect.logWarning("The store could not check its rebuilt search index, so the rebuild goes on at the next start.");
        return "unproven" as const;
      }
      if (!proof.isSound) {
        yield* failed(slot);
        yield* Effect.logWarning("The rebuilt search index of a store did not pass its check, so the store leaves it unused.");
        return "failed" as const;
      }
      yield* Effect.ensuring(
        Effect.andThen(caughtUp(slot, at, write), committed(slot, grown, write)),
        Effect.sync(() => {
          catchingUp = undefined;
        }),
      );
      yield* reached("C*");
      return "rebuilt" as const;
    }));

  const prepared = (at: AtCommitPoint) =>
    Effect.gen(function* () {
      const all = yield* rows;
      const own = all.find((row) => row.state !== "validated" && same(row, loaded));
      if (own?.state === "failed") return "failed" as const;
      const free = slots.find((slot) => all.find((row) => row.slot === slot)?.state !== "validated") ?? "a";
      return yield* rebuilt(own?.slot ?? free, own === undefined || (yield* isEmptying(sql, own.slot)), at, patient);
    });

  const cleaned = (at: AtCommitPoint = unchanged) =>
    oneAtATime(
      Effect.gen(function* () {
        for (;;) {
          const all = yield* rows;
          const current = all.find(isCurrent);
          if (current === undefined) return "stuck" as const;
          if ((yield* sql`SELECT scope FROM entity_leaving LIMIT 1`).length > 0) return "waiting" as const;
          const other = current.slot === "a" ? "b" : "a";
          const beside = all.find(({ slot }) => slot === other);
          const isHalfEmpty = yield* isEmptying(sql, other);
          if (!isHalfEmpty && beside?.state === "building" && beside.cursor !== null && same(beside, loaded)) {
            const outcome = yield* rebuilt(other, false, at, resting);
            if (outcome !== "rebuilt") return outcome;
          } else if (isHalfEmpty || (yield* isMarked(sql, other))) {
            yield* emptied(other, forgotten(other), (point) => Effect.provideService(at(point, other), SqlClient.SqlClient, sql), resting);
          } else if (yield* isMarked(sql, current.slot)) {
            const outcome = yield* rebuilt(other, true, at, resting);
            if (outcome !== "rebuilt") return outcome;
          } else return "clean" as const;
        }
      }),
    );

  const hasRest = Effect.map(Effect.forEach(slots, (slot) => isMarked(sql, slot)), (marked) => marked.includes(true));

  const configuredAtFirst = Effect.gen(function* () {
    for (const slot of slots) {
      const settings = yield* sql`SELECT v FROM ${sql(`${index(slot)}_config`)} WHERE k = 'secure-delete'`;
      if (settings.length > 0) continue;
      const isUsed = (yield* sql`SELECT id FROM ${sql(`${index(slot)}_data`)} WHERE id > ${structureRow} LIMIT 1`).length > 0;
      yield* isUsed ? marked(sql, slot) : configured(sql, slot, careful);
    }
  });

  const opened = (at: AtCommitPoint = unchanged) =>
    Effect.gen(function* () {
      yield* created;
      const current = (yield* rows).find(isCurrent);
      if (current !== undefined) {
        yield* drained(current.slot, written);
        return Effect.succeed<Settled>("current");
      }
      return Fiber.join(yield* Effect.forkScoped(oneAtATime(prepared(at))));
    });

  const checked = Effect.gen(function* () {
    const generation = yield* active;
    const outcome = yield* Effect.exit(sql.unsafe(`INSERT INTO ${index(generation.slot)} (${index(generation.slot)}, rank) VALUES ('integrity-check', 1)`));
    if (Exit.isSuccess(outcome)) return true;
    yield* sql`UPDATE search_generation SET state = 'failed' WHERE slot = ${generation.slot}`;
    return false;
  });

  const reindexed = (slot: Slot) => Effect.map(oneAtATime(rebuilt(slot, true, unchanged, patient)), (outcome) => outcome === "rebuilt");

  return { active, indexed, opened, checked, reindexed, cleaned, hasRest, configuredAtFirst };
};
