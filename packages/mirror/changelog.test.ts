import { describe, expect, test } from "bun:test";
import { copyFileSync, statSync } from "node:fs";
import path from "node:path";
import { Deferred, Effect, Exit, Fiber, PubSub, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import type { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Carrier } from "./carrier.ts";
import { changes, checkpoint, entities, type EntityCursor, follow, head, makeWakes } from "./changelog.ts";
import { type Mirror, mirrorMigrations, type Observation } from "./mirror.ts";
import { readOpened } from "./store.ts";
import { batch, caughtUp, change, checkpointsOf, event, gap, loggedAt, newsOf, onLog, reader, readerAt, revised, snapped, step, storedOf } from "./test/changelog-support.ts";
import { handlesAt, makeLog, openFence, outcome as endOf, runLifetime, seeded, vaultOf } from "./test/lifetime-support.ts";
import { cache, logOf, mirrorAt, observation, runMirror } from "./test/mirror-support.ts";
import { carrier, keyOf, scratch } from "./test/support.ts";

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

const messages = { scope: "granted", entity: "message", fenceEpoch: 0, kind: "searchable" } as const;
const verdictsOf = (committed: { readonly _tag: string; readonly changes?: ReadonlyArray<string> }) => committed.changes ?? [committed._tag];

describe("what a reader of the log gets", () => {
  test("a page read twice is one change and one hint, and a new body and a new digest alone are an update each", async () => {
    const outcome = await onLog(({ mirror, hints, news }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(10, "first"));
        yield* mirror.put(read(20, "first"));
        const twice = { news: yield* news, hints: [...hints] };
        yield* mirror.put(read(30, "second"));
        const body = yield* news;
        yield* mirror.put(read(40, "second", { digest: "d1" }));
        return { twice, body, digest: yield* news, hints };
      }),
    );
    expect(outcome).toEqual({ twice: { news: ["1 updated m1 first"], hints: [1] }, body: ["2 updated m1 second"], digest: ["3 updated m1 second (d1)"], hints: [1, 2, 3] });
  });

  test("a cached answer that is stored, expires, is withdrawn and is stored again shows in no read and gives no hint", async () => {
    const outcome = await onLog(({ mirror, read: reading, hints, news, held }) =>
      Effect.gen(function* () {
        const states: Array<unknown> = [];
        const look = Effect.gen(function* () {
          states.push({ news: yield* news, held: yield* held, head: yield* head(reading) });
        });
        yield* mirror.put(read(0, "answer", { retention: cache(1_000) }));
        yield* look;
        yield* TestClock.setTime(2_000);
        yield* mirror.put(read(2_000, "answer", { retention: cache(1_000) }));
        yield* look;
        yield* mirror.invalidate("message", "m1");
        yield* look;
        yield* mirror.put(read(2_000, "answer", { retention: cache(1_000) }));
        yield* look;
        return { states, hints };
      }),
    );
    expect(outcome).toEqual({ states: Array.from({ length: 4 }, () => ({ news: [], held: [], head: { generation: null, sequence: 0 } })), hints: [] });
  });

  test("a page that brings a cached entity is one update", async () => {
    const outcome = await onLog(({ mirror, news }) => Effect.andThen(mirror.put(read(10, "first", { retention: cache(1_000) })), Effect.andThen(mirror.put(read(20, "first")), news)));
    expect(outcome).toEqual(["1 updated m1 first"]);
  });

  test("an occurrence that arrived before a cached answer replaces it, and its row outlives the maximum age of the answer", async () => {
    const outcome = await onLog(({ mirror, news, held }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(100, "answer", { retention: cache(1_000) }));
        const written = verdictsOf(yield* mirror.commit(batch([event("o1", "event", { at: 90 })])));
        yield* TestClock.setTime(5_000);
        yield* mirror.invalidate("message", "m1");
        return { written, news: yield* news, held: yield* held };
      }),
    );
    expect(outcome).toEqual({ written: ["applied"], news: ["1 stream/o1 applied m1 event"], held: ["m1 event 1"] });
  });

  test("a removal reaches the reader although a cached answer came after it, and a late older occurrence is kept under it", async () => {
    const outcome = await onLog(({ mirror, news }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(10, "first"));
        yield* mirror.remove("message", "m1", "granted", 20);
        yield* mirror.put(read(30, "answer", { retention: cache(1_000) }));
        const removal = yield* news;
        yield* TestClock.setTime(5_000);
        const late = verdictsOf(yield* mirror.commit(batch([event("o1", "older", { at: 15 })])));
        return { removal, late, news: yield* news };
      }),
    );
    expect(outcome).toEqual({ removal: ["2 updated m1 removed"], late: ["kept"], news: ["2 updated m1 removed", "3 stream/o1 kept m1 removed"] });
  });

  test("another attribution, another scope and a conflict mark give no hint", async () => {
    const outcome = await onLog(({ mirror, hints, news }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(10, "first"));
        yield* mirror.put(read(20, "first", { attribution: { author: { id: "author-2", name: "Pat" } } }));
        yield* mirror.put(read(30, "first", { scope: "moved" }));
        yield* mirror.put(read(30, "other", { scope: "moved" }));
        return { hints, news: yield* news };
      }),
    );
    expect(outcome).toEqual({ hints: [1], news: ["1 updated m1 first"] });
  });

  test("an applied occurrence arrives alone, and a later page with another body arrives as an update", async () => {
    const outcome = await onLog(({ mirror, read: reading, news }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch([event("o1", "event", { at: 10 })]));
        const first = yield* news;
        yield* mirror.put(read(20, "page"));
        return { first, second: yield* newsOf(reading, 1) };
      }),
    );
    expect(outcome).toEqual({ first: ["1 stream/o1 applied m1 event"], second: ["2 updated m1 page"] });
  });

  test("an occurrence carries the time of its arrival, and an update the time of its page", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(2_000);
        yield* mirror.commit(batch([event("o1", "event", { at: 1_033 })]));
        const times = (after: number) => Effect.map(changes(reading, { after, limit: 10 }), ({ items }) => items.map((item) => (item._tag === "gap" ? item._tag : [item._tag, item.time])));
        const first = yield* times(0);
        yield* mirror.put(read(1_500, "page"));
        yield* mirror.commit(batch([event("o2", "older", { at: 1_400 })]));
        return { first, all: yield* times(0) };
      }),
    );
    expect(outcome).toEqual({ first: [["event", 1_033]], all: [["event", 1_033], ["updated", 1_500], ["event", 1_400]] });
  });

  test("a reader with a limit of one, and one whose kinds match nothing for 1,000 changes, get each change once from the number in the answer", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch(Array.from({ length: 5 }, (_, index) => event(`o${index}`, `body ${index}`, { id: `m${index}`, at: 1 }))));
        const single = reader();
        yield* caughtUp(reading, single, 1);
        yield* mirror.commit(batch([...Array.from({ length: 1_000 }, (_, index) => event(`p${index}`, "person", { id: `p${index}`, kind: "person", at: 1 })), event("last", "last", { id: "z", at: 1 })]));
        const found: Array<string> = [];
        let after = 5;
        let short = 0;
        while (true) {
          const page = yield* changes(reading, { after, kinds: ["message"], limit: 100 });
          if (page.items.length === 0) short += 1;
          found.push(...page.items.map((item) => `${item.sequence} ${item._tag}`));
          if (page.complete === page.head.sequence || page.complete <= after) break;
          after = page.complete;
        }
        const snapshot: Array<string> = [];
        let cursor: EntityCursor | undefined;
        while (true) {
          const page = yield* entities(reading, { after: cursor, kinds: ["message"], limit: 100 });
          snapshot.push(...page.items.map(({ id }) => id));
          cursor = page.examined;
          if (page.done) break;
        }
        return { single: single.occurrences, found, short: short > 5, snapshot };
      }),
    );
    expect(outcome).toEqual({ single: ["o0", "o1", "o2", "o3", "o4"].map((name) => `stream/${name}`), found: ["1006 event"], short: true, snapshot: ["m0", "m1", "m2", "m3", "m4", "z"] });
  });

  test("a reader for one kind gets no update of another kind", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        yield* mirror.put(observation("m1", "message"));
        yield* mirror.put(observation("p1", "Pat", { kind: "person" }));
        return yield* newsOf(reading, 0, ["person"]);
      }),
    );
    expect(outcome).toEqual(["2 updated person:p1 Pat"]);
  });

  test("a read stops at the number it was asked for, and a position above the head stays where it is", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch([event("o1", "one", { id: "a" }), event("o2", "two", { id: "b" }), event("o3", "three", { id: "c" })]));
        const [upTo, above] = [yield* changes(reading, { after: 1, through: 2, limit: 10 }), yield* changes(reading, { after: 9, limit: 10 })];
        return { upTo: [upTo.items.map(({ sequence }) => sequence), upTo.complete, upTo.head.sequence], above: [above.items.length, above.complete, above.head.sequence] };
      }),
    );
    expect(outcome).toEqual({ upTo: [[2], 2, 3], above: [0, 9, 3] });
  });

  test("ids are ordered by their bytes and then by their kind", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        const named = [["b", "message"], ["a", "person"], ["B", "message"], ["é", "message"], ["a", "message"], ["10", "message"], ["9", "message"]] as const;
        yield* mirror.commit(batch(named.map(([id, kind], index) => event(`o${index}`, "body", { id, kind }))));
        const pages: Array<string> = [];
        let after: EntityCursor | undefined;
        while (true) {
          const page = yield* entities(reading, { after, limit: 2 });
          pages.push(...page.items.map(({ id, kind }) => `${id} ${kind}`));
          after = page.examined;
          if (page.done) return pages;
        }
      }),
    );
    expect(outcome).toEqual(["10 message", "9 message", "B message", "a message", "a person", "b message", "é message"]);
  });

  test("a mirror without an epoch answers each read and has no generation", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        yield* mirror.put(read(10, "first"));
        return [yield* head(reading), (yield* changes(reading, { after: 0, limit: 10 })).head, (yield* entities(reading, { limit: 10 })).head];
      }),
    );
    expect(outcome).toEqual(Array.from({ length: 3 }, () => ({ generation: null, sequence: 1 })));
  });
});

