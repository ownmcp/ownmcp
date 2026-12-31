import { describe, expect, test } from "bun:test";
import path from "node:path";
import { Deferred, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { fenceOf, scopeFenceOf } from "../core/mirror-answers.ts";
import { budgetOf, withJournal, writeOf } from "../core/test/journal-store.ts";
import { changes, entities, head } from "./changelog.ts";
import { versionsOf } from "./generation.ts";
import { expiredEntries, type Mirror, mirrorMigrations } from "./mirror.ts";
import { search } from "./search.ts";
import { migrationsTable, open, opened } from "./store.ts";
import { batch, change, event, lineOf, newsOf } from "./test/changelog-support.ts";
import { cache, columnsWith, ledger, logOf, mirrorAt, observation, runMirror, unicode } from "./test/mirror-support.ts";
import { after, alreadyApplied, before, following, idsOf } from "./test/migration-sets.ts";
import { fixedGrowth, keyOf, scratch } from "./test/support.ts";

const found = (mirror: Mirror, query: string) =>
  Effect.map(search({ query, accounts: [{ account: "a", scopes: ["granted"], mirror }] }), (page) => page.hits.map(({ id }) => id));

const answered = (mirror: Mirror, query: string) =>
  Effect.map(search({ query, accounts: [{ account: "a", scopes: ["granted"], mirror }] }), ({ hits, progress }) => ({ hits: hits.length, progress }));

const blocks = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly block: Uint8Array }>`SELECT block FROM search_a_data`, (rows) => rows.map(({ block }) => Buffer.from(block)));

const holds = (sql: SqlClient.SqlClient, token: string) => Effect.map(blocks(sql), (all) => all.some((block) => block.includes(Buffer.from(token, "utf8"))));

const privateToken = "\u{F0001}\u{F0002}\u{F0003}";
const privateAuthor = { author: { id: `id ${privateToken}`, name: `name ${privateToken}` } };

