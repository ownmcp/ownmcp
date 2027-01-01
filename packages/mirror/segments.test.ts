import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import path from "node:path";
import { Deferred, Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { Carrier } from "./carrier.ts";
import type { AtCommitPoint, CommitPoint } from "./generation.ts";
import { type Mirror, mirrorMigrations } from "./mirror.ts";
import { search } from "./search.ts";
import { segmentsIn, structureRow, withoutUnfinishedMerges } from "./segments.ts";
import type { Slot } from "./slot.ts";
import { searchChecked } from "./snapshot.ts";
import type { Answer } from "./store-worker.ts";
import { batch, change } from "./test/changelog-support.ts";
import { columnsWith, mirrorAt, runMirror } from "./test/mirror-support.ts";
import { carrier, hits, optionsOf, scratch, withStore, write } from "./test/support.ts";

const secret = "\u{F0001}\u{F0002}\u{F0003}";
const mostSegments = 2_000;
const patience = 900_000;

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, at) => `${prefix}${at}`);
const inParts = <One>(all: ReadonlyArray<One>, size: number) => Array.from({ length: Math.ceil(all.length / size) }, (_, at) => all.slice(at * size, (at + 1) * size));
const varied = (id: string) => createHash("sha512").update(id).digest("hex");
const long = (id: string) => names(id, 260).map(varied).join("");

const segmentsOf = (sql: SqlClient.SqlClient, slot: Slot) => Effect.map(sql<{ readonly block: Uint8Array }>`SELECT block FROM ${sql(`search_${slot}_data`)} WHERE id = 10`, ([row]) => segmentsIn(row?.block ?? new Uint8Array()));

const changes = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly made: number }>`SELECT total_changes() AS made`, ([row]) => row?.made ?? 0);

const hitsOf = (mirror: Mirror, query: string) =>
  Effect.map(search({ query, rows: 5_000, bytes: 8_388_608, responseBytes: 8_388_608, accounts: [{ account: "a", scopes: ["granted"], mirror }] }), ({ hits }) => hits.length);

const said = (mirror: Mirror, ids: ReadonlyArray<string>, words = "harbour note", size = 500, more = (_: string) => "") =>
  Effect.forEach(inParts(ids, size), (part) => mirror.commit(batch(part.map((id) => change(`${words} ${more(id)} ${id}`, { id })))), { discard: true });
const removed = (mirror: Mirror, ids: ReadonlyArray<string>) => mirror.commit(batch(ids.map((id) => change(null, { id, at: 5 }))));

const heldAt = (held: CommitPoint | undefined) => {
  const reached = Deferred.makeUnsafe<void>();
  const free = Deferred.makeUnsafe<void>();
  const reach = Deferred.succeed(reached, undefined);
  const at: AtCommitPoint = (point) => (point === held ? Effect.andThen(reach, Deferred.await(free)) : Effect.void);
  return { at, reach, reached: Deferred.await(reached), free: Deferred.succeed(free, undefined) };
};

const watched = (sql: SqlClient.SqlClient) => {
  const most = { refused: 0, segments: 0, changed: 0 };
  const write = <A, E>(change: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const before = yield* changes(sql);
      if (Exit.isFailure(yield* Effect.exit(change))) most.refused += 1;
      most.changed = Math.max(most.changed, (yield* changes(sql)) - before);
      most.segments = Math.max(most.segments, yield* segmentsOf(sql, "a"), yield* segmentsOf(sql, "b"));
    });
  return { most, write };
};

const levelsIn = (structure: Uint8Array) => {
  let at = 4;
  const next = () => {
    for (let value = 0; ; ) {
      const byte = structure[at++] ?? 0;
      value = value * 128 + (byte & 127);
      if (byte < 128) return value;
    }
  };
  const [levels, segments, counter] = [next(), next(), next()];
  const read = Array.from({ length: levels }, () => {
    const [merging, count] = [next(), next()];
    return { merging, segments: Array.from({ length: count }, () => [next(), next(), next()]) };
  });
  return { segments, counter, levels: read, isWhole: at === structure.length };
};

const smallIndex = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    let count = 0;
    const set = (name: string, value: number) => sql`INSERT INTO search (search, rank) VALUES (${name}, ${value})`;
    const structure = Effect.map(sql<{ readonly block: Uint8Array }>`SELECT block FROM search_data WHERE id = ${structureRow}`, ([row]) => row?.block ?? new Uint8Array());
    const written = (times: number) => Effect.forEach(names("x", times), () => sql.withTransaction(write(`harbour ${varied(`${++count}`)}`)), { discard: true });
    yield* set("pgsz", 64);
    yield* set("automerge", 0);
    for (let turn = 0; turn < 3; turn += 1) yield* Effect.andThen(written(4), set("merge", 1_000));
    yield* written(4);
    return { set, structure, written, count: () => count };
  });