describe("a batch of occurrences", () => {
  test("an occurrence delivered twice, in one batch and in two, has one row and one number", async () => {
    const outcome = await onLog(({ mirror, hints, news }) =>
      Effect.gen(function* () {
        const one = event("o1", "first", { at: 10 });
        const written = [verdictsOf(yield* mirror.commit(batch([one, one]))), verdictsOf(yield* mirror.commit(batch([one])))];
        return { written, news: yield* news, hints };
      }),
    );
    expect(outcome).toEqual({ written: [["applied", "known"], ["known"]], news: ["1 stream/o1 applied m1 first"], hints: [1] });
  });

  test("an edit with an occurrence of its own replaces the body, also at the time of the message, and an edit with a known occurrence is dropped", async () => {
    const outcome = await onLog(({ mirror, news }) =>
      Effect.gen(function* () {
        const told = [event("o1", "first", { at: 10 }), event("o2", "second", { at: 10 }), event("o3", "third", { at: 11 }), event("o1", "fourth", { at: 12 })];
        const written = verdictsOf(yield* mirror.commit(batch(told)));
        return { written, body: (yield* mirror.get("message", "m1"))?.body, news: yield* news };
      }),
    );
    expect(outcome).toEqual({ written: ["applied", "applied", "applied", "known"], body: "third", news: ["1 stream/o1 applied m1 first", "2 stream/o2 applied m1 second", "3 stream/o3 applied m1 third"] });
  });

  test("an occurrence brings its author and its scope to the entity", async () => {
    const attribution = { author: { id: "author-2", name: "Pat" } };
    const outcome = await onLog(({ mirror }) =>
      Effect.andThen(mirror.commit(batch([{ occurrence: "o1", kind: "message", id: "m1", scope: "elsewhere", arrivedAt: 10, removed: false, body: "first", attribution }])), mirror.get("message", "m1")),
    );
    expect(outcome).toMatchObject({ body: "first", scope: "elsewhere", attribution });
  });

  test("a batch of known occurrences moves the checkpoint, takes no number and gives no hint", async () => {
    const outcome = await onLog(({ mirror, read: reading, hints, news }) =>
      Effect.gen(function* () {
        const one = event("o1", "first", { at: 10 });
        yield* mirror.commit(batch([one], { checkpoint: step(null, "16") }));
        yield* mirror.commit(batch([one], { checkpoint: step("16", "17") }));
        return { checkpoints: yield* checkpointsOf(reading), news: yield* news, hints };
      }),
    );
    expect(outcome).toEqual({ checkpoints: ["stream/all e1 17"], news: ["1 stream/o1 applied m1 first"], hints: [1] });
  });

  test("two sources with the same tokens and occurrence ids have their own checkpoints and rows", async () => {
    const outcome = await onLog(({ mirror, read: reading, news }) =>
      Effect.gen(function* () {
        const written = [];
        for (const source of ["left", "right"]) written.push(verdictsOf(yield* mirror.commit({ source, changes: [event("o1", source, { id: source })], checkpoint: step(null, "16") })));
        yield* mirror.commit({ source: "left", changes: [], checkpoint: step("16", "17") });
        return { written, news: yield* news, checkpoints: yield* checkpointsOf(reading) };
      }),
    );
    expect(outcome).toEqual({ written: [["applied"], ["applied"]], news: ["1 left/o1 applied left left", "2 right/o1 applied right right"], checkpoints: ["left/all e1 17", "right/all e1 16"] });
  });

  test("two events that share a token lose nothing when the process ends between them", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const [one, two] = [event("o1", "one", { id: "a" }), event("o2", "two", { id: "b" })];
      const first = await runMirror(
        Effect.gen(function* () {
          const { mirror, read: reading } = yield* loggedAt(file, "fresh");
          yield* mirror.commit(batch([], { checkpoint: step(null, "16") }));
          yield* mirror.commit(batch([one]));
          return yield* checkpointsOf(reading);
        }),
      );
      const second = await runMirror(
        Effect.gen(function* () {
          const { mirror, read: reading, news } = yield* loggedAt(file, "retained");
          const written = verdictsOf(yield* mirror.commit(batch([one, two], { checkpoint: step("16", "17") })));
          return { written, checkpoints: yield* checkpointsOf(reading), news: yield* news };
        }),
      );
      expect({ first, second }).toEqual({
        first: ["stream/all e1 16"],
        second: { written: ["known", "applied"], checkpoints: ["stream/all e1 17"], news: ["1 stream/o1 applied a one", "2 stream/o2 applied b two"] },
      });
    });
  });

  test("a source reads its checkpoint of a scope before its first batch and after the first of two events that share a token", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        const saved = Effect.all([checkpoint(reading, { source: "stream", scope: "chat" }), checkpoint(reading, { source: "stream", scope: "list" }), checkpoint(reading, { source: "second", scope: "chat" })]);
        const fresh = yield* saved;
        yield* mirror.commit(batch([], { checkpoint: step(null, "16", { scope: "chat" }) }));
        yield* mirror.commit(batch([event("o1", "one")]));
        const between = yield* saved;
        yield* mirror.commit(batch([], { checkpoint: step(null, "3", { scope: "list", epoch: "l5" }) }));
        return { fresh, between, later: yield* saved };
      }),
    );
    const chat = { epoch: "e1", token: "16" };
    expect(outcome).toEqual({ fresh: [null, null, null], between: [chat, null, null], later: [chat, { epoch: "l5", token: "3" }, null] });
  });

  test("a batch that follows an older or another checkpoint writes nothing, gives no hint and gets the saved checkpoint", async () => {
    const outcome = await onLog(({ mirror, read: reading, hints, news }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch([event("o1", "one")], { checkpoint: step(null, "30") }));
        const late = [event("late", "late", { at: 20 })];
        const refused = [
          yield* mirror.commit(batch(late, { gaps: [gap("16", "17")], coverage: [{ ...messages, start: 0, end: 9, members: [] }], checkpoint: step("16", "17") })),
          yield* mirror.commit(batch(late, { checkpoint: step(null, "17") })),
          yield* mirror.commit(batch(late, { checkpoint: step("16", "17", { scope: "other" }) })),
        ];
        return { refused, news: yield* news, hints, checkpoints: yield* checkpointsOf(reading), covered: yield* mirror.covers("granted", 0, 9) };
      }),
    );
    const saved = { _tag: "Stale" as const, checkpoint: { epoch: "e1", token: "30" } };
    expect(outcome).toEqual({ refused: [saved, saved, { _tag: "Stale", checkpoint: null }], news: ["1 stream/o1 applied m1 one"], hints: [1], checkpoints: ["stream/all e1 30"], covered: false });
  });

  test("a new epoch of the source needs a gap after the old checkpoint, and the batch after it may repeat that gap", async () => {
    const outcome = await onLog(({ mirror, read: reading, news }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch([], { checkpoint: step(null, "16") }));
        const bare = yield* mirror.commit(batch([event("o1", "one")], { checkpoint: step("16", "3", { epoch: "e2" }) }));
        const elsewhere = yield* mirror.commit(batch([event("o1", "one")], { gaps: [gap("12", null)], checkpoint: step("16", "3", { epoch: "e2" }) }));
        const lost = gap("16", null, { epoch: "e2", noticedAt: 7 });
        const written = [
          yield* mirror.commit(batch([event("o1", "one", { id: "a" })], { gaps: [lost], checkpoint: step("16", "3", { epoch: "e2" }) })),
          yield* mirror.commit(batch([event("o2", "two", { id: "b" })], { gaps: [lost] })),
          yield* mirror.commit(batch([event("o3", "three", { id: "c" })], { checkpoint: step("3", "4", { epoch: "e2" }) })),
        ].map(verdictsOf);
        const unknown = verdictsOf(yield* mirror.commit(batch([event("o4", "four", { id: "d" })], { gaps: [gap(null, null, { epoch: "", noticedAt: 9 })], checkpoint: step("4", "1", { epoch: "e3" }) })));
        return { bare, elsewhere: elsewhere._tag, written, unknown, news: yield* news, checkpoints: yield* checkpointsOf(reading) };
      }),
    );
    expect(outcome).toEqual({
      bare: { _tag: "Stale", checkpoint: { epoch: "e1", token: "16" } },
      elsewhere: "Stale",
      written: [["applied"], ["applied"], ["applied"]],
      unknown: ["applied"],
      news: ["1 gap 16-? - message", "2 stream/o1 applied a one", "3 stream/o2 applied b two", "4 stream/o3 applied c three", "5 gap ?-? - message", "6 stream/o4 applied d four"],
      checkpoints: ["stream/all e3 1"],
    });
  });

  test("a part released inside an outer rollback leaves nothing, and one rolled back inside a commit leaves the other occurrence, which can be read before its one hint", async () => {
    const outcome = await onLog(({ mirror, sql, read: reading, hints, news }) =>
      Effect.gen(function* () {
        const rolledBack = (name: string) => Effect.ignore(sql.withTransaction(Effect.andThen(mirror.commit(batch([event(name, name, { id: name })], { checkpoint: step(null, "1") })), Effect.fail("rolled back"))));
        yield* rolledBack("outer");
        const none = { news: yield* news, hints: [...hints], checkpoints: yield* checkpointsOf(reading) };
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* rolledBack("part");
            yield* mirror.commit(batch([event("o1", "one", { id: "a" }), event("o2", "two", { id: "b" })], { checkpoint: step(null, "2") }));
            yield* mirror.put(observation("c", "page"));
          }),
        );
        return { none, news: yield* news, hints, checkpoints: yield* checkpointsOf(reading) };
      }),
    );
    expect(outcome).toEqual({
      none: { news: [], hints: [], checkpoints: [] },
      news: ["1 stream/o1 applied a one", "2 stream/o2 applied b two", "3 updated c page"],
      hints: [3],
      checkpoints: ["stream/all e1 2"],
    });
  });

  test("a commit gives its hint when the hint of the one before it comes after its first number", async () => {
    const hints = await onLog(({ mirror, sql, hints }) =>
      Effect.gen(function* () {
        const [saved, numbered] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const held = sql.afterCommit(Effect.andThen(Deferred.succeed(saved, undefined), Deferred.await(numbered)));
        const first = yield* Effect.forkChild(sql.withTransaction(Effect.andThen(held, mirror.commit(batch([event("o1", "one", { id: "a" })])))));
        yield* Deferred.await(saved);
        yield* sql.withTransaction(mirror.commit(batch([event("o2", "two", { id: "b" })])).pipe(Effect.andThen(Deferred.succeed(numbered, undefined)), Effect.andThen(Fiber.join(first))));
        return hints;
      }),
    );
    expect(hints).toEqual([1, 2]);
  });
});