describe("the mirror store", () => {
  test("a creation records one validated generation in slot a under the loaded versions, and another data version answers Rebuilding while reads go on until slot b is validated", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const outcome = await runMirror(
        Effect.gen(function* () {
          const created = yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror, sql } = yield* mirrorAt(file, "fresh");
              yield* mirror.put(observation("m1", "kept copy"));
              yield* sql`UPDATE search_generation SET data = '79.0'`;
              return yield* sql`SELECT slot, state, icu, unicode, data_sha256 AS dataSha256 FROM search_generation`;
            }),
          );
          const gate = yield* Deferred.make<void>();
          const { mirror } = yield* mirrorAt(file, "retained", mirrorMigrations, { atCommitPoint: (point) => (point === "C0" ? Deferred.await(gate) : Effect.void) });
          const during = { search: yield* answered(mirror, "kept"), read: (yield* mirror.get("message", "m1"))?.body };
          yield* Deferred.succeed(gate, undefined);
          return { created, during, settled: yield* mirror.settled, after: yield* found(mirror, "kept"), slot: (yield* mirror.active).slot };
        }),
      );
      const loaded = versionsOf(unicode);
      expect(outcome.created).toEqual([{ slot: "a", state: "validated", icu: loaded.icu, unicode: loaded.unicode, dataSha256: loaded.dataSha256 }]);
      expect(outcome.during).toEqual({ search: { hits: 0, progress: [{ account: "a", state: "unavailable", reason: "Rebuilding" }] }, read: "kept copy" });
      expect({ settled: outcome.settled, after: outcome.after, slot: outcome.slot }).toEqual({ settled: "rebuilt", after: ["m1"], slot: "b" });
    });
  });

  test("a mirrored read keeps source mirror, its readAt and its attribution with a null name across a restart", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const reads = await runMirror(
        Effect.gen(function* () {
          const first = yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror } = yield* mirrorAt(file, "fresh");
              yield* TestClock.setTime(9_000);
              yield* mirror.put(observation("m1", "hello", { readAt: 1_234, attribution: { author: { id: "author-7", name: null } } }));
              return yield* mirror.get("message", "m1");
            }),
          );
          const { mirror } = yield* mirrorAt(file, "retained");
          return [first, yield* mirror.get("message", "m1")];
        }),
      );
      for (const read of reads) expect(read).toMatchObject({ source: "mirror", readAt: 1_234, attribution: { author: { id: "author-7", name: null } }, body: "hello" });
    });
  });

  test("an expired cache copy leaves reads and every search page while the log row and its hit stay after an invalidation and a migration", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const extended = { ...mirrorMigrations, [following(1, "extra")]: Effect.flatMap(SqlClient.SqlClient, (sql) => sql`CREATE TABLE extra (x INTEGER)`) };
      const outcome = await runMirror(
        Effect.gen(function* () {
          const before = yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror } = yield* mirrorAt(file, "fresh");
              yield* mirror.put(observation("cached", "cachetoken copy", { retention: cache(1_000), readAt: 0 }));
              yield* mirror.put(observation("logged", "logtoken entry", { readAt: 0 }));
              yield* TestClock.setTime(500);
              const both = [yield* found(mirror, "cachetoken"), yield* found(mirror, "logtoken")];
              yield* TestClock.setTime(2_000);
              const page = yield* search({ query: "token", rows: 1, accounts: [{ account: "a", scopes: ["granted"], mirror }] });
              const read = yield* mirror.get("message", "cached");
              yield* mirror.invalidate("message", "logged");
              yield* mirror.invalidate("message", "cached");
              return { both, page: page.hits.map(({ id }) => id), read };
            }),
          );
          const { mirror } = yield* mirrorAt(file, "retained", extended);
          return { ...before, migrated: yield* found(mirror, "token") };
        }),
      );
      expect(outcome).toEqual({ both: [["cached"], ["logged"]], page: ["logged"], read: undefined, migrated: ["logged"] });
    });
  });

  test("an expired cache copy is deleted with its posting at the next write and at the next open", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const count = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly entities: number; readonly texts: number }>`SELECT (SELECT count(*) FROM entity) AS entities, (SELECT count(*) FROM search_text_a) AS texts`, (rows) => rows[0]);
      const outcome = await runMirror(
        Effect.gen(function* () {
          const written = yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror, sql } = yield* mirrorAt(file, "fresh");
              yield* mirror.put(observation("c1", "first copy", { retention: cache(1_000) }));
              yield* mirror.put(observation("c2", "second copy", { retention: cache(3_000) }));
              yield* TestClock.setTime(2_000);
              yield* mirror.put(observation("l1", "kept log"));
              return yield* count(sql);
            }),
          );
          yield* TestClock.setTime(4_000);
          const { sql } = yield* mirrorAt(file, "retained");
          return { written, opened: yield* count(sql) };
        }),
      );
      expect(outcome).toEqual({ written: { entities: 2, texts: 2 }, opened: { entities: 1, texts: 1 } });
    });
  });

  test("a store migrated to the expiry index after a kill on each side of its commit deletes exactly the expired cache rows and postings at the reopen and the put through that index", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const child = path.join(import.meta.dir, "test", "expiry-child.ts");
      const run = async (step: string) => {
        const spawned = Bun.spawn([process.execPath, child, file, step], { stdout: "pipe", stderr: "pipe" });
        const [stdout, code] = await Promise.all([new Response(spawned.stdout).text(), spawned.exited]);
        return { code, stdout: stdout.trim() };
      };
      const tokens = ["alphatoken", "bravotoken", "charlietoken", "deltatoken", "echotoken"];
      const stored = (sql: SqlClient.SqlClient) =>
        Effect.gen(function* () {
          const history = yield* sql<{ readonly id: number }>`SELECT migration_id AS id FROM ${sql(migrationsTable)} ORDER BY migration_id`;
          const indexes = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'entity_expiry'`;
          const entities = yield* sql<{ readonly id: string }>`SELECT id FROM entity ORDER BY id`;
          const texts = yield* sql<{ readonly text: string }>`SELECT text FROM search_text_a ORDER BY text`;
          const posted = yield* Effect.forEach(tokens, (token) => Effect.map(sql<{ readonly entry: number }>`SELECT rowid AS entry FROM search_a WHERE search_a MATCH ${`"${token}"`}`, (rows) => (rows.length > 0 ? [token] : [])));
          return { history: history.map(({ id }) => id), index: indexes.length, entities: entities.map(({ id }) => id), texts: texts.map(({ text }) => text), posted: posted.flat() };
        });
      const inspect = () => runMirror(Effect.flatMap(opened({ path: file, key: keyOf(5), identity: "account", generation: "retained", migrations: mirrorMigrations }), stored));

      expect((await run("seed")).code).toBe(0);
      const inside = await run("kill-inside");
      const beforeCommit = await inspect();
      const after = await run("kill-after");
      const afterCommit = await inspect();
      const resumed = await runMirror(
        Effect.gen(function* () {
          yield* TestClock.setTime(2_000);
          const { mirror, sql } = yield* mirrorAt(file, "retained");
          const reopened = yield* stored(sql);
          yield* TestClock.setTime(4_000);
          yield* mirror.put(observation("l2", "echotoken entry"));
          const put = yield* stored(sql);
          const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${expiredEntries}`, [4_000]);
          return { reopened, put, plan: plan.map(({ detail }) => detail).join("; ") };
        }),
      );

      expect({ inside: [inside.code === 0, inside.stdout], after: [after.code === 0, after.stdout] }).toEqual({ inside: [false, "killed-inside"], after: [false, "killed-after"] });
      const seeded = ["alphatoken copy", "bravotoken copy", "charlietoken copy", "deltatoken entry"];
      expect({ beforeCommit, afterCommit }).toEqual({
        beforeCommit: { history: [1, 2], index: 0, entities: ["c1", "c2", "c3", "l1"], texts: seeded, posted: tokens.slice(0, 4) },
        afterCommit: { history: idsOf(mirrorMigrations), index: 1, entities: ["c1", "c2", "c3", "l1"], texts: seeded, posted: tokens.slice(0, 4) },
      });
      expect(resumed.reopened).toEqual({ history: idsOf(mirrorMigrations), index: 1, entities: ["c2", "c3", "l1"], texts: seeded.slice(1), posted: tokens.slice(1, 4) });
      expect(resumed.put).toEqual({ history: idsOf(mirrorMigrations), index: 1, entities: ["c3", "l1", "l2"], texts: ["charlietoken copy", "deltatoken entry", "echotoken entry"], posted: tokens.slice(2) });
      expect(resumed.plan).toContain("USING INDEX entity_expiry");
    });
  });

  test("a zero-age observation of an unchanged revision and one already expired at write time leave no row, text or posting", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(observation("m1", "private token", { retention: cache(60_000) }));
          const zero = yield* mirror.put(observation("m1", "private token", { retention: cache(0) }));
          yield* TestClock.setTime(2_000);
          const late = yield* mirror.put(observation("m2", "late token", { retention: cache(1_000), readAt: 0 }));
          const rows = yield* sql<{ readonly entities: number; readonly texts: number }>`SELECT (SELECT count(*) FROM entity) AS entities, (SELECT count(*) FROM search_text_a) AS texts`;
          return { zero, late, rows: rows[0], hits: yield* found(mirror, "token") };
        }),
      );
      expect(outcome).toEqual({ zero: "discarded", late: "discarded", rows: { entities: 0, texts: 0 }, hits: [] });
    });
  });

  test("an expired replay of an older revision leaves the newer live revision, its read and its hit", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* TestClock.setTime(2_000);
          yield* mirror.put(observation("m1", "new token", { retention: cache(1_000), readAt: 2_000, revision: 2 }));
          const replay = yield* mirror.put(observation("m1", "old token", { retention: cache(1_000), readAt: 0, revision: 1 }));
          const read = yield* mirror.get("message", "m1");
          return { replay, read: { body: read?.body, revision: read?.revision }, hits: yield* found(mirror, "new") };
        }),
      );
      expect(outcome).toEqual({ replay: "stale", read: { body: "new token", revision: 2 }, hits: ["m1"] });
    });
  });

  test("cache expiry keeps a removal marker, so an older replay stays rejected after expiry and after a restart", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const outcome = await runMirror(
        Effect.gen(function* () {
          const first = yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror } = yield* mirrorAt(file, "fresh");
              yield* mirror.put(observation("m1", "removed token", { retention: cache(1_000) }));
              yield* TestClock.setTime(500);
              yield* mirror.remove("message", "m1", "granted", 2);
              yield* TestClock.setTime(2_000);
              return yield* mirror.put(observation("m1", "removed token", { retention: cache(1_000), readAt: 2_000 }));
            }),
          );
          yield* TestClock.setTime(5_000);
          const { mirror } = yield* mirrorAt(file, "retained");
          const second = yield* mirror.put(observation("m1", "removed token", { retention: cache(1_000), readAt: 5_000 }));
          return { first, second, read: yield* mirror.get("message", "m1"), hits: yield* found(mirror, "removed") };
        }),
      );
      expect(outcome).toEqual({ first: "stale", second: "stale", read: undefined, hits: [] });
    });
  });

  test("every write path deletes the expired cache copies and their postings", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          for (const index of [1, 2, 3, 4]) yield* mirror.put(observation(`c${index}`, `copy ${index}`, { retention: cache(index * 1_000) }));
          const cached = Effect.map(sql<{ readonly entities: number; readonly texts: number }>`SELECT (SELECT count(*) FROM entity WHERE class = 'cache') AS entities, (SELECT count(*) FROM search_text_a) AS texts`, (rows) => rows[0]);
          const counts = [];
          yield* TestClock.setTime(1_500);
          yield* mirror.remove("message", "other", "granted", 1);
          counts.push(yield* cached);
          yield* TestClock.setTime(2_500);
          yield* mirror.commit({ source: "thread", changes: [{ occurrence: "o1", kind: "message", id: "other", scope: "granted", arrivedAt: 2_500, removed: true }] });
          counts.push(yield* cached);
          yield* TestClock.setTime(3_500);
          yield* mirror.verified({ scope: "granted", entity: "granted", start: 0, end: 10, fenceEpoch: 0, kind: "searchable", members: [] });
          counts.push(yield* cached);
          yield* TestClock.setTime(4_500);
          yield* mirror.invalidate("message", "other");
          counts.push(yield* cached);
          return counts;
        }),
      );
      expect(outcome).toEqual([3, 2, 1, 0].map((left) => ({ entities: left, texts: left })));
    });
  });

  test("a repair after a failed check rebuilds the text of every live row, including one written while the slot was failed", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(observation("m1", "steady harbour"));
          yield* sql.unsafe("DROP TRIGGER search_text_a_insert");
          yield* mirror.put(observation("m2", "fresh harbour"));
          const checked = yield* mirror.checked;
          yield* mirror.put(observation("m3", "later harbour"));
          const rebuilt = yield* mirror.reindexed("a");
          yield* mirror.put(observation("m4", "after harbour"));
          return { checked, rebuilt, hits: yield* found(mirror, "harbour") };
        }),
      );
      expect(outcome).toEqual({ checked: false, rebuilt: true, hits: ["m1", "m2", "m3", "m4"] });
    });
  });

  test("an index rebuild without capacity for its bounded peak is deferred, and the validated slot keeps answering", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const outcome = await runMirror(
        Effect.gen(function* () {
          const growth = yield* fixedGrowth([directory], 4096);
          const { mirror } = yield* mirrorAt(file, "fresh", mirrorMigrations, { growth: { reserve: growth.reserve, pool: growth.poolOf(file) } });
          for (const index of [1, 2, 3]) yield* mirror.put(observation(`m${index}`, `harbour message ${index} ${"x".repeat(400)}`));
          const rebuilt = yield* Effect.match(mirror.reindexed("b"), { onFailure: (error) => (error._tag === "GrowthDeferred" ? error.reason : error._tag), onSuccess: (done) => done });
          return { rebuilt, slot: (yield* mirror.active).slot, hits: yield* found(mirror, "harbour") };
        }),
      );
      expect(outcome).toEqual({ rebuilt: "NoCapacity", slot: "a", hits: ["m1", "m2", "m3"] });
    });
  });

  test("an update replaces its term, and an older replay after a removal keeps the tombstone", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(observation("m1", "alpha zulu"));
          yield* mirror.put(observation("m1", "bravo zulu", { revision: 2 }));
          const updated = [yield* found(mirror, "alpha"), yield* found(mirror, "bravo")];
          yield* mirror.remove("message", "m1", "granted", 3);
          const replays = [yield* mirror.put(observation("m1", "alpha zulu", { revision: 2 })), yield* mirror.put(observation("m1", "bravo zulu", { revision: 3 }))];
          return { updated, replays, after: yield* found(mirror, "zulu"), read: yield* mirror.get("message", "m1") };
        }),
      );
      expect(outcome).toEqual({ updated: [[], ["m1"]], replays: ["stale", "stale"], after: [], read: undefined });
    });
  });

  for (const trigger of ["insert", "update", "delete"] as const) {
    test(`with the ${trigger} trigger disabled, the rank-1 integrity check finds the drift that the default check passes, withdraws search, and a rebuild restores the hits`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
            yield* mirror.put(observation("m1", "steady harbour"));
            yield* sql.unsafe(`DROP TRIGGER search_text_a_${trigger}`);
            if (trigger === "insert") yield* mirror.put(observation("m2", "fresh harbour"));
            if (trigger === "update") yield* mirror.put(observation("m1", "moved harbour", { revision: 2 }));
            if (trigger === "delete") yield* mirror.remove("message", "m1", "granted", 2);
            const defaultCheck = yield* Effect.exit(sql`INSERT INTO search_a (search_a) VALUES ('integrity-check')`);
            const checked = yield* mirror.checked;
            const withdrawn = yield* answered(mirror, "harbour");
            const rebuilt = yield* mirror.reindexed("a");
            return { defaultCheck: defaultCheck._tag, checked, withdrawn: withdrawn.progress[0]?.state, rebuilt, hits: yield* found(mirror, "harbour") };
          }),
        );
        const expected = { insert: ["m1", "m2"], update: ["m1"], delete: [] }[trigger];
        expect(outcome).toEqual({ defaultCheck: "Success", checked: false, withdrawn: "unavailable", rebuilt: true, hits: expected });
      });
    });
  }

  test("a removed term leaves the active blocks of the index with secure deletion and the secure_delete pragma", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(observation("m1", privateToken));
          const before = yield* holds(sql, privateToken);
          yield* mirror.remove("message", "m1", "granted", 2);
          const pragma = yield* sql<{ readonly secure_delete: number }>`PRAGMA secure_delete`;
          return { before, after: yield* holds(sql, privateToken), pragma: pragma[0]?.secure_delete };
        }),
      );
      expect(outcome).toEqual({ before: true, after: false, pragma: 1 });
    });
  });

  test("a removed message leaves its body, its author, its search text and its digest in no column of any table", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          const holding = columnsWith(sql, privateToken);
          yield* mirror.put(observation("m1", `body ${privateToken}`, { text: `text ${privateToken}`, digest: `digest ${privateToken}`, attribution: privateAuthor }));
          const before = yield* holding;
          yield* mirror.remove("message", "m1", "granted", 2);
          return { before, after: yield* holding, marker: yield* sql`SELECT class, max_age_ms, attribution, body, body_bytes, text, digest, revision FROM entity` };
        }),
      );
      expect(outcome.before).toEqual(expect.arrayContaining(["entity.attribution", "entity.body", "entity.digest", "entity.text", "search_a_data.block", "search_text_a.text"]));
      expect(outcome).toMatchObject({ after: [], marker: [{ class: "log", max_age_ms: null, attribution: '{"author":null}', body: "", body_bytes: 0, text: null, digest: null, revision: 2 }] });
    });
  });

  for (const [name, gone] of [
    ["an occurrence", (mirror: Mirror) => mirror.commit(batch([event("o3", null, { at: 3 })]))],
    ["a removal without an occurrence", (mirror: Mirror) => mirror.remove("message", "m1", "granted", 3)],
  ] as const) {
    test(`a message of two occurrences that ${name} removes leaves its words in no column, also after a late older occurrence, and a reader gets removals alone`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
            const said = (occurrence: string, at: number) => ({ ...event(occurrence, `body ${occurrence} ${privateToken}`, { at, text: `text ${privateToken}`, digest: `digest ${privateToken}` }), attribution: privateAuthor });
            yield* mirror.commit(batch([said("o1", 1), said("o2", 2)]));
            const before = yield* columnsWith(sql, privateToken);
            yield* gone(mirror);
            const after = yield* columnsWith(sql, privateToken);
            yield* mirror.commit(batch([said("late", 1)]));
            return { before, after, late: yield* columnsWith(sql, privateToken), news: yield* newsOf(sql), hits: yield* found(mirror, "text") };
          }),
        );
        expect(outcome.before).toEqual(expect.arrayContaining(["change_occurrence.body", "change_occurrence.digest", "entity.attribution", "entity.body", "entity.digest", "entity.text", "search_text_a.text"]));
        expect(outcome).toMatchObject({ after: [], late: [], hits: [] });
        expect(outcome.news).toEqual(["1 stream/o1 applied m1 removed", "2 stream/o2 applied m1 removed", name === "an occurrence" ? "3 stream/o3 applied m1 removed" : "3 updated m1 removed", "4 stream/late kept m1 removed"]);
      });
    });
  }

  const second = { epoch: "e1", number: 2 };
  for (const [name, gone] of [
    ["an occurrence", (mirror: Mirror) => mirror.commit(batch([event("o2", null, { at: 2, revision: second })]))],
    ["an occurrence of a second source", (mirror: Mirror) => mirror.commit({ source: "second", changes: [event("o2", null, { at: 2, revision: second })] })],
    ["a change without an occurrence", (mirror: Mirror) => mirror.commit(batch([change(null, { at: 2, revision: second })]))],
    ["the mirror itself", (mirror: Mirror) => mirror.remove("message", "m1", "granted", 2)],
  ] as const) {
    test(`the words of a message that ${name} removed stay out when an older occurrence arrives after the message came back`, async () => {
      await scratch(async (directory) => {
        const outcome: Array<unknown> = [];
        for (const first of ["page", "occurrence"]) {
          for (const source of ["stream", "second"]) {
            outcome.push(
              await runMirror(
                Effect.gen(function* () {
                  const { mirror, sql } = yield* mirrorAt(path.join(directory, `${first}-${source}.db`), "fresh");
                  const words = { text: `text ${privateToken}`, digest: `digest ${privateToken}` };
                  const said = (occurrence: string, at: number) => event(occurrence, `body ${privateToken}`, { at, revision: { epoch: "e1", number: 1 }, ...words });
                  yield* first === "page" ? mirror.put(observation("m1", `body ${privateToken}`, words)) : mirror.commit(batch([said("o1", 1)]));
                  yield* gone(mirror);
                  yield* mirror.put(observation("m1", "back", { readAt: 5, revision: 5 }));
                  yield* mirror.commit({ source, changes: [said("late", 3)] });
                  return { first, source, left: yield* columnsWith(sql, privateToken), hits: [yield* found(mirror, "text"), yield* found(mirror, "back")], last: (yield* newsOf(sql)).slice(-2) };
                }),
              ),
            );
          }
        }
        expect(outcome).toEqual(["page", "occurrence"].flatMap((first) => ["stream", "second"].map((source) => ({ first, source, left: [], hits: [[], ["m1"]], last: ["3 updated m1 back", `4 ${source}/late kept m1 removed`] }))));
      });
    });
  }

  test("a removal of an unknown message counts as well when an older occurrence arrives after the message came back", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.remove("message", "m1", "granted", 2);
          yield* mirror.put(observation("m1", "back", { readAt: 5, revision: 5 }));
          yield* mirror.commit(batch([event("late", `body ${privateToken}`, { at: 3 })]));
          return { left: yield* columnsWith(sql, privateToken), last: (yield* newsOf(sql)).at(-1) };
        }),
      );
      expect(outcome).toEqual({ left: [], last: "3 stream/late kept m1 removed" });
    });
  });

  for (const returns of [false, true]) {
    test(`the words of a removed message stay out when the store opens again before the older occurrence arrives${returns ? " and the message came back" : ""}`, async () => {
      await scratch(async (directory) => {
        const file = path.join(directory, "a.db");
        const words = { text: `text ${privateToken}`, digest: `digest ${privateToken}` };
        await runMirror(
          Effect.gen(function* () {
            const { mirror } = yield* mirrorAt(file, "fresh");
            yield* mirror.put(observation("m1", `body ${privateToken}`, words));
            yield* mirror.commit(batch([change(null, { at: 2 })]));
          }),
        );
        const outcome = await runMirror(
          Effect.gen(function* () {
            const { mirror, sql } = yield* mirrorAt(file, "retained");
            if (returns) yield* mirror.put(observation("m1", "back", { readAt: 5, revision: 5 }));
            yield* mirror.commit(batch([event("late", `body ${privateToken}`, { at: 3, ...words })]));
            return { left: yield* columnsWith(sql, privateToken), hits: yield* found(mirror, "text"), row: (yield* entities(sql, { limit: 10 })).items.map(({ body }) => body), last: (yield* newsOf(sql)).at(-1) };
          }),
        );
        expect(outcome).toEqual({ left: [], hits: [], row: [returns ? "back" : null], last: `${returns ? 4 : 3} stream/late kept m1 removed` });
      });
    });
  }

  test("a removal without an occurrence forgets the revision of the source, so a later revision stays under it", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          const revision = (number: number) => ({ epoch: "e1", number });
          yield* mirror.commit(batch([event("o1", "one", { at: 1, revision: revision(1) })]));
          yield* mirror.remove("message", "m1", "granted", 2);
          const marker = yield* sql`SELECT source, source_epoch AS epoch, source_revision AS revision, source_at AS at FROM entity`;
          yield* mirror.commit(batch([event("o2", "two", { at: 3, revision: revision(2) })]));
          return { marker, news: yield* newsOf(sql, 2) };
        }),
      );
      expect(outcome).toEqual({ marker: [{ source: null, epoch: null, revision: null, at: null }], news: ["3 stream/o2 kept m1 removed"] });
    });
  });

  test("a new digest at the same read time brings its search text along as one change", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(observation("m1", "body", { digest: "one", text: "alpha words" }));
          yield* mirror.put(observation("m1", "body", { digest: "two", text: "beta words" }));
          return { alpha: yield* found(mirror, "alpha"), beta: yield* found(mirror, "beta"), left: yield* columnsWith(sql, "alpha"), news: yield* newsOf(sql) };
        }),
      );
      expect(outcome).toEqual({ alpha: [], beta: ["m1"], left: [], news: ["2 updated m1 body (two)"] });
    });
  });

  test.each([
    ["was enabled", false],
    ["had a setting at all", true],
  ])("a term deleted before secure deletion %s leaves the active blocks once the store opens again", async (_, isUnset) => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const outcome = await runMirror(
        Effect.gen(function* () {
          const before = yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror, sql } = yield* mirrorAt(file, "fresh");
              yield* sql`INSERT INTO search_a (search_a, rank) VALUES ('secure-delete', 0)`;
              yield* mirror.put(observation("m1", privateToken));
              yield* mirror.put(observation("m2", "other words"));
              yield* mirror.remove("message", "m1", "granted", 2);
              if (isUnset) yield* sql`DELETE FROM search_a_config WHERE k = 'secure-delete'`;
              return yield* holds(sql, privateToken);
            }),
          );
          const { mirror, sql } = yield* mirrorAt(file, "retained");
          yield* mirror.cleaned;
          return { before, after: yield* holds(sql, privateToken) };
        }),
      );
      expect(outcome).toEqual({ before: true, after: false });
    });
  });

  test("a maximum age of 0 leaves no row and no posting, also over an earlier copy", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          const fresh = yield* mirror.put(observation("m1", "ephemeral note", { retention: cache(0) }));
          yield* mirror.put(observation("m2", "ephemeral copy", { retention: cache(60_000) }));
          const over = yield* mirror.put(observation("m2", "ephemeral copy", { retention: cache(0), revision: 2 }));
          const rows = yield* sql<{ readonly entities: number; readonly texts: number }>`SELECT (SELECT count(*) FROM entity) AS entities, (SELECT count(*) FROM search_text_a) AS texts`;
          return { fresh, over, rows: rows[0], hits: yield* found(mirror, "ephemeral") };
        }),
      );
      expect(outcome).toEqual({ fresh: "discarded", over: "discarded", rows: { entities: 0, texts: 0 }, hits: [] });
    });
  });

  test("occurrences keep one number per source across a restart, a repeated one takes none, and an equal-revision conflict survives", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const outcome = await runMirror(
        Effect.gen(function* () {
          const first = yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror } = yield* mirrorAt(file, "fresh");
              yield* mirror.put(observation("m1", "first body", { retention: cache(1_000) }));
              const delivered = [yield* occurred(mirror, "thread-1", "o1"), yield* occurred(mirror, "thread-1", "o2"), yield* occurred(mirror, "thread-2", "o1"), yield* occurred(mirror, "thread-1", "o1")];
              yield* mirror.put(observation("m3", "settled body"));
              const conflict = yield* mirror.put(observation("m3", "other body"));
              yield* TestClock.setTime(5_000);
              return { delivered, conflict };
            }),
          );
          const { mirror, sql } = yield* mirrorAt(file, "retained");
          return {
            ...first,
            again: yield* occurred(mirror, "thread-1", "o2"),
            rows: yield* sql`SELECT seq, source, occurrence FROM change_occurrence ORDER BY seq`,
            brought: yield* mirror.get("message", "m1"),
            kept: yield* mirror.get("message", "m3"),
          };
        }),
      );
      expect(outcome).toMatchObject({
        delivered: ["applied", "applied", "applied", "known"],
        conflict: "conflict",
        again: "known",
        rows: [
          { seq: 1, source: "thread-1", occurrence: "o1" },
          { seq: 2, source: "thread-1", occurrence: "o2" },
          { seq: 3, source: "thread-2", occurrence: "o1" },
        ],
        brought: { body: "first body", retentionClass: "log" },
        kept: { body: "settled body", conflict: true },
      });
    });
  });
});