const newerFormat = "ff000001";

describe("the structure of an index", () => {
  test("has the one format that OwnMCP can rewrite", async () => {
    await scratch(async (directory) => {
      const { structure, segments } = await withStore(
        optionsOf(path.join(directory, "a.db"), { generation: "fresh" }),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { structure } = yield* smallIndex(sql);
          const [row] = yield* sql<{ readonly segments: number }>`SELECT count(DISTINCT segid) AS segments FROM search_idx`;
          return { structure: yield* structure, segments: row?.segments ?? 0 };
        }),
      );
      const { isWhole, levels } = levelsIn(structure);
      const head = Buffer.from(structure.subarray(4, 8)).toString("hex");
      const listed = levels.flatMap((level) => level.segments).length;
      expect(head).not.toBe(newerFormat);
      expect({ isWhole, listed, counted: segmentsIn(structure) }).toEqual({ isWhole: true, listed: segments, counted: segments });
      expect(segments).toBeGreaterThan(4);
    });
  });

  test("loses the unfinished merge of each level and nothing else, and the index stays sound", async () => {
    await scratch(async (directory) => {
      const outcome = await withStore(
        optionsOf(path.join(directory, "a.db"), { generation: "fresh" }),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { set, structure, written, count } = yield* smallIndex(sql);
          for (let step = 0; step < 1_000 && (levelsIn(yield* structure).levels[1]?.merging ?? 0) === 0; step += 1) yield* set("merge", 1);
          yield* written(6);
          yield* set("merge", 1);
          yield* set("merge", 0);
          const before = yield* structure;
          yield* sql`UPDATE search_data SET block = ${withoutUnfinishedMerges(before)} WHERE id = ${structureRow}`;
          yield* set("integrity-check", 1);
          const found = yield* hits("harbour");
          const after = yield* structure;
          yield* written(4);
          yield* set("merge", -1_000);
          yield* set("integrity-check", 1);
          return { before, after, found, count: count(), foundLast: yield* hits("harbour") };
        }),
      );
      const before = levelsIn(outcome.before);
      expect(before.levels.map(({ merging }) => merging > 0)).toEqual([true, true, false]);
      expect(levelsIn(outcome.after)).toEqual({ ...before, isWhole: true, levels: before.levels.map(({ segments }) => ({ merging: 0, segments })) });
      expect({ found: outcome.found.length, foundLast: outcome.foundLast.length }).toEqual({ found: outcome.count - 4, foundLast: outcome.count });
    });
  });
});

describe("a store whose index is never clean", () => {
  for (const [what, held, answer] of [
    ["while the cleaning stands still at its first step", "emptied 1", undefined],
    ["after the cleaning could not check the new index", undefined, { _tag: "Failed" }],
  ] satisfies ReadonlyArray<[string, CommitPoint | undefined, Answer | undefined]>)
    test(`takes new messages, edits and deletions ${what}, however many they are`, async () => {
      await scratch(async (directory) => {
        const gate = heldAt(held);
        const outcome = await runMirror(
          Effect.gen(function* () {
            const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh", mirrorMigrations, { atCommitPoint: gate.at, ...(answer === undefined ? {} : { proven: () => Effect.as(gate.reach, answer) }) });
            yield* said(mirror, names("old", 1_500));
            yield* said(mirror, names("gone", 20), `harbour ${secret}`);
            yield* removed(mirror, names("gone", 20));
            yield* gate.reached;
            const { most, write } = watched(sql);
            for (let turn = 0; turn < mostSegments / 3 + 50; turn += 1) {
              yield* write(said(mirror, [`new${turn}`]));
              yield* write(said(mirror, [`old${turn}`], "harbour edited"));
              yield* write(removed(mirror, [`old${750 + turn}`]));
            }
            yield* gate.free;
            const hits = yield* hitsOf(mirror, "harbour");
            if (held !== undefined) yield* mirror.cleaned;
            yield* searchChecked(sql);
            return { most, hits, after: yield* hitsOf(mirror, "harbour"), words: held === undefined ? [] : yield* columnsWith(sql, secret) };
          }),
        );
        expect(outcome).toMatchObject({ most: { refused: 0 }, hits: 1_500, after: 1_500, words: [] });
        expect(outcome.most.segments).toBeLessThan(mostSegments / 4);
      });
    }, patience);
});