describe("a gap of a source", () => {
  test("a batch whose source cannot show a part keeps the rows, the gap and its own two ranges", async () => {
    const outcome = await onLog(({ mirror, news }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch([], { checkpoint: step(null, "20") }));
        const committed = yield* mirror.commit(
          batch([event("20", "twenty", { id: "a" }), event("23", "twenty-three", { id: "b" })], {
            gaps: [gap("20", "23")],
            coverage: [{ ...messages, start: 100, end: 200, members: ["a"] }, { ...messages, start: 300, end: 400, members: ["b"] }],
            checkpoint: step("20", "23"),
          }),
        );
        return { committed, news: yield* news, covers: [yield* mirror.covers("granted", 100, 200), yield* mirror.covers("granted", 300, 400), yield* mirror.covers("granted", 100, 400)] };
      }),
    );
    expect(outcome).toEqual({
      committed: { _tag: "Committed", changes: ["applied", "applied"], coverage: [true, true] },
      news: ["1 gap 20-23 - message", "2 stream/20 applied a twenty", "3 stream/23 applied b twenty-three"],
      covers: [true, true, false],
    });
  });

  test("a gap is written once when its batch comes again after a restart", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const lost = gap("20", "23");
      const [one, two] = [event("o1", "one", { id: "a" }), event("o2", "two", { id: "b" })];
      await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* loggedAt(file, "fresh");
          yield* mirror.commit(batch([], { checkpoint: step(null, "20") }));
          yield* mirror.commit(batch([one], { gaps: [lost] }));
        }),
      );
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, news } = yield* loggedAt(file, "retained");
          const written = verdictsOf(yield* mirror.commit(batch([one, two], { gaps: [{ ...lost, noticedAt: 5 }], checkpoint: step("20", "23") })));
          return { written, news: yield* news };
        }),
      );
      expect(outcome).toEqual({ written: ["known", "applied"], news: ["1 gap 20-23 - message", "2 stream/o1 applied a one", "3 stream/o2 applied b two"] });
    });
  });

  const written = (lists: ReadonlyArray<ReadonlyArray<ReturnType<typeof gap>>>) =>
    onLog(({ mirror, hints, news }) =>
      Effect.gen(function* () {
        for (const gaps of lists) yield* mirror.commit(batch([], { gaps }));
        return { news: yield* news, hints };
      }),
    );

  test("a longer gap from the same start is another one, and so is one with unknown ends that was noticed at another time", async () => {
    expect(await written([[gap("20", "23")], [gap("20", "35")], [gap(null, null, { noticedAt: 1 })], [gap(null, null, { noticedAt: 1 })], [gap(null, null, { noticedAt: 2 })]])).toEqual({
      news: ["1 gap 20-23 - message", "2 gap 20-35 - message", "3 gap ?-? - message", "4 gap ?-? - message"],
      hints: [1, 2, 3, 4],
    });
  });

  test("a gap of one chat and a gap without a scope are two, and the first one again is none", async () => {
    expect(await written([[gap("20", "23", { scope: "chat" })], [gap("20", "23")], [gap("20", "23", { scope: "chat" })]])).toEqual({ news: ["1 gap 20-23 chat message", "2 gap 20-23 - message"], hints: [1, 2] });
  });

  test("two gaps of two kinds in one batch have a number each, and neither the batch again nor another order of the kinds adds one", async () => {
    const both = [gap(null, null, { noticedAt: 7 }), gap(null, null, { noticedAt: 7, kinds: ["course"] })];
    expect(await written([both, both, [gap("1", "2", { kinds: ["message", "course"] })], [gap("1", "2", { kinds: ["course", "message", "course"] })]])).toEqual({
      news: ["1 gap ?-? - message", "2 gap ?-? - course", "3 gap 1-2 - course,message"],
      hints: [2, 3],
    });
  });

  test("a gap that names no kind reaches a caller for any kind", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch([], { gaps: [gap("1", "2", { kinds: [] })] }));
        return [yield* newsOf(reading), yield* newsOf(reading, 0, ["person"])].map((lines) => lines.map((line) => line.trim()));
      }),
    );
    expect(outcome).toEqual([["1 gap 1-2 -"], ["1 gap 1-2 -"]]);
  });

  test("a caller for people alone gets no gap of messages, and one for messages gets it", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch([], { gaps: [gap("20", "23")] }));
        return { people: yield* newsOf(reading, 0, ["person"]), messages: yield* newsOf(reading, 0, ["message", "person"]) };
      }),
    );
    expect(outcome).toEqual({ people: [], messages: ["1 gap 20-23 - message"] });
  });
});