const occurred = (mirror: Mirror, source: string, occurrence: string) =>
  Effect.map(
    mirror.commit({ source, changes: [{ occurrence, kind: "message", id: "m1", scope: "granted", arrivedAt: 0, removed: false, body: "first body", attribution: { author: null } }] }),
    (committed) => (committed._tag === "Committed" ? committed.changes[0] : committed._tag),
  );

describe("a store from before the digest", () => {
  test("keeps every row, its hits and its coverage, and each row stays without a digest", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const state = ({ mirror, sql }: { readonly mirror: Mirror; readonly sql: SqlClient.SqlClient }) =>
        Effect.gen(function* () {
          return {
            rows: yield* sql`SELECT entry, kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision, removed_at, conflict, fence_epoch, text, stamp FROM entity ORDER BY entry`,
            hits: yield* found(mirror, "harbour"),
            covers: yield* mirror.covers("granted", 0, 10),
          };
        });
      const outcome = await runMirror(
        Effect.gen(function* () {
          const before = yield* Effect.scoped(
            Effect.gen(function* () {
              const opened = yield* mirrorAt(file, "fresh");
              const { mirror, sql } = opened;
              yield* mirror.put(observation("listed", "harbour log", { text: "harbour text" }));
              yield* mirror.put(observation("answered", "harbour copy", { retention: cache(60_000), fenceEpoch: 0 }));
              yield* mirror.put(observation("removed", "harbour gone"));
              yield* mirror.remove("message", "removed", "granted", 2);
              yield* mirror.verified({ scope: "granted", entity: "message", start: 0, end: 10, fenceEpoch: 0, kind: "searchable", members: ["listed"] });
              const held = yield* state(opened);
              yield* sql`ALTER TABLE entity DROP COLUMN digest`;
              yield* sql`DELETE FROM ${sql(migrationsTable)} WHERE migration_id >= 7`;
              return held;
            }),
          );
          const opened = yield* mirrorAt(file, "retained", { ...mirrorMigrations, ...alreadyApplied(after(mirrorMigrations, "0007_answer_digest")) });
          return { before, after: yield* state(opened), digests: yield* opened.sql`SELECT DISTINCT digest FROM entity` };
        }),
      );
      expect({ hits: outcome.before.hits, covers: outcome.before.covers, rows: outcome.before.rows.length }).toEqual({ hits: ["listed", "answered"], covers: true, rows: 3 });
      expect(outcome).toEqual({ before: outcome.before, after: outcome.before, digests: [{ digest: null }] });
    });
  });
});

