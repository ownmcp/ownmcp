import { describe, expect, test } from "bun:test";
import path from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { type Mirror, mirrorMigrations, type Observation } from "./mirror.ts";
import { readOpened } from "./store.ts";
import { cache, logOf, mirrorAt, observation, runMirror } from "./test/mirror-support.ts";
import { keyOf, scratch } from "./test/support.ts";

const read = (readAt: number, body: string, overrides: Partial<Observation> = {}) => observation("m1", body, { readAt, revision: readAt, ...overrides });

const rowsOf = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly id: string; readonly class: string; readonly removed: number; readonly body: string; readonly seq: number }>`SELECT id, class, removed_at IS NOT NULL AS removed, body, seq FROM entity ORDER BY id, kind`,
    (rows) => rows.map((row) => `${row.id} ${row.class} ${row.removed === 1 ? "removed" : row.body} ${row.seq}`),
  );

type Seen = { readonly sequence: number | undefined; readonly rows: ReadonlyArray<string> };

const logged = <A, E>(use: (context: { readonly mirror: Mirror; readonly sql: SqlClient.SqlClient; readonly seen: Effect.Effect<Seen, unknown> }) => Effect.Effect<A, E>) =>
  scratch((directory) =>
    runMirror(
      Effect.gen(function* () {
        const file = path.join(directory, "a.db");
        const { mirror, sql } = yield* mirrorAt(file, "fresh");
        const reader = yield* readOpened({ path: file, key: keyOf(5), identity: "account", generation: "retained", migrations: mirrorMigrations });
        const seen = reader.withTransaction(Effect.gen(function* () {
          return { sequence: (yield* logOf(reader))?.sequence, rows: yield* rowsOf(reader) };
        }));
        return yield* use({ mirror, sql, seen });
      }),
    ),
  );