describe("the coverage of a batch", () => {
  test("a coverage that names a removed row is left out and the rest of the batch is written, and one that names the rows that are left is written", async () => {
    const outcome = await onLog(({ mirror, news }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch([event("o1", "one", { id: "a" }), event("o2", "two", { id: "b" })]));
        const first = yield* mirror.commit(batch([event("o3", null, { id: "a", at: 1 })], { coverage: [{ ...messages, start: 0, end: 9, members: ["a", "b"] }], checkpoint: step(null, "1") }));
        const before = yield* mirror.covers("granted", 0, 9);
        const second = yield* mirror.commit(batch([], { coverage: [{ ...messages, start: 0, end: 9, members: ["b"] }] }));
        return { first, before, second, after: yield* mirror.covers("granted", 0, 9), last: (yield* news).at(-1) };
      }),
    );
    expect(outcome).toEqual({
      first: { _tag: "Committed", changes: ["applied"], coverage: [false] },
      before: false,
      second: { _tag: "Committed", changes: [], coverage: [true] },
      after: true,
      last: "3 stream/o3 applied a removed",
    });
  });

  test("a range of people is left out of a scope that has a range of messages, and the rest of the batch is written", async () => {
    const outcome = await onLog(({ mirror, news }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch([], { coverage: [{ ...messages, start: 0, end: 9, members: [] }] }));
        const committed = yield* mirror.commit(batch([event("o1", "Pat", { kind: "person", id: "p" })], { coverage: [{ ...messages, entity: "person", start: 0, end: 9, members: ["p"] }] }));
        return { committed, people: yield* mirror.covers("granted", 0, 9, { kinds: ["person"] }), messages: yield* mirror.covers("granted", 0, 9, { kinds: ["message"] }), news: yield* news };
      }),
    );
    expect(outcome).toEqual({ committed: { _tag: "Committed", changes: ["applied"], coverage: [false] }, people: false, messages: true, news: ["1 stream/o1 applied person:p Pat"] });
  });

  test("a commit without coverage leaves the time of the last proof as it is", async () => {
    const minute = (at: number) => Date.UTC(2026, 11, 30, 10, at);
    const outcome = await onLog(({ mirror }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(minute(3));
        yield* mirror.commit(batch([event("o1", "one", { at: minute(3) })], { coverage: [{ ...messages, start: 0, end: 9, members: ["m1"] }] }));
        yield* TestClock.setTime(minute(4));
        yield* mirror.commit(batch([event("o2", "two", { id: "m2", at: minute(4) })]));
        return [yield* mirror.covers("granted", 0, 9, { verifiedSince: minute(2) }), yield* mirror.covers("granted", 0, 9, { verifiedSince: minute(4) })];
      }),
    );
    expect(outcome).toEqual([true, false]);
  });
});