describe("a store from before the change log", () => {
  test("keeps every row as it was with the number 0, and the first change after it has the number 1", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const rows = (sql: SqlClient.SqlClient) => sql`SELECT entry, kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision, removed_at, conflict, fence_epoch, digest, text, stamp FROM entity ORDER BY entry`;
      const outcome = await runMirror(
        Effect.gen(function* () {
          const earlier = yield* Effect.scoped(
            Effect.gen(function* () {
              const sql = yield* open({ path: file, key: keyOf(5), identity: "account", generation: "fresh", migrations: before(mirrorMigrations, "0008_change_log") });
              yield* sql`INSERT INTO entity (kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision, removed_at, conflict, fence_epoch, digest, text, stamp) VALUES
                ('message', 'listed', 'granted', 'log', NULL, 10, '{"author":null}', 'listed body', 11, 10, NULL, 1, 0, 'one', 'listed text', 7),
                ('message', 'answered', 'granted', 'cache', 60000, 20, '{"author":null}', 'answered body', 13, 20, NULL, 0, 0, NULL, NULL, 8),
                ('message', 'gone', 'granted', 'log', NULL, 30, '{"author":null}', '', 0, 30, 30, 0, NULL, NULL, NULL, NULL)`;
              return yield* rows(sql);
            }),
          );
          const { mirror, sql } = yield* mirrorAt(file, "retained");
          const later = yield* rows(sql);
          const numbers = { rows: yield* sql`SELECT DISTINCT seq FROM entity`, head: yield* head(sql), news: (yield* changes(sql, { after: 0, limit: 10 })).items, held: (yield* entities(sql, { limit: 10 })).items };
          yield* mirror.put(observation("listed", "new body", { readAt: 40, revision: 40 }));
          return { earlier, later, numbers, changed: (yield* changes(sql, { after: 0, limit: 10 })).items.map(lineOf), log: yield* logOf(sql) };
        }),
      );
      expect(outcome.earlier).toHaveLength(3);
      expect(outcome).toEqual({ earlier: outcome.earlier, later: outcome.earlier, numbers: {
          rows: [{ seq: 0 }],
          head: { generation: null, sequence: 0 },
          news: [],
          held: [
            { sequence: 0, kind: "message", id: "gone", removed: true, body: null, digest: null },
            { sequence: 0, kind: "message", id: "listed", removed: false, body: "listed body", digest: "one" },
          ],
        },
        changed: ["1 updated listed new body"], log: { generation: null, sequence: 1 } });
    });
  });
});