describe("a rebuild of the index", () => {
  test("keeps few segments with every batch, also when all messages change while it fills and while it merges", async () => {
    await scratch(async (directory) => {
      const ids = names("long", 24);
      const seen: Array<{ readonly point: CommitPoint; readonly segments: number; readonly changed: number }> = [];
      const outcome = await runMirror(
        Effect.gen(function* () {
          const arrivals = Deferred.makeUnsafe<Mirror>();
          const late = [`C${ids.length}`, "joined"];
          let made = 0;
          const atCommitPoint: AtCommitPoint = (point, slot) =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              seen.push({ point, segments: yield* segmentsOf(sql, slot), changed: (yield* changes(sql)) - made });
              const [waiting] = yield* sql<{ readonly texts: number }>`SELECT count(*) AS texts FROM ${sql(`search_dirty_${slot}`)}`;
              if (waiting?.texts === 0 && late[0] !== undefined && point.startsWith(late[0])) yield* Effect.orDie(said(yield* Deferred.await(arrivals), ids, `harbour ${late.shift()}`, 8, long));
              made = yield* changes(sql);
            });
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh", mirrorMigrations, { atCommitPoint });
          yield* Deferred.succeed(arrivals, mirror);
          yield* said(mirror, ids, "harbour", 8, long);
          yield* said(mirror, names("gone", 20));
          yield* removed(mirror, names("gone", 20));
          yield* mirror.cleaned;
          yield* searchChecked(sql);
          return { late, hits: yield* hitsOf(mirror, "harbour joined") };
        }),
      );
      const filled = seen.filter(({ point }) => /^(?:C[1-9]|joined)/u.test(point));
      expect(outcome).toEqual({ late: [], hits: ids.length });
      expect(filled.length).toBeGreaterThanOrEqual(ids.length);
      expect(Math.max(...filled.map(({ segments }) => segments))).toBeLessThan(20);
      expect(Math.max(...filled.filter(({ point }) => point.startsWith("C")).map(({ changed }) => changed))).toBeLessThan(200);
      expect(seen.find(({ point }) => point === "before C*")?.segments).toBeLessThan(8);
    });
  }, patience);
});

describe("a cleaning with long messages", () => {
  test("reads and removes few of them at a time, also when they change meanwhile", async () => {
    await scratch(async (directory) => {
      const ids = names("long", 24);
      const held: Array<number> = [];
      let read = 0;
      const counting: Carrier["Service"] = {
        ...carrier,
        all: (statement, params) => {
          const rows = carrier.all(statement, params);
          read = Math.max(read, JSON.stringify(rows).length);
          return rows;
        },
      };
      const hits = await runMirror(
        Effect.gen(function* () {
          const arrivals = Deferred.makeUnsafe<Mirror>();
          const atCommitPoint: AtCommitPoint = (point, slot) =>
            Effect.gen(function* () {
              if (point === "C1") read = 0;
              if (point === `C${ids.length}`) yield* Effect.orDie(said(yield* Deferred.await(arrivals), ids, "harbour changed", 1, long));
              if (slot !== "a") return;
              const [left] = yield* Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ readonly texts: number }>`SELECT count(*) AS texts FROM search_text_a`);
              held.push(left?.texts ?? 0);
            });
          const { mirror } = yield* mirrorAt(path.join(directory, "a.db"), "fresh", mirrorMigrations, { atCommitPoint });
          yield* Deferred.succeed(arrivals, mirror);
          yield* said(mirror, ids, "harbour", 1, long);
          yield* said(mirror, names("gone", 20));
          yield* removed(mirror, names("gone", 20));
          yield* mirror.cleaned;
          return yield* hitsOf(mirror, "harbour changed");
        }).pipe(Effect.provideService(Carrier, counting)),
      );
      expect(hits).toBe(ids.length);
      expect(read).toBeLessThan(200_000);
      expect(Math.max(...held.slice(1).map((left, at) => (held[at] ?? 0) - left))).toBeLessThan(10);
    });
  }, patience);
});

describe("a store whose messages all go", () => {
  for (const [held, fewBlocks] of [
    ["emptied 1", 1_200],
    ["joined 2", 1_700],
  ] as const)
    test(`changes few blocks with each message that comes after them, at ${held}`, async () => {
      await scratch(async (directory) => {
        const gate = heldAt(held);
        const outcome = await runMirror(
          Effect.gen(function* () {
            const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh", mirrorMigrations, { atCommitPoint: gate.at });
            const ids = names("old", 4_000);
            yield* said(mirror, ids, "harbour", 500, varied);
            yield* said(mirror, names("gone", 20));
            yield* removed(mirror, names("gone", 20));
            yield* gate.reached;
            const { most, write } = watched(sql);
            yield* Effect.forEach(inParts(ids, 125), (part) => write(removed(mirror, part)));
            for (let turn = 0; turn < 150; turn += 1) yield* write(said(mirror, [`new${turn}`]));
            yield* gate.free;
            yield* mirror.cleaned;
            yield* searchChecked(sql);
            return { most, hits: yield* hitsOf(mirror, "harbour") };
          }),
        );
        expect(outcome).toMatchObject({ most: { refused: 0 }, hits: 150 });
        expect(outcome.most.changed).toBeLessThan(fewBlocks);
      });
    }, patience);
});