describe("which change is newer", () => {
  type Write = (mirror: Mirror) => Effect.Effect<string, unknown>;

  const says = (name: string, body: string | null, details: Parameters<typeof event>[2] = {}, source = "stream"): Write => (mirror) => Effect.map(mirror.commit({ source, changes: [event(name, body, details)] }), (committed) => verdictsOf(committed).join());
  const page = (at: number, body: string): Write => (mirror) => mirror.put(read(at, body));

  const after = (...writes: ReadonlyArray<Write>) =>
    onLog(({ mirror, sql, news }) =>
      Effect.gen(function* () {
        const verdicts = yield* Effect.forEach(writes, (write) => write(mirror));
        const [row] = yield* sql<{ readonly body: string; readonly removed: number; readonly time: number; readonly conflict: number }>`SELECT body, removed_at IS NOT NULL AS removed, revision AS time, conflict FROM entity`;
        return { verdicts, row: row === undefined ? "none" : `${row.removed === 1 ? "removed" : row.body} at ${row.time}${row.conflict === 1 ? " in conflict" : ""}`, last: (yield* news).at(-1) };
      }),
    );

  test("two revisions of a message in both orders leave the later body", async () => {
    const [one, two] = [says("o1", "one", { at: 10, revision: revised(1) }), says("o2", "two", { at: 11, revision: revised(2) })];
    const [early, late] = [says("o2", "two", { at: 10, revision: revised(2) }), says("o1", "one", { at: 11, revision: revised(1) })];
    expect([await after(one, two), await after(two, one), await after(early, late)]).toMatchObject([
      { verdicts: ["applied", "applied"], row: "two at 11" },
      { verdicts: ["applied", "kept"], row: "two at 11", last: "2 stream/o1 kept m1 one" },
      { verdicts: ["applied", "kept"], row: "two at 10", last: "2 stream/o1 kept m1 one" },
    ]);
  });

  test("an edit and a removal with small revisions apply over a page with a large time", async () => {
    const now = 1_798_600_000_000;
    expect(await after(page(now, "page"), says("o3", "edit", { at: now + 1, revision: revised(3) }), says("o4", null, { at: now + 2, revision: revised(4) }))).toMatchObject({ verdicts: ["stored", "applied", "applied"], row: `removed at ${now + 2}` });
  });

  test("a late edit is kept under a page that wrote over a newer edit", async () => {
    expect(await after(says("o3", "three", { at: 10, revision: revised(3) }), page(20, "page"), says("o2", "two", { at: 30, revision: revised(2) }))).toMatchObject({ verdicts: ["applied", "stored", "kept"], row: "page at 20" });
  });

  test("a page whose read began before an occurrence arrived, or with it, leaves the body of the occurrence", async () => {
    expect([await after(says("o1", "event", { at: 100 }), page(90, "page")), await after(says("o1", "event", { at: 100 }), page(100, "page"))]).toMatchObject([
      { verdicts: ["applied", "stale"], row: "event at 100" },
      { verdicts: ["applied", "conflict"], row: "event at 100 in conflict" },
    ]);
  });

  test("an occurrence without a revision wins against an equal time and is kept under a later one", async () => {
    expect([await after(page(100, "page"), says("o1", "event", { at: 100 })), await after(page(100, "page"), says("o1", "event", { at: 99 }))]).toMatchObject([
      { verdicts: ["stored", "applied"], row: "event at 100" },
      { verdicts: ["stored", "kept"], row: "page at 100", last: "2 stream/o1 kept m1 event" },
    ]);
  });

  test("a removal applies after the clock went back, and its marker keeps the later time", async () => {
    expect(await after(says("o1", "made", { at: 1_033 }), says("o2", null, { at: 990 }), page(1_000, "page"))).toMatchObject({ verdicts: ["applied", "applied", "stale"], row: "removed at 1033" });
  });

  test("the time of a row stays when an edit with a higher revision arrives after the clock went back", async () => {
    expect(await after(says("o1", "one", { at: 1_033, revision: revised(1) }), says("o2", "two", { at: 981, revision: revised(2) }), page(1_000, "page"))).toMatchObject({ verdicts: ["applied", "applied", "stale"], row: "two at 1033" });
  });

  test("an older creation stays under a removal without a revision, also from a second source and from a new epoch", async () => {
    const removal = says("o2", null, { at: 10 });
    const expected = (source: string) => ({ verdicts: ["applied", "kept"], row: "removed at 10", last: `2 ${source}/o1 kept m1 removed` });
    expect([
      await after(removal, says("o1", "made", { at: 11 })),
      await after(removal, says("o1", "made", { at: 11, revision: revised(9) }, "second")),
      await after(says("o2", null, { at: 10, revision: revised(5) }), says("o1", "made", { at: 11, revision: revised(9, "e2") })),
    ]).toMatchObject([expected("stream"), expected("second"), expected("stream")]);
  });

  test("a removal without a revision forgets the revision of the edit before it", async () => {
    expect(await after(says("o3", "three", { at: 10, revision: revised(3) }), says("gone", null, { at: 11 }), says("o4", "four", { at: 12, revision: revised(4) }))).toMatchObject({ verdicts: ["applied", "applied", "kept"], row: "removed at 11" });
  });

  test("a second removal that cannot be compared leaves the marker without a revision and with the later time", async () => {
    expect(await after(says("o4", null, { at: 10 }), says("o2", null, { at: 11, revision: revised(2) }), says("o3", "back", { at: 12, revision: revised(3) }))).toMatchObject({ verdicts: ["applied", "applied", "kept"], row: "removed at 11" });
  });

  test("a higher revision of the same source and epoch lifts a marker, and a lower one does not", async () => {
    const gone = says("o2", null, { at: 10, revision: revised(2) });
    expect([await after(gone, says("o3", "back", { at: 9, revision: revised(3) })), await after(gone, says("o1", "made", { at: 99, revision: revised(1) }))]).toMatchObject([
      { verdicts: ["applied", "applied"], row: "back at 10", last: "2 stream/o3 applied m1 back" },
      { verdicts: ["applied", "kept"], row: "removed at 10", last: "2 stream/o1 kept m1 removed" },
    ]);
  });

  test("an event with the content of a newer page leaves its revision, so an older event and an older removal are kept", async () => {
    const confirmed = [page(100, "five"), says("o5", "five", { at: 90, revision: revised(5) })];
    const older = [says("o4", "four", { at: 110, revision: revised(4) }), says("o4", null, { at: 110, revision: revised(4) })] as const;
    expect([await after(...confirmed, older[0]), await after(...confirmed, older[1])]).toMatchObject([
      { verdicts: ["stored", "applied", "kept"], row: "five at 100" },
      { verdicts: ["stored", "applied", "kept"], row: "five at 100" },
    ]);
  });

  test("a second source that confirms a row leaves the revision of the first one, so an older event of the first one is kept", async () => {
    expect(await after(says("b7", "seven", { at: 100, revision: revised(7) }), says("a5", "seven", { at: 90, revision: revised(5) }, "second"), says("b6", "six", { at: 110, revision: revised(6) }))).toMatchObject({ verdicts: ["applied", "applied", "kept"], row: "seven at 100" });
  });

  test("the revisions of two sources are not compared, and the later arrival applies", async () => {
    expect(await after(says("a9", "nine", { at: 10, revision: revised(9) }), says("b1", "one", { at: 20, revision: revised(1) }, "second"))).toMatchObject({ verdicts: ["applied", "applied"], row: "one at 20" });
  });

  test("a revision that comes again after a page leaves the body of the page, without a conflict", async () => {
    const [less, more] = ['{"a":1}', '{"a":1,"b":2}'];
    const again = (body: string | null): Write => (mirror) => Effect.map(mirror.commit(batch([change(body, { at: 10, revision: revised(3) })])), (committed) => verdictsOf(committed).join());
    const named = (name: string): Write => says(name, more, { at: 10, revision: revised(3) });
    expect([await after(again(more), page(20, less), again(more)), await after(again(less), page(20, '{"a":2}'), again(less)), await after(named("s1"), page(20, less), named("s2")), await after(again(null), page(20, "back"), again(null))]).toMatchObject([
      { verdicts: ["applied", "stored", "kept"], row: `${less} at 20`, last: `2 updated m1 ${less}` },
      { verdicts: ["applied", "stored", "kept"], row: '{"a":2} at 20' },
      { verdicts: ["applied", "stored", "kept"], row: `${less} at 20` },
      { verdicts: ["applied", "stored", "kept"], row: "back at 20" },
    ]);
  });

  test("a second answer of a revision counts whatever its arrival, until a page has moved the row", async () => {
    const [less, more, other] = ['{"a":1}', '{"a":1,"b":2}', '{"a":2}'];
    const heard = (name: string, body: string, at: number) => says(name, body, { at, revision: revised(3) });
    const read3 = (body: string, at: number): Write => (mirror) => Effect.map(mirror.commit(batch([change(body, { at, revision: revised(3) })])), (committed) => verdictsOf(committed).join());
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<Write>, string, string]> = [
      ["a fill by two occurrences", [heard("x", less, 11), heard("y", more, 10)], "applied", `${more} at 11`],
      ["a fill without an occurrence", [read3(less, 11), read3(more, 10)], "applied", `${more} at 11`],
      ["a fill by an occurrence alone", [read3(less, 11), heard("y", more, 10)], "applied", `${more} at 11`],
      ["a fill after an occurrence confirmed a page", [page(5, less), heard("x", less, 11), heard("y", more, 10)], "applied", `${more} at 11`],
      ["a conflict without an occurrence", [read3(less, 11), read3(other, 10)], "kept", `${less} at 11 in conflict`],
      ["a conflict after an occurrence confirmed a page", [page(5, less), heard("x", less, 11), heard("y", other, 10)], "kept", `${less} at 11 in conflict`],
      ["a repeat from before the page", [heard("x", more, 10), page(20, less), heard("y", more, 11)], "kept", `${less} at 20`],
      ["a repeat from after the page", [heard("x", more, 10), page(20, less), heard("y", more, 25)], "kept", `${less} at 20`],
      ["a repeat from after the page without an occurrence", [read3(more, 10), page(20, less), read3(more, 25)], "kept", `${less} at 20`],
      ["the first answer again after two pages", [read3(more, 10), page(15, more), page(20, less), read3(more, 10)], "kept", `${less} at 20`],
    ];
    const outcome = [];
    for (const [name, writes] of cases) {
      const { verdicts, row } = await after(...writes);
      outcome.push([name, verdicts.at(-1), row]);
    }
    expect(outcome).toEqual(cases.map(([name, , verdict, row]) => [name, verdict, row]));
  });

  test("a contradiction of the present revision keeps its body in the log after the entity came back", async () => {
    const writes = [says("e1", "one", { at: 1, revision: revised(1) }), says("e2", null, { at: 2, revision: revised(2) }), says("e3", '{"a":3}', { at: 3, revision: revised(3) }), says("e4", '{"a":4}', { at: 4, revision: revised(3) })];
    expect(await after(...writes)).toEqual({ verdicts: ["applied", "applied", "applied", "kept"], row: '{"a":3} at 3 in conflict', last: '4 stream/e4 kept m1 {"a":4}' });
  });

  test("a page lifts the marker of an occurrence only when its read began after it", async () => {
    const gone = [says("o1", "one", { at: 10 }), says("o2", null, { at: 20 })];
    expect([await after(...gone, page(20, "page")), await after(...gone, page(21, "page"))]).toMatchObject([
      { verdicts: ["applied", "applied", "stale"], row: "removed at 20" },
      { verdicts: ["applied", "applied", "stored"], row: "page at 21", last: "3 updated m1 page" },
    ]);
  });

  test("two scopes of a source with their own epochs change one row in turn, and the last change stands after the clock went back", async () => {
    const outcome = await onLog(({ mirror, read: reading, held }) =>
      Effect.gen(function* () {
        const hour = 3_600_000;
        const said = (number: number, at: number) => [event(`o${number}`, `body ${number}`, { at, revision: revised(number, "bridge") })];
        const written = [
          yield* mirror.commit(batch(said(1, 2 * hour), { checkpoint: step(null, "1", { scope: "chat", epoch: "c1" }) })),
          yield* mirror.commit(batch(said(2, 2 * hour + 1), { checkpoint: step(null, "8", { scope: "list", epoch: "l5" }) })),
          yield* mirror.commit(batch(said(3, 2 * hour + 2))),
          yield* mirror.commit(batch(said(4, hour), { checkpoint: step("1", "2", { scope: "chat", epoch: "c1" }) })),
        ].map(verdictsOf);
        return { written, held: yield* held, checkpoints: yield* checkpointsOf(reading) };
      }),
    );
    expect(outcome).toEqual({ written: [["applied"], ["applied"], ["applied"], ["applied"]], held: ["m1 body 4 4"], checkpoints: ["stream/chat c1 2", "stream/list l5 8"] });
  });

  test("a removed row comes back with a higher revision after its scope got a new epoch", async () => {
    const outcome = await onLog(({ mirror, held }) =>
      Effect.gen(function* () {
        const revision = (number: number) => ({ revision: revised(number, "bridge") });
        yield* mirror.commit(batch([event("o1", "one", { at: 1, ...revision(1) }), event("o2", null, { at: 2, ...revision(2) })], { checkpoint: step(null, "1") }));
        const written = verdictsOf(yield* mirror.commit(batch([event("o3", "back", { at: 3, ...revision(3) })], { gaps: [gap(null, null)], checkpoint: step("1", "1", { epoch: "e2" }) })));
        return { written, held: yield* held };
      }),
    );
    expect(outcome).toEqual({ written: ["applied"], held: ["m1 back 4"] });
  });

  test("a change without an occurrence writes the entity alone, once", async () => {
    const outcome = await onLog(({ mirror, sql, hints, news }) =>
      Effect.gen(function* () {
        const said = change("body", { at: 10, revision: revised(1) });
        const written = [verdictsOf(yield* mirror.commit(batch([said]))), verdictsOf(yield* mirror.commit(batch([{ ...said, arrivedAt: 20 }]))), verdictsOf(yield* mirror.commit(batch([change("later", { at: 30 })]))), verdictsOf(yield* mirror.commit(batch([change("later", { at: 40 })])))];
        return { written, news: yield* news, hints, rows: yield* sql`SELECT seq FROM change_occurrence` };
      }),
    );
    expect(outcome).toEqual({ written: [["applied"], ["applied"], ["applied"], ["applied"]], news: ["2 updated m1 later"], hints: [1, 2], rows: [] });
  });
});