describe("a row of a list beside an answer of one read", () => {
  const listed = observation("m1", "listed body", { text: "walrus notes" });
  const answered = observation("m1", "answered body", { text: "", retention: cache(1_000), readAt: 10, revision: 10 });
  const rowsOf = (sql: SqlClient.SqlClient) => sql`SELECT class, body, text, read_at AS readAt, scope FROM entity WHERE id = 'm1'`;
  const seenBy = (mirror: Mirror) => Effect.map(search({ query: "walrus", interval: { start: 0, end: 5 }, accounts: [{ account: "a", scopes: ["granted"], mirror }] }), ({ hits, negative }) => ({ hits: hits.map(({ id }) => id), negative }));

  test("a search finds the listed message before and after the maximum age of a later answer, whose put leaves the row as it is", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(listed);
          yield* mirror.verified({ scope: "granted", entity: "message", start: 0, end: 5, fenceEpoch: 0, kind: "searchable", members: ["m1"] });
          const alone = yield* seenBy(mirror);
          yield* TestClock.setTime(10);
          yield* mirror.put(answered);
          const before = yield* seenBy(mirror);
          yield* TestClock.setTime(2_000);
          yield* mirror.put(answered);
          yield* mirror.put(observation("m2", "another body"));
          return { alone, before, after: yield* seenBy(mirror), rows: (yield* rowsOf(sql))[0] };
        }),
      );
      const found = { hits: ["m1"], negative: false };
      expect(outcome).toEqual({ alone: found, before: found, after: found, rows: { class: "log", body: "listed body", text: "walrus notes", readAt: 0, scope: "granted" } });
    });
  });

  test("an answer at the revision of the listed row leaves that row as it is", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(listed);
          const written = yield* mirror.put({ ...answered, readAt: listed.readAt, revision: listed.revision, digest: "one" });
          return { written, rows: yield* sql`SELECT class, body, digest FROM entity WHERE id = 'm1'` };
        }),
      );
      expect(outcome).toEqual({ written: "discarded", rows: [{ class: "log", body: "listed body", digest: null }] });
    });
  });

  test.each([
    ["at a later read", 20, listed.body],
    ["at the same read time with an equal body", 10, answered.body],
    ["at the same read time with another body", 10, listed.body],
  ])("the row of a list replaces a stored answer %s and stays after the maximum age of the answer", async (_, readAt, body) => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(answered);
          const written = yield* mirror.put({ ...listed, body, readAt, revision: readAt });
          yield* TestClock.setTime(2_000);
          yield* mirror.put(observation("m2", "another body"));
          return { written, hits: yield* found(mirror, "walrus"), rows: (yield* rowsOf(sql))[0] };
        }),
      );
      expect(outcome).toEqual({ written: "stored", hits: ["m1"], rows: { class: "log", body, text: "walrus notes", readAt, scope: "granted" } });
    });
  });
});