describe("the numbers of a log", () => {
  test("the same page read twice is one change", async () => {
    const outcome = await logged(({ mirror, seen }) =>
      Effect.gen(function* () {
        const written = [yield* mirror.put(read(10, "first")), yield* mirror.put(read(20, "first")), yield* mirror.put(read(20, "first"))];
        return { written, seen: yield* seen };
      }),
    );
    expect(outcome).toEqual({ written: ["stored", "stored", "unchanged"], seen: { sequence: 1, rows: ["m1 log first 1"] } });
  });

  test("a new body is a change, and so is a new digest alone, at a later read and at the same read time, and a digest that is gone", async () => {
    const outcome = await logged(({ mirror, sql, seen }) =>
      Effect.gen(function* () {
        const after = (row: Observation) =>
          Effect.gen(function* () {
            yield* mirror.put(row);
            const [saved] = yield* sql<{ readonly digest: string | null }>`SELECT digest FROM entity`;
            return { ...(yield* seen), digest: saved?.digest };
          });
        return [
          yield* after(read(10, "first")),
          yield* after(read(20, "second")),
          yield* after(read(30, "second", { digest: "one" })),
          yield* after(read(30, "second", { digest: "two" })),
          yield* after(read(30, "second", { digest: "two" })),
          yield* after(read(40, "second")),
        ];
      }),
    );
    expect(outcome).toEqual([
      { sequence: 1, rows: ["m1 log first 1"], digest: null },
      { sequence: 2, rows: ["m1 log second 2"], digest: null },
      { sequence: 3, rows: ["m1 log second 3"], digest: "one" },
      { sequence: 4, rows: ["m1 log second 4"], digest: "two" },
      { sequence: 4, rows: ["m1 log second 4"], digest: "two" },
      { sequence: 5, rows: ["m1 log second 5"], digest: null },
    ]);
  });

  test("another attribution, another scope and a conflict mark of a page row take no number", async () => {
    const outcome = await logged(({ mirror, sql, seen }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(10, "first"));
        const written = [
          yield* mirror.put(read(20, "first", { attribution: { author: { id: "author-2", name: "Pat" } } })),
          yield* mirror.put(read(30, "first", { scope: "moved" })),
          yield* mirror.put(read(30, "other", { scope: "moved" })),
        ];
        return { written, row: yield* sql`SELECT scope, conflict FROM entity`, seen: yield* seen };
      }),
    );
    expect(outcome).toEqual({ written: ["stored", "stored", "conflict"], row: [{ scope: "moved", conflict: 1 }], seen: { sequence: 1, rows: ["m1 log first 1"] } });
  });

  test("a cached answer takes no number when it is stored, expires, is stored again and is withdrawn", async () => {
    const outcome = await logged(({ mirror, seen }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(0, "answer", { retention: cache(1_000) }));
        const stored = yield* seen;
        yield* TestClock.setTime(2_000);
        yield* mirror.put(read(2_000, "answer", { retention: cache(1_000) }));
        const again = yield* seen;
        yield* mirror.invalidate("message", "m1");
        return { stored, again, withdrawn: yield* seen };
      }),
    );
    const held = { sequence: 0, rows: ["m1 cache answer 0"] };
    expect(outcome).toEqual({ stored: held, again: held, withdrawn: { sequence: 0, rows: [] } });
  });

  test("a page that brings a cached entity with the same content is one change", async () => {
    const outcome = await logged(({ mirror, seen }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(10, "first", { retention: cache(1_000) }));
        const written = yield* mirror.put(read(20, "first"));
        return { written, seen: yield* seen };
      }),
    );
    expect(outcome).toEqual({ written: "stored", seen: { sequence: 1, rows: ["m1 log first 1"] } });
  });

  test("a page whose read began before a cached answer replaces the answer, and its row outlives the maximum age of the answer", async () => {
    const outcome = await logged(({ mirror, seen }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(100, "answer", { retention: cache(1_000) }));
        const written = yield* mirror.put(read(90, "page"));
        yield* TestClock.setTime(5_000);
        yield* mirror.invalidate("message", "m1");
        return { written, seen: yield* seen };
      }),
    );
    expect(outcome).toEqual({ written: "stored", seen: { sequence: 1, rows: ["m1 log page 1"] } });
  });

  test("a cached answer read after a removal is discarded, and the removal stays after the maximum age of the answer", async () => {
    const outcome = await logged(({ mirror, seen }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(10, "first"));
        yield* mirror.remove("message", "m1", "granted", 20);
        const written = yield* mirror.put(read(30, "answer", { retention: cache(1_000) }));
        const before = yield* seen;
        yield* TestClock.setTime(5_000);
        yield* mirror.invalidate("message", "m1");
        return { written, before, after: yield* seen };
      }),
    );
    const removal = { sequence: 2, rows: ["m1 log removed 2"] };
    expect(outcome).toEqual({ written: "discarded", before: removal, after: removal });
  });

  test("a removal stays under a page whose read began before it or with it, and a page whose read began after it brings the entity back", async () => {
    const outcome = await logged(({ mirror, seen }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(10, "first"));
        yield* mirror.remove("message", "m1", "granted", 20);
        const early = [yield* mirror.put(read(19, "first")), yield* mirror.put(read(20, "first"))];
        const removed = yield* seen;
        yield* mirror.put(read(21, "first"));
        return { early, removed, returned: yield* seen };
      }),
    );
    expect(outcome).toEqual({ early: ["stale", "stale"], removed: { sequence: 2, rows: ["m1 log removed 2"] }, returned: { sequence: 3, rows: ["m1 log first 3"] } });
  });

  test("a removal of an unknown or a cached entity is a change, and a later removal of a removed one is none", async () => {
    const outcome = await logged(({ mirror, seen }) =>
      Effect.gen(function* () {
        yield* mirror.remove("message", "unknown", "granted", 10);
        yield* mirror.put(read(10, "answer", { retention: cache(1_000) }));
        yield* mirror.remove("message", "m1", "granted", 20);
        const first = yield* seen;
        const again = yield* mirror.remove("message", "m1", "granted", 30);
        return { first, again, second: yield* seen };
      }),
    );
    const removals = { sequence: 2, rows: ["m1 log removed 2", "unknown log removed 1"] };
    expect(outcome).toEqual({ first: removals, again: "stored", second: removals });
  });

  test("a rolled back change gives its number back, alone or beside another one that is committed", async () => {
    const outcome = await logged(({ mirror, sql, seen }) =>
      Effect.gen(function* () {
        const rolledBack = (row: Observation) => Effect.ignore(sql.withTransaction(Effect.andThen(mirror.put(row), Effect.fail("rolled back"))));
        yield* rolledBack(read(10, "first"));
        const none = yield* seen;
        yield* sql.withTransaction(Effect.andThen(rolledBack(read(10, "first")), mirror.put(observation("m2", "second"))));
        const beside = yield* seen;
        yield* mirror.put(read(10, "first"));
        return { none, beside, next: yield* seen };
      }),
    );
    expect(outcome).toEqual({ none: { sequence: 0, rows: [] }, beside: { sequence: 1, rows: ["m2 log second 1"] }, next: { sequence: 2, rows: ["m1 log first 2", "m2 log second 1"] } });
  });
});