describe("two answers at one revision", () => {
  const revision = revised(3);
  const saved = JSON.stringify({ title: "Trip", read: true });

  const beside = (body: string | null, digest = "d1") =>
    onLog(({ mirror, sql, news }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch([event("first", saved, { at: 10, revision, digest: "d1", text: "Trip" })]));
        const written = verdictsOf(yield* mirror.commit(batch([event("second", body, { at: 11, revision, digest, text: "Trip Rome" })])));
        const [row] = yield* sql`SELECT body, text, conflict, seq FROM entity`;
        return { written, row, last: (yield* news).at(-1) };
      }),
    );

  const unchanged = { body: saved, text: "Trip", seq: 1 };

  test("one with more fields fills the entity and brings its search text along", async () => {
    const fuller = JSON.stringify({ read: true, city: "Rome", title: "Trip" });
    expect(await beside(fuller)).toEqual({ written: ["applied"], row: { body: fuller, text: "Trip Rome", conflict: 0, seq: 2 }, last: `2 stream/second applied m1 ${fuller} (d1)` });
  });

  test("one that says less, or the same in another order, is kept and leaves the entity as it is", async () => {
    for (const body of [JSON.stringify({ title: "Trip" }), JSON.stringify({ read: true, title: "Trip" })]) expect(await beside(body)).toMatchObject({ written: ["kept"], row: { ...unchanged, conflict: 0 } });
  });

  for (const [name, body, digest] of [
    ["one with another value and one more field", JSON.stringify({ title: "Journey", read: true, city: "Rome" }), "d1"],
    ["one where each side has a field of its own", JSON.stringify({ title: "Trip", city: "Rome" }), "d1"],
    ["one with more fields and another digest", JSON.stringify({ title: "Trip", read: true, city: "Rome" }), "d2"],
    ["one that is no object", JSON.stringify(["Trip"]), "d1"],
    ["a removal", null, "d1"],
  ] as const) {
    test(`${name} is kept, and the saved body stays in conflict`, async () => {
      expect(await beside(body, digest)).toMatchObject({ written: ["kept"], row: { ...unchanged, conflict: 1 } });
    });
  }

  test("a nested value counts by its content, in any order of its fields", async () => {
    const outcome = await onLog(({ mirror }) =>
      Effect.gen(function* () {
        const bodies = [{ from: { name: "Ada", roles: ["guide"] } }, { from: { roles: ["guide"], name: "Ada" }, city: "Rome" }, { from: { name: "Ada", roles: ["host"] }, city: "Rome" }];
        const written = yield* Effect.forEach(bodies, (body, index) => Effect.map(mirror.commit(batch([event(`o${index}`, JSON.stringify(body), { at: index, revision })])), verdictsOf));
        const row = yield* mirror.get("message", "m1");
        return { written: written.flat(), body: row?.body, conflict: row?.conflict, second: JSON.stringify(bodies[1]) };
      }),
    );
    expect(outcome).toMatchObject({ written: ["applied", "applied", "kept"], body: outcome.second, conflict: true });
  });

  test("a fill leaves the conflict of the row as it is", async () => {
    const outcome = await onLog(({ mirror }) =>
      Effect.gen(function* () {
        const bodies = [{ a: 1 }, { a: 2 }, { a: 1, b: 2 }];
        const written = yield* Effect.forEach(bodies, (body, index) => Effect.map(mirror.commit(batch([event(`o${index}`, JSON.stringify(body), { at: index, revision })])), verdictsOf));
        const row = yield* mirror.get("message", "m1");
        return { written: written.flat(), body: row?.body, conflict: row?.conflict };
      }),
    );
    expect(outcome).toEqual({ written: ["applied", "kept", "applied"], body: '{"a":1,"b":2}', conflict: true });
  });

  test("a client that reads between two fills holds what the store holds", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        const client = reader();
        const states: Array<unknown> = [];
        for (const [index, body] of [{ a: 1 }, { a: 1, b: 2 }, { a: 1, b: 2, c: 3 }].entries()) {
          yield* mirror.commit(batch([event(`o${index}`, JSON.stringify(body), { at: index, revision })]));
          yield* caughtUp(reading, client, 10);
          states.push({ client: client.contents(), store: yield* storedOf(reading) });
        }
        return { states, occurrences: client.occurrences };
      }),
    );
    const both = (body: string) => ({ client: [`m1 message ${body}`], store: [`m1 message ${body}`] });
    expect(outcome).toEqual({ states: [both('{"a":1}'), both('{"a":1,"b":2}'), both('{"a":1,"b":2,"c":3}')], occurrences: ["stream/o0", "stream/o1", "stream/o2"] });
  });
});