describe("coverage epochs", () => {
  test("C1 a range verified at the current scope fence epoch covers its scope until a write to that entity is marked", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        withJournal(
          path.join(directory, "journal.db"),
          (journal) =>
            Effect.gen(function* () {
              const { mirror } = yield* mirrorAt(path.join(directory, "a.db"), "fresh", mirrorMigrations, { fence: { account: "account-a", check: ledger(journal) } });
              const epoch = Effect.orDie(journal.fenceOf("account-a", scopeFenceOf("message")));
              yield* mirror.verified({ scope: "message", entity: "message", start: 0, end: 10, fenceEpoch: yield* epoch, kind: "searchable", members: [] });
              const covered = [yield* mirror.covers("message", 0, 10)];
              const { claim } = yield* Effect.orDie(journal.admit(budgetOf(), writeOf({ invalidates: [fenceOf("message", "k")] })));
              yield* Effect.orDie(journal.handoff(claim.id, Effect.void));
              covered.push(yield* mirror.covers("message", 0, 10));
              yield* Effect.orDie(journal.settle(claim.id, { outcome: "committed" }, "succeeded"));
              covered.push(yield* mirror.covers("message", 0, 10));
              yield* mirror.verified({ scope: "message", entity: "message", start: 0, end: 10, fenceEpoch: yield* epoch, kind: "searchable", members: [] });
              covered.push(yield* mirror.covers("message", 0, 10));
              return { covered, epoch: yield* epoch };
            }),
          { generation: "fresh" },
        ),
      );
      expect(outcome).toEqual({ covered: [true, false, false, true], epoch: 2 });
    });
  });
});

describe("searchable coverage", () => {
  const thread = (conversation: string) => `message${JSON.stringify({ conversation })}`;

  test("a put that moves a member to another thread between the identity check and the range insert waits for the range, then withdraws it, so no searchable range stays", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const [canonical, legacy] = [thread("c-4"), thread("old-4")];
          const checked = yield* Deferred.make<void>();
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh", mirrorMigrations, {
            beforeRange: Effect.andThen(Deferred.succeed(checked, undefined), Effect.promise(() => Bun.sleep(50))),
          });
          for (const id of ["m1", "m2", "m3"]) yield* mirror.put(observation(id, `Message ${id}`, { scope: canonical, text: `Message ${id}`, revision: 1 }));
          const moved = yield* Deferred.make<string>();
          yield* Effect.forkChild(Effect.andThen(Deferred.await(checked), Effect.flatMap(Effect.orDie(mirror.put(observation("m3", "Message m3", { scope: legacy, text: "Message m3", revision: 2 }))), (written) => Deferred.succeed(moved, written))));
          const inserted = yield* mirror.verified({ scope: canonical, entity: "message", start: 0, end: 10, fenceEpoch: 0, kind: "searchable", members: ["m1", "m2", "m3"] });
          const written = yield* Deferred.await(moved);
          const ranges = yield* sql<{ readonly scope: string; readonly kind: string }>`SELECT scope, kind FROM coverage ORDER BY rowid`;
          const scopes = yield* sql<{ readonly id: string; readonly scope: string }>`SELECT id, scope FROM entity ORDER BY id`;
          return { inserted, written, ranges, m3: scopes.find(({ id }) => id === "m3")?.scope };
        }),
      );
      expect(outcome).toEqual({ inserted: true, written: "stored", ranges: [], m3: 'message{"conversation":"old-4"}' });
    });
  });

  test("a searchable range over a member that left its thread before the range is written is refused, and a membership range needs no members", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const [canonical, legacy] = [thread("c-4"), thread("old-4")];
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          for (const id of ["m1", "m2"]) yield* mirror.put(observation(id, `Message ${id}`, { scope: canonical, text: `Message ${id}` }));
          yield* mirror.put(observation("m3", "Message m3", { scope: legacy, text: "Message m3" }));
          const range = { scope: canonical, entity: "message", start: 0, end: 10, fenceEpoch: 0 } as const;
          const searchable = yield* mirror.verified({ ...range, kind: "searchable", members: ["m1", "m2", "m3"] });
          const membership = yield* mirror.verified({ ...range, kind: "membership" });
          return { searchable, membership, ranges: yield* sql`SELECT kind FROM coverage`, covers: yield* mirror.covers(canonical, 0, 10) };
        }),
      );
      expect(outcome).toEqual({ searchable: false, membership: true, ranges: [{ kind: "membership" }], covers: false });
    });
  });
});