describe("a writer that ends in the middle", () => {
  const child = path.join(import.meta.dir, "test", "changelog-child.ts");

  for (const way of ["kill", "cancel"] as const) {
    for (const side of ["before", "after"] as const) {
      test(`a ${way} ${side} the commit leaves a reader the old state or the whole new one at every moment`, async () => {
        await scratch(async (directory) => {
          const file = path.join(directory, "a.db");
          await runMirror(Effect.flatMap(loggedAt(file, "fresh"), ({ mirror }) => mirror.commit(batch([event("old", "old", { at: 1 })], { checkpoint: step(null, "16") }))));
          const spawned = Bun.spawn([process.execPath, child, file, way, side], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
          const output = spawned.stdout.getReader();
          const ready = new TextDecoder().decode((await output.read()).value);
          const states = await runMirror(
            Effect.gen(function* () {
              const reading = yield* readerAt(file);
              const state = reading.withTransaction(
                Effect.gen(function* () {
                  const page = yield* changes(reading, { after: 0, limit: 100 });
                  return `${page.items.length} items, ${(yield* checkpointsOf(reading)).join()}, head ${page.head.sequence}, ${(yield* entities(reading, { limit: 100 })).items.length} entities`;
                }),
              );
              const seen = new Set([yield* state]);
              yield* Effect.sync(() => spawned.stdin.end());
              let ended = false;
              void spawned.exited.then(() => (ended = true));
              while (!ended) {
                seen.add(yield* state);
                yield* Effect.promise(() => Bun.sleep(1));
              }
              const last = yield* state;
              return { seen: [...seen.add(last)], last };
            }),
          );
          const [old, whole] = ["1 items, stream/all e1 16, head 1, 1 entities", "52 items, stream/all e1 17, head 52, 50 entities"];
          expect({ ready: ready.trim(), ended: (await spawned.exited) === 0 }).toEqual({ ready: "ready", ended: way === "cancel" });
          expect({ seen: states.seen, last: states.last }).toEqual(side === "before" ? { seen: [old], last: old } : { seen: [old, whole], last: whole });
        });
      });
    }
  }
});

describe("a snapshot in pages", () => {
  const many = 5_001;
  const idOf = (index: number) => String(index).padStart(5, "0");

  const cases: ReadonlyArray<readonly [string, (mirror: Mirror, turn: number) => Effect.Effect<unknown, unknown>]> = [
    ["a fill of a read and of an unread entity", (mirror, turn) => (turn === 1 ? mirror.commit(batch([change('{"a":1,"b":2}', { id: "00002", at: 20, revision: revised(1) }), change('{"a":1,"b":2}', { id: idOf(many), at: 20, revision: revised(1) })])) : Effect.void)],
    ["a removal of a read and of an unread entity", (mirror, turn) => (turn === 1 ? mirror.commit(batch([event("r1", null, { id: "00002", at: 20 }), event("r2", null, { id: idOf(many), at: 20 })])) : Effect.void)],
    ["new entities before and after the cursor", (mirror, turn) => (turn === 1 ? Effect.andThen(mirror.commit(batch([event("a1", "new", { id: "00000" }), event("a2", "new", { id: "09999" })])), mirror.put(observation("00002b", "new page row"))) : Effect.void)],
    [
      "a late occurrence of a read and of an unread entity, then a page",
      (mirror, turn) => (turn === 1 ? Effect.andThen(mirror.commit(batch([event("l1", "old", { id: "00002", at: 5 }), event("l2", "old", { id: idOf(many), at: 5 })])), mirror.put(observation(idOf(many), "page", { readAt: 30, revision: 30 }))) : Effect.void),
    ],
    ["two occurrences on an unread entity", (mirror, turn) => (turn === 1 ? mirror.commit(batch([event("o1", "v2", { id: idOf(many), at: 11 }), event("o2", "v3", { id: idOf(many), at: 12 })])) : Effect.void)],
    ["an occurrence between the last page and the first read", (mirror, turn) => (turn === 3 ? mirror.commit(batch([event("o1", "v2", { id: "00001", at: 11 })])) : Effect.void)],
  ];

  test("a client ends equal to the store with every occurrence once, whatever is written between the pages", async () => {
    await scratch(async (directory) => {
      const seed = path.join(directory, "seed.db");
      await runMirror(
        Effect.flatMap(loggedAt(seed, "fresh"), ({ mirror }) =>
          mirror.commit(batch([...Array.from({ length: many }, (_, index) => change('{"a":1}', { id: idOf(index + 1), at: 10, revision: revised(1) })), change("other kind", { id: "00001", kind: "person", at: 10 })])),
        ),
      );
      for (const [index, [name, write]] of cases.entries()) {
        const file = path.join(directory, `${index}.db`);
        copyFileSync(seed, file);
        const outcome = await runMirror(
          Effect.gen(function* () {
            const { mirror, read: reading } = yield* loggedAt(file, "retained");
            const client = reader();
            let turn = 0;
            const between = Effect.asVoid(Effect.suspend(() => write(mirror, ++turn)));
            yield* snapped(reading, client, 2_500, between);
            yield* between;
            yield* caughtUp(reading, client, 2, between);
            const store = yield* storedOf(reading);
            const logged = yield* reading<{ readonly name: string }>`SELECT source || '/' || occurrence AS name FROM change_occurrence ORDER BY seq`;
            return { equal: Bun.deepEquals(client.contents(), store), rows: store.length >= many, occurrences: client.occurrences, logged: logged.map(({ name: one }) => one), backwards: client.backwards() };
          }),
        );
        expect({ name, ...outcome }).toEqual({ name, equal: true, rows: true, occurrences: outcome.logged, logged: outcome.logged, backwards: 0 });
      }
    });
  });

  test("a snapshot ends after as many pages as its entities need while every pause brings a write", async () => {
    const outcome = await onLog(({ mirror, read: reading }) =>
      Effect.gen(function* () {
        yield* mirror.commit(batch(Array.from({ length: 41 }, (_, index) => event(`o${index}`, "first", { id: idOf(index), at: 1 }))));
        const client = reader();
        let turn = 0;
        const between = Effect.asVoid(Effect.suspend(() => mirror.commit(batch([event(`w${++turn}`, `body ${turn}`, { id: idOf((turn * 7) % 41), at: 1 + turn })]))));
        const pages = yield* snapped(reading, client, 4, between);
        yield* caughtUp(reading, client, 4);
        return { pages, equal: Bun.deepEquals(client.contents(), yield* storedOf(reading)), later: client.occurrences.length };
      }),
    );
    expect(outcome).toEqual({ pages: 11, equal: true, later: 10 });
  });

  test("300 random orders of writes, pages and stops leave the client equal to the store, never behind an item it held", async () => {
    const outcome = await onLog(({ mirror, sql, read: reading }) =>
      Effect.gen(function* () {
        yield* sql`PRAGMA synchronous = OFF`;
        const wrong: Array<unknown> = [];
        const kinds = new Set<string>();
        for (let seed = 1; seed <= 300; seed += 1) {
          let state = seed * 7_919;
          const random = () => ((state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0) >>> 0) / 4_294_967_296;
          const upTo = (limit: number) => Math.floor(random() * limit);
          for (const table of ["search_text_a", "entity", "change_occurrence", "change_gap", "change_checkpoint"]) yield* sql`DELETE FROM ${sql(table)}`;
          const names: Array<string> = [];
          let clock = 1_000;
          const written = Effect.gen(function* () {
            clock += upTo(5) - 1;
            yield* TestClock.setTime(clock);
            const id = `e${upTo(5)}`;
            const kind = ["message", "person"][upTo(2)] ?? "message";
            const body = [JSON.stringify({ a: 1 }), JSON.stringify({ a: 1, b: upTo(2) }), JSON.stringify({ a: 2 }), "plain"][upTo(4)] ?? "plain";
            const digest = random() < 0.2 ? { digest: "d2" } : {};
            const roll = random();
            if (roll < 0.25) return `put ${yield* mirror.put(observation(id, body, { kind, readAt: clock - upTo(4), revision: clock - upTo(4), ...digest }))}`;
            if (roll < 0.32) return `cache ${yield* mirror.put(observation(id, body, { kind, readAt: clock, revision: clock, retention: cache(3) }))}`;
            if (roll < 0.36) return `remove ${yield* mirror.remove(kind, id, "granted", clock)}`;
            if (roll < 0.39) return yield* Effect.as(mirror.invalidate(kind, id), "invalidate");
            const details = { id, kind, at: clock - upTo(3), revision: random() < 0.7 ? revised(upTo(6), random() < 0.8 ? "e1" : "e2") : undefined, ...digest };
            const content = random() < 0.3 ? null : body;
            const known = random() < 0.15 ? names[upTo(names.length)] : undefined;
            const name = known ?? `${seed}-${names.length}`;
            const one = random() < 0.2 ? change(content, details) : event(name, content, details);
            const gaps = random() < 0.1 ? [gap(String(upTo(3)), null, { noticedAt: upTo(3) })] : [];
            const commit = mirror.commit({ source: random() < 0.8 ? "stream" : "second", changes: [one, change(null, { id: "gone", kind, at: clock })], gaps });
            if (random() < 0.1) return yield* Effect.as(Effect.ignore(sql.withTransaction(Effect.andThen(commit, Effect.fail("rolled back")))), "rolled back");
            names.push(name);
            return `commit ${verdictsOf(yield* commit)[0]}`;
          });
          const some = (most: number) => Effect.forEach(Array.from({ length: upTo(most + 1) }), () => Effect.map(written, (kind) => void kinds.add(kind)), { discard: true });
          yield* some(12);
          const client = reader();
          yield* snapped(reading, client, 1 + upTo(3), some(3));
          const noted = client.at();
          yield* some(3);
          for (let stop = 0; stop < 3; stop += 1) {
            const page = yield* changes(reading, { after: client.at(), limit: 1 + upTo(4) });
            client.took(page.items, page.complete);
            yield* some(4);
          }
          yield* caughtUp(reading, client, 1 + upTo(4));
          const store = yield* storedOf(reading);
          const logged = (yield* reading<{ readonly name: string }>`SELECT source || '/' || occurrence AS name FROM change_occurrence WHERE seq > ${noted} ORDER BY seq`).map(({ name }) => name);
          if (!Bun.deepEquals(client.contents(), store) || !Bun.deepEquals(client.occurrences, logged) || client.backwards() > 0) wrong.push({ seed, client: client.contents(), store, occurrences: client.occurrences, logged });
        }
        return { wrong: wrong.slice(0, 1), kinds: [...kinds].toSorted() };
      }),
    );
    expect(outcome).toEqual({
      wrong: [],
      kinds: ["cache discarded", "cache stale", "cache stored", "commit applied", "commit kept", "commit known", "invalidate", "put conflict", "put stale", "put stored", "put unchanged", "remove stale", "remove stored", "rolled back"],
    });
  }, 300_000);
});

describe("a long log", () => {
  test("a read from the middle of 200,000 changes searches an index on each side and takes at most its limit from each", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const statements: Array<{ readonly text: string; readonly rows: number }> = [];
      const texts = new WeakMap<object, string>();
      const watched: Carrier["Service"] = {
        ...carrier,
        prepare: (connection, text) => {
          const statement = carrier.prepare(connection, text);
          texts.set(statement, text);
          return statement;
        },
        all: (statement, params) => {
          const rows = carrier.all(statement, params);
          statements.push({ text: texts.get(statement) ?? "", rows: rows.length });
          return rows;
        },
      };
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { sql } = yield* loggedAt(file, "fresh");
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql.unsafe("DROP TRIGGER scope_version_insert");
              yield* sql.unsafe("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000) INSERT INTO entity (kind, id, scope, class, read_at, attribution, body, body_bytes, revision, seq) SELECT 'message', printf('%06d', i), 'granted', 'log', 1, '{\"author\":null}', 'b', 1, 1, i FROM n");
              yield* sql.unsafe("INSERT INTO change_occurrence (seq, source, occurrence, arrived_at, kind, id, removed, body, projection) SELECT seq, 'stream', id, 1, kind, id, 0, body, 'applied' FROM entity WHERE seq % 2 = 0");
              yield* sql`UPDATE change_log SET sequence = 200000`;
            }),
          );
          const reading = yield* Effect.provideService(readerAt(file), Carrier, watched);
          statements.splice(0);
          const page = yield* changes(reading, { after: 100_000, limit: 100 });
          const snapshot = yield* entities(reading, { after: { id: "100000", kind: "message" }, limit: 100 });
          const asked = statements.filter(({ text }) => /^\s*SELECT\s.*\sLIMIT\s/su.test(text));
          const plans = yield* Effect.forEach(asked, ({ text }) => Effect.map(sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${text}`, text.match(/\?/gu)?.map(() => 1) ?? []), (rows) => rows.map(({ detail }) => detail).join("; ")));
          return { page: [page.items.length, page.complete], snapshot: [snapshot.items.length, snapshot.examined?.id], rows: asked.map(({ rows }) => rows), plans };
        }),
      );
      expect(outcome).toMatchObject({ page: [100, 100_100], snapshot: [100, "100100"], rows: [100, 0, 100, 100] });
      expect(outcome.plans.filter((plan) => !plan.startsWith("SEARCH ") || /TEMP B-TREE|SUBQUERY/u.test(plan))).toEqual([]);
    });
  });

  test("the write ahead log stays small while a reader goes through 3,000 changes page by page and another one follows", async () => {
    await scratch(async (root) => {
      const refs = [["a", "g1"]] as const;
      const outcome = await runLifetime(
        makeLog(),
        vaultOf(refs),
        Effect.gen(function* () {
          yield* seeded(root, refs);
          const fence = yield* openFence(root, "fresh");
          const wakes = yield* makeWakes;
          const handles = yield* handlesAt(root, fence, refs, makeLog());
          const following = yield* Effect.forkChild(Stream.runDrain(follow({ handles, wakes }, "a")));
          const file = path.join(root, "a", "g1", "mirror.db-wal");
          const client = reader();
          const body = "x".repeat(2_000);
          let most = 0;
          for (let index = 0; index < 3_000; index += 1) {
            yield* handles.borrow("a", ({ mirror }) => mirror.put(observation(`m${index % 300}`, `${body} ${index}`, { readAt: index, revision: index })));
            yield* PubSub.publish(wakes, "a");
            if (index % 10 !== 0) continue;
            const page = yield* handles.borrow("a", ({ read: reading }) => changes(reading, { after: client.at(), limit: 5 }));
            client.took(page.items, page.complete);
            most = Math.max(most, statSync(file).size);
          }
          yield* Fiber.interrupt(following);
          return { small: most < 20 * 2 ** 20, some: most > 0, read: client.at() > 1_000 };
        }),
      );
      expect(outcome).toEqual({ small: true, some: true, read: true });
    });
  }, 300_000);
});

describe("following an account", () => {
  const refs = [["a", "g1"]] as const;

  const followed = <A>(use: (context: { readonly heads: Array<number>; readonly wakes: PubSub.PubSub<string>; readonly write: Effect.Effect<unknown, unknown>; readonly settled: Effect.Effect<void>; readonly gone: Effect.Effect<void>; readonly end: Effect.Effect<string> }) => Effect.Effect<A, unknown>, firstRead: { readonly before?: Effect.Effect<void>; readonly after?: Effect.Effect<void> } = {}) =>
    scratch((root) =>
      runLifetime(
        makeLog(),
        vaultOf(refs),
        Effect.gen(function* () {
          yield* seeded(root, refs);
          const fence = yield* openFence(root, "fresh");
          const wakes = yield* makeWakes;
          const handles = yield* handlesAt(root, fence, refs, makeLog());
          const heads: Array<number> = [];
          let turn = 0;
          const write = Effect.suspend(() => handles.borrow("a", ({ mirror }) => mirror.put(observation(`w${++turn}`, "body"))));
          let first = true;
          const borrow: typeof handles.borrow = (account, work) =>
            Effect.suspend(() => {
              const { before = Effect.void, after = Effect.void } = first ? firstRead : {};
              first = false;
              return Effect.andThen(before, Effect.tap(handles.borrow(account, work), () => after));
            });
          const following = yield* Effect.forkChild(Effect.exit(Stream.runForEach(follow({ handles: { borrow }, wakes }, "a"), ({ sequence }) => Effect.sync(() => void heads.push(sequence)))), { startImmediately: true });
          const settled = Effect.promise(() => Bun.sleep(50));
          return yield* use({ heads, wakes, write, settled, gone: Effect.orDie(handles.retire("a", "Disconnected")), end: Effect.map(Fiber.join(following), (exit) => (Exit.isSuccess(exit) ? "ended" : endOf(exit))) });
        }).pipe(Effect.provide(TestClock.layer())),
      ),
    );

  test("a change without a hint is seen after 15 s and at no earlier moment, although other accounts give hints", async () => {
    const outcome = await followed(({ heads, wakes, write, settled }) =>
      Effect.gen(function* () {
        yield* settled;
        yield* write;
        yield* TestClock.adjust("10 seconds");
        yield* PubSub.publish(wakes, "b");
        yield* settled;
        yield* TestClock.adjust("4999 millis");
        yield* settled;
        const early = [...heads];
        yield* TestClock.adjust("1 millis");
        yield* settled;
        return { early, late: heads };
      }),
    );
    expect(outcome).toEqual({ early: [1], late: [1, 2] });
  });

  const sides: ReadonlyArray<readonly ["before" | "after", Array<number>]> = [["before", [2]], ["after", [1, 2]]];
  for (const [side, expected] of sides) {
    test(`a change right ${side} the first read is seen once and without a wait`, async () => {
      const entered = Deferred.makeUnsafe<void>();
      const go = Deferred.makeUnsafe<void>();
      const outcome = await followed(
        ({ heads, wakes, write, settled }) =>
          Effect.gen(function* () {
            yield* Deferred.await(entered);
            yield* write;
            yield* PubSub.publish(wakes, "a");
            yield* Deferred.succeed(go, undefined);
            yield* settled;
            return heads;
          }),
        { [side]: Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(go)) },
      );
      expect(outcome).toEqual(expected);
    });
  }

  test("a change after the first read arrives with its hint", async () => {
    const outcome = await followed(({ heads, wakes, write, settled }) =>
      Effect.gen(function* () {
        yield* settled;
        yield* write;
        yield* PubSub.publish(wakes, "a");
        yield* settled;
        return heads;
      }),
    );
    expect(outcome).toEqual([1, 2]);
  });

  test("the stream ends with the error of the borrow when the account goes away", async () => {
    const outcome = await followed(({ heads, settled, gone, end }) =>
      Effect.gen(function* () {
        yield* settled;
        yield* gone;
        yield* TestClock.adjust("15 seconds");
        return { heads, end: yield* end };
      }),
    );
    expect(outcome).toEqual({ heads: [1], end: "StoreRetired" });
  });
});
