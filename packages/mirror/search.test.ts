import { describe, expect, test } from "bun:test";
import path from "node:path";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { fenceOf, scopeFenceOf } from "../core/mirror-answers.ts";
import { budgetOf, withJournal, writeOf } from "../core/test/journal-store.ts";
import { Attribution, type Candidate, type FenceCheck, makeMirror, type Mirror, mirrorMigrations, type MirrorOptions, type Verdict } from "./mirror.ts";
import { type AccountSearch, type Hit, type Interval, limits, type Progress, type SearchPage, type SearchRequest, search, snippetOf, validQuery } from "./search.ts";
import corpus from "./test/search-corpus.json";
import { beforeFirstBody, cache, ledger, mirrorAt, nameOf, observation, runMirror, ticking, unicode, wall } from "./test/mirror-support.ts";
import { Unicode } from "./unicode.ts";
import { keyOf, scratch } from "./test/support.ts";

const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";

const account = (mirror: Mirror, scopes: ReadonlyArray<string> = ["granted"]): AccountSearch => ({ account: "a", scopes, mirror });

type Outcome = { readonly error: string } | { readonly hits: ReadonlyArray<{ readonly id: string; readonly match: ReadonlyArray<number> }> };

const outcomeOf = (request: SearchRequest): Effect.Effect<Outcome, never, Unicode> =>
  Effect.match(search(request), {
    onFailure: (error) => ({ error: error._tag }),
    onSuccess: (page) => ({ hits: page.hits.map(({ id, match }) => ({ id, match: [...match] })) }),
  });

const pages = (request: SearchRequest) =>
  Effect.gen(function* () {
    const all: SearchPage[] = [];
    let cursor: string | undefined;
    do {
      const page = yield* search({ ...request, ...(cursor === undefined ? {} : { cursor }) });
      all.push(page);
      cursor = page.cursor ?? undefined;
    } while (cursor !== undefined && all.length < 50);
    return all;
  });

const withBodies = (directory: string, bodies: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { mirror } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
    for (const [index, body] of bodies.entries()) yield* mirror.put(observation(`m${index}`, body));
    return mirror;
  });

const popular = "update";
const bodyOf = (entry: number) => (entry % 2 === 0 ? `entry ${entry} update and update again` : `entry ${entry} update`);
const inScope = (entry: number) => entry % 5 !== 0;

const popularStore = (file: string, entries: number) =>
  Effect.gen(function* () {
    const { mirror, sql } = yield* mirrorAt(file, "fresh");
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?), b(i, body) AS (SELECT i, CASE i % 2 WHEN 0 THEN 'entry ' || i || ' update and update again' ELSE 'entry ' || i || ' update' END FROM n)
          INSERT INTO entity (entry, kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision)
          SELECT i, 'message', 'm' || i, CASE WHEN i % 5 = 0 THEN 'other' ELSE 'granted' END, 'log', NULL, i, '{"author":null}', body, length(body), 1 FROM b`,
          [entries],
        );
        yield* sql.unsafe("INSERT INTO search_text_a (entry, text) SELECT entry, body FROM entity");
      }),
    );
    return { mirror, sql };
  });

const expectedHits = (entries: ReadonlyArray<number>): Hit[] =>
  entries.filter(inScope).flatMap((entry) => {
    const body = bodyOf(entry);
    const starts: number[] = [];
    for (let at = body.indexOf(popular); at !== -1; at = body.indexOf(popular, at + popular.length)) starts.push(at);
    return starts.map((start): Hit => ({ account: "a", kind: "message", id: `m${entry}`, match: [start, start + popular.length], snippet: { start: 0, end: body.length, text: body }, source: "mirror", readAt: entry, attribution: { author: null } }));
  });

const decodeAttribution = Schema.decodeUnknownSync(Schema.fromJsonString(Attribution));

const orderedByContent = (mirror: Mirror, sql: SqlClient.SqlClient): Mirror => ({
  ...mirror,
  candidates: (_, { needle, scopes, after, limit }) =>
    Effect.gen(function* () {
      const rows = yield* sql.unsafe<Omit<Candidate, "attribution"> & { readonly attribution: string }>(
        `SELECT e.entry, e.stamp, e.kind, e.id, e.read_at AS readAt, e.read_at + e.max_age_ms AS expiresAt, e.attribution, e.body_bytes AS bytes, e.revision FROM search_a JOIN entity e ON e.entry = search_a.rowid
        WHERE search_a MATCH ? AND e.entry > ? AND e.removed_at IS NULL AND (e.class = 'log' OR e.read_at + e.max_age_ms > ?) AND e.scope IN (SELECT value FROM json_each(?)) ORDER BY e.entry LIMIT ?`,
        [`"${needle}"`, after, yield* Clock.currentTimeMillis, JSON.stringify(scopes), limit],
      );
      return { rows: rows.map((row): Candidate => ({ ...row, fenceEpoch: null, retentionClass: "log", attribution: decodeAttribution(row.attribution) })), withheld: 0, after: rows.at(-1)?.entry ?? after, done: rows.length < limit };
    }),
});

const traversal = (request: SearchRequest) =>
  Effect.gen(function* () {
    const all: SearchPage[] = [];
    let cursor: string | null = null;
    do {
      const page: SearchPage = yield* search({ ...request, ...(cursor === null ? {} : { cursor }) });
      all.push(page);
      cursor = page.cursor;
    } while (cursor !== null);
    return all;
  });

describe("stored search", () => {
  test("a popular term over 500,000 entries fills the 20-row budget of its first page within 250 ms in one of five tries, where the content-table order spends the budget on one entity", async () => {
    await scratch(async (directory) => {
      const page = await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* popularStore(path.join(directory, "a.db"), 500_000);
          const firstPage = search({ query: popular, rows: 20, timeMs: 250, accounts: [account(mirror)] }).pipe(Effect.provideService(Clock.Clock, wall));
          let page = yield* firstPage;
          for (let tries = 1; tries < 5 && page.hits.length < 30; tries++) page = yield* firstPage;
          return page;
        }),
      );
      expect({ hits: page.hits, progress: page.progress, more: page.cursor !== null }).toEqual({
        hits: expectedHits(Array.from({ length: 25 }, (_, index) => index + 1)),
        progress: [{ account: "a", state: "partial" }],
        more: true,
      });
      expect(page.hits).toHaveLength(30);
    });
  });

  test("a traversal without a time limit returns the same pages, hits, offsets, scope decisions and cursors in the rowid order as in the content-table order", async () => {
    await scratch(async (directory) => {
      const [byRowid, byContent] = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* popularStore(path.join(directory, "a.db"), 2_000);
          const request = { query: popular, rows: 20 };
          return [yield* traversal({ ...request, accounts: [account(mirror)] }), yield* traversal({ ...request, accounts: [account(orderedByContent(mirror, sql))] })];
        }),
      );
      expect(byRowid).toEqual(byContent);
      expect(byRowid.flatMap(({ hits }) => hits)).toEqual(expectedHits(Array.from({ length: 2_000 }, (_, index) => index + 1)));
      expect(byRowid.length).toBe(81);
    });
  });

  test("the 15-body, 27-query corpus matches its expected list on the keyed store and again after a restart", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const run = (mirror: Mirror) => Effect.forEach(corpus.queries, ({ query }) => outcomeOf({ query, accounts: [account(mirror)] }));
      const [before, after] = await runMirror(
        Effect.gen(function* () {
          const first = yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror } = yield* mirrorAt(file, "fresh");
              for (const body of corpus.bodies) {
                yield* mirror.put(observation(body.id, body.body, { scope: body.scope ?? "granted", retention: body.maxAgeMs === undefined ? { class: "log" } : cache(body.maxAgeMs) }));
                if (body.changedTo !== undefined) yield* mirror.put(observation(body.id, body.changedTo, { revision: 2 }));
                if (body.invalidated === true) yield* mirror.invalidate("message", body.id);
              }
              yield* TestClock.setTime(5_000);
              return yield* run(mirror);
            }),
          );
          const { mirror } = yield* mirrorAt(file, "retained");
          yield* TestClock.setTime(5_000);
          return [first, yield* run(mirror)];
        }),
      );
      const expected = corpus.queries.map((query): Outcome => ("error" in query ? { error: query.error } : { hits: query.hits }));
      expect(before).toEqual(expected);
      expect(after).toEqual(expected);
    });
  });

  test("a query holds 1 to 256 scalars without U+0000 or an unpaired surrogate", () => {
    const astral = "\u{1D49C}";
    expect([astral.repeat(256), astral.repeat(257), "a\0b", "\uD800", ""].map((query) => validQuery(query)?._tag ?? "valid")).toEqual(["valid", "InputInvalid", "InputInvalid", "InputInvalid", "InputInvalid"]);
  });

  test("with a row budget of 2 and the first match on a later page, an empty partial page advances to the hit once and claims no exhaustion", async () => {
    await scratch(async (directory) => {
      const all = await runMirror(Effect.flatMap(withBodies(directory, [family, family, "pair \u{1F468}\u200D\u{1F469} here"]), (mirror) => pages({ query: "\u{1F468}\u200D\u{1F469}", rows: 2, accounts: [account(mirror)] })));
      expect(all.map(({ hits, exhausted, negative, progress }) => ({ hits: hits.map(({ id }) => id), exhausted, negative, state: progress[0]?.state }))).toEqual([
        { hits: [], exhausted: false, negative: false, state: "partial" },
        { hits: ["m2"], exhausted: true, negative: false, state: "complete" },
      ]);
    });
  });

  test("byte and time limits return partial pages that together hold every hit once, and an oversized row is reported as ResultTooLarge", async () => {
    await scratch(async (directory) => {
      const bodies = Array.from({ length: 6 }, (_, index) => `harbour note ${index}`);
      const outcome = await runMirror(
        Effect.gen(function* () {
          const mirror = yield* withBodies(directory, [...bodies, `harbour ${"x".repeat(200)}`]);
          const byBytes = yield* pages({ query: "harbour", bytes: 40, accounts: [account(mirror)] });
          const byTime = yield* pages({ query: "harbour", timeMs: 250, accounts: [account(mirror)] }).pipe(Effect.provideService(Clock.Clock, ticking(100)));
          return [byBytes, byTime].map((all) => ({
            pages: all.length,
            ids: all.flatMap(({ hits }) => hits.map(({ id }) => id)),
            skipped: all.flatMap(({ skipped }) => skipped.map(({ id, reason }) => `${id} ${reason}`)),
          }));
        }),
      );
      const ids = bodies.map((_, index) => `m${index}`);
      expect(outcome[0]).toMatchObject({ ids, skipped: ["m6 ResultTooLarge"] });
      expect(outcome[1]).toMatchObject({ ids: [...ids, "m6"], skipped: [] });
      expect(outcome.map(({ pages }) => pages > 1)).toEqual([true, true]);
    });
  });

  test("the family fixture has the match [10,21) and the snippet [2,29), and the snippet equals its slice of the body", async () => {
    await scratch(async (directory) => {
      const body = `I met the ${family} at the park.`;
      const page = await runMirror(Effect.flatMap(withBodies(directory, [body]), (mirror) => search({ query: family, snippetBytes: 41, accounts: [account(mirror)] })));
      const [hit] = page.hits;
      expect(hit).toMatchObject({ match: [10, 21], snippet: { start: 2, end: 29, text: `met the ${family} at the ` } });
      expect(body.slice(hit?.snippet.start, hit?.snippet.end)).toBe(hit?.snippet.text ?? "");
    });
  });

  test("a six-byte allowance yields the original decomposed Café at [7,12), and five bytes yield ResultTooLarge", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const mirror = yield* withBodies(directory, ["\u{1F9D1}\u{1F3FE}\u200D\u{1F52C}Café\u{1F375}"]);
          return [yield* outcomeOf({ query: "Café", snippetBytes: 6, accounts: [account(mirror)] }), yield* outcomeOf({ query: "Café", snippetBytes: 5, accounts: [account(mirror)] })];
        }),
      );
      expect(outcome).toEqual([{ hits: [{ id: "m0", match: [7, 12] }] }, { error: "ResultTooLarge" }]);
    });
  });

  test("a snippet grows by whole graphemes and leaves out a grapheme that does not fit", () => {
    expect(snippetOf(unicode, "noël", [0, 2], 4)).toEqual({ start: 0, end: 2, text: "no" });
  });

  test("under the default allowance a match of 4,096 bytes returns its text, and one of 4,097 bytes has no snippet", () => {
    const body = "x".repeat(5_000);
    expect([snippetOf(unicode, body, [0, 4_096], 4_096)?.text.length, snippetOf(unicode, body, [0, 4_097], 4_096)]).toEqual([4_096, undefined]);
  });

  test("six representable rows with JSON escapes under a 1,000-byte ceiling arrive over several pages that each fit the ceiling", async () => {
    await scratch(async (directory) => {
      const all = await runMirror(Effect.flatMap(withBodies(directory, Array.from({ length: 6 }, () => 'needle "q" \\')), (mirror) => pages({ query: "needle", responseBytes: 1_000, accounts: [account(mirror)] })));
      expect({ ids: all.flatMap(({ hits }) => hits.map(({ id }) => id)), fit: all.every((page) => Buffer.byteLength(JSON.stringify(page), "utf8") <= 1_000), several: all.length > 1 }).toEqual({
        ids: ["m0", "m1", "m2", "m3", "m4", "m5"],
        fit: true,
        several: true,
      });
    });
  });

  test("one 606-byte match under a 1,000-byte ceiling returns as a terminal page without a cursor", async () => {
    await scratch(async (directory) => {
      const page = await runMirror(Effect.flatMap(withBodies(directory, [`needle${"x".repeat(600)}`]), (mirror) => search({ query: "needle", responseBytes: 1_000, accounts: [account(mirror)] })));
      expect({ ids: page.hits.map(({ id }) => id), cursor: page.cursor, fit: Buffer.byteLength(JSON.stringify(page), "utf8") <= 1_000 }).toEqual({ ids: ["m0"], cursor: null, fit: true });
    });
  });

  test("a terminal page under a 606-byte allowance verifies its one 606-byte body once", async () => {
    await scratch(async (directory) => {
      const verified: number[] = [];
      const counting = { ...unicode, literalRanges: (body: string, query: string, limit?: number) => {
        verified.push(Buffer.byteLength(body, "utf8"));
        return unicode.literalRanges(body, query, limit);
      } };
      const page = await runMirror(Effect.flatMap(withBodies(directory, [`needle${"x".repeat(600)}`]), (mirror) => search({ query: "needle", responseBytes: 1_000, bytes: 606, rows: 2, accounts: [account(mirror)] })).pipe(Effect.provideService(Unicode, counting)));
      expect({ ids: page.hits.map(({ id }) => id), cursor: page.cursor, verified }).toEqual({ ids: ["m0"], cursor: null, verified: [606] });
    });
  });

  test("a 1 MiB body of a with the query a stops producing ranges once the page is full and yields ResultTooLarge", async () => {
    await scratch(async (directory) => {
      const produced: number[] = [];
      const counting = { ...unicode, literalRanges: (body: string, query: string, limit?: number) => {
        const ranges = unicode.literalRanges(body, query, limit);
        produced.push(ranges.length);
        return ranges;
      } };
      const outcome = await runMirror(Effect.flatMap(withBodies(directory, ["a".repeat(1_048_576)]), (mirror) => outcomeOf({ query: "a", accounts: [account(mirror)] })).pipe(Effect.provideService(Unicode, counting)));
      expect({ outcome, produced: Math.max(...produced) <= Math.ceil(limits.responseBytes / 100) }).toEqual({ outcome: { error: "ResultTooLarge" }, produced: true });
    });
  }, 20_000);

  test("short-query misses count against the row and byte budgets and the cursor keeps the last inspected row", async () => {
    await scratch(async (directory) => {
      const all = await runMirror(Effect.flatMap(withBodies(directory, Array.from({ length: 20 }, () => "b".repeat(1_024))), (mirror) => pages({ query: "a", rows: 2, bytes: 1_024, accounts: [account(mirror)] })));
      expect({ pages: all.length, first: all[0]?.progress[0]?.state, hits: all.flatMap(({ hits }) => hits).length }).toEqual({ pages: 20, first: "partial", hits: 0 });
    });
  });

  test("a candidate that expires between its selection and its verification yields no hit", async () => {
    await scratch(async (directory) => {
      const page = await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(observation("m0", "a", { retention: cache(350) }));
          return yield* search({ query: "a", accounts: [account(mirror)] }).pipe(Effect.provideService(Clock.Clock, ticking(100)));
        }),
      );
      expect(page.hits).toEqual([]);
    });
  });

  test("a skipped oversized candidate keeps every later page of the traversal from a whole-request negative", async () => {
    await scratch(async (directory) => {
      const all = await runMirror(
        Effect.gen(function* () {
          const mirror = yield* withBodies(directory, ["needle extra"]);
          yield* mirror.verified({ scope: "granted", entity: "granted", start: 0, end: 100, fenceEpoch: 0, kind: "searchable", members: [] });
          return yield* pages({ query: "needle", rows: 1, bytes: 6, interval: { start: 0, end: 100 }, accounts: [account(mirror)] });
        }),
      );
      expect(all.map(({ negative, exhausted, skipped }) => ({ negative, exhausted, skipped: skipped.length }))).toEqual([
        { negative: false, exhausted: false, skipped: 1 },
        { negative: false, exhausted: true, skipped: 0 },
      ]);
    });
  });

  test("a put that moves the selected row to another scope before its body read leaves that scope's text out and gives no whole-request negative", async () => {
    await scratch(async (directory) => {
      const page = await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(observation("m1", "needle", { scope: "g1" }));
          yield* mirror.verified({ scope: "g1", entity: "g1", start: 0, end: 100, fenceEpoch: 0, kind: "searchable", members: [] });
          const moved = beforeFirstBody(mirror, Effect.orDie(mirror.put(observation("m1", "needle private", { scope: "g2", revision: 2 }))));
          return yield* search({ query: "needle", interval: { start: 0, end: 100 }, accounts: [account(moved, ["g1"])] });
        }),
      );
      expect({ snippets: page.hits.map(({ snippet }) => snippet.text), negative: page.negative }).toEqual({ snippets: [], negative: false });
    });
  });

  test("a cursor continued with another scope list gets InputInvalid", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.put(observation("m1", "\u{1F468}", { scope: "g2" }));
          yield* mirror.put(observation("m2", family, { scope: "g1" }));
          const first = yield* search({ query: "\u{1F468}", rows: 1, accounts: [account(mirror, ["g1"])] });
          return { first: first.progress[0]?.state, next: yield* outcomeOf({ query: "\u{1F468}", rows: 1, cursor: first.cursor ?? "", accounts: [account(mirror, ["g1", "g2"])] }) };
        }),
      );
      expect(outcome).toEqual({ first: "partial", next: { error: "InputInvalid" } });
    });
  });

  test("a page stops before a row whose hits overflow the response ceiling, and that row alone yields ResultTooLarge", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const mirror = yield* withBodies(directory, ["a b", "a".repeat(3_000)]);
          const first = yield* search({ query: "a", accounts: [account(mirror)] });
          return { first: { hits: first.hits.length, state: first.progress[0]?.state }, second: yield* outcomeOf({ query: "a", accounts: [account(mirror)], cursor: first.cursor ?? "" }) };
        }),
      );
      expect(outcome).toEqual({ first: { hits: 1, state: "partial" }, second: { error: "ResultTooLarge" } });
    });
  });

  test("a whole-request negative needs a verified interval for every account, and an unchecked account gives none", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const first = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          const second = yield* mirrorAt(path.join(directory, "b.db"), "fresh");
          for (const { mirror } of [first, second]) yield* mirror.put(observation("m", `quiet ${family}`));
          const accounts = [
            { account: "a", scopes: ["granted"], mirror: first.mirror },
            { account: "b", scopes: ["granted"], mirror: second.mirror },
          ];
          const request = { query: "absent", accounts, interval: { start: 0, end: 100 } };
          yield* first.mirror.verified({ scope: "granted", entity: "granted", start: 0, end: 60, fenceEpoch: 0, kind: "searchable", members: [] });
          yield* first.mirror.verified({ scope: "granted", entity: "granted", start: 50, end: 100, fenceEpoch: 0, kind: "searchable", members: [] });
          const partly = yield* search(request);
          yield* second.mirror.verified({ scope: "granted", entity: "granted", start: 0, end: 100, fenceEpoch: 0, kind: "searchable", members: [] });
          const unchecked = yield* search({ ...request, query: "\u{1F468}\u200D\u{1F469}", rows: 1 });
          return { partly: partly.negative, unchecked: { negative: unchecked.negative, hits: unchecked.hits.length, progress: unchecked.progress.map(({ state }) => state) }, covered: (yield* search(request)).negative };
        }),
      );
      expect(outcome).toEqual({ partly: false, unchecked: { negative: false, hits: 0, progress: ["partial", "unchecked"] }, covered: true });
    });
  });
});

describe("coverage epochs", () => {
  test("C3 a whole-request negative over a covered scope holds until a write to that scope's entity", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        withJournal(
          path.join(directory, "journal.db"),
          (journal) =>
            Effect.gen(function* () {
              const { mirror } = yield* mirrorAt(path.join(directory, "a.db"), "fresh", mirrorMigrations, { fence: { account: "account-a", check: ledger(journal) } });
              yield* mirror.put(observation("m1", "quiet note", { scope: "message" }));
              yield* mirror.verified({ scope: "message", entity: "message", start: 0, end: 10, fenceEpoch: yield* Effect.orDie(journal.fenceOf("account-a", scopeFenceOf("message"))), kind: "searchable", members: [] });
              const negative = Effect.map(search({ query: "absent", interval: { start: 0, end: 10 }, accounts: [account(mirror, ["message"])] }), (page) => page.negative);
              const before = yield* negative;
              const { claim } = yield* Effect.orDie(journal.admit(budgetOf(), writeOf({ invalidates: [fenceOf("message", "k")] })));
              yield* Effect.orDie(journal.handoff(claim.id, Effect.void));
              yield* Effect.orDie(journal.settle(claim.id, { outcome: "committed" }, "succeeded"));
              return { before, after: yield* negative };
            }),
          { generation: "fresh" },
        ),
      );
      expect(outcome).toEqual({ before: true, after: false });
    });
  });

  test("C4 a filtered range of an entity holds until a write raises that entity's fence", async () => {
    await scratch(async (directory) => {
      const thread = 'message{"conversation":"c-1"}';
      const outcome = await runMirror(
        withJournal(
          path.join(directory, "journal.db"),
          (journal) =>
            Effect.gen(function* () {
              const { mirror } = yield* mirrorAt(path.join(directory, "a.db"), "fresh", mirrorMigrations, { fence: { account: "account-a", check: ledger(journal) } });
              yield* mirror.put(observation("m1", "quiet note", { scope: thread }));
              yield* mirror.verified({ scope: thread, entity: "message", start: 0, end: 10, fenceEpoch: yield* Effect.orDie(journal.fenceOf("account-a", scopeFenceOf("message"))), kind: "searchable", members: [] });
              const covered = Effect.all({ covers: mirror.covers(thread, 0, 10), negative: Effect.map(search({ query: "absent", interval: { start: 0, end: 10 }, accounts: [account(mirror, [thread])] }), (page) => page.negative) });
              const before = yield* covered;
              const { claim } = yield* Effect.orDie(journal.admit(budgetOf(), writeOf({ invalidates: [fenceOf("message", "m9")] })));
              yield* Effect.orDie(journal.handoff(claim.id, Effect.void));
              yield* Effect.orDie(journal.settle(claim.id, { outcome: "committed" }, "succeeded"));
              return { before, after: yield* covered };
            }),
          { generation: "fresh" },
        ),
      );
      expect(outcome).toEqual({ before: { covers: true, negative: true }, after: { covers: false, negative: false } });
    });
  });
});

describe("searchable coverage across resumed pages", () => {
  const thread = (conversation: string) => `message${JSON.stringify({ conversation })}`;
  const interval = { start: 0, end: 1_000 };
  let revision = 0;

  const stored = (mirror: Mirror, scope: string, id: string, text: string) => Effect.orDie(mirror.put(observation(id, text, { scope, text, revision: ++revision })));

  const pass = (mirror: Mirror, scope: string, rows: ReadonlyArray<readonly [string, string]>) =>
    Effect.gen(function* () {
      for (const [id, text] of rows) yield* stored(mirror, scope, id, text);
      return yield* Effect.orDie(mirror.verified({ scope, entity: "message", start: interval.start, end: interval.end, fenceEpoch: 0, kind: "searchable", members: rows.map(([id]) => id) }));
    });

  const opened = (directory: string, name: string) => Effect.map(mirrorAt(path.join(directory, `${name}.db`), "fresh"), ({ mirror }) => mirror);

  const resumed = (request: SearchRequest, cursor: string | null) =>
    cursor === null ? Effect.die(new Error("The first page ended the search.")) : Effect.map(search({ ...request, cursor, rows: 200 }), ({ hits, exhausted, negative }) => ({ hits: hits.map(({ id }) => id), exhausted, negative }));

  for (const [label, step] of [
    ["after the first page", 5],
    ["with the clock stepped back 100 ms", -100],
    ["in the same millisecond as the scan", 0],
  ] as const) {
    test(`an account that finished its first page empty and then gets rows and a searchable range ${label} gives no negative on resumption, while a fresh search finds the row`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            const scope = thread("c-1");
            const [a, b] = [yield* opened(directory, "a"), yield* opened(directory, "b")];
            yield* pass(b, scope, [
              ["b1", "aa"],
              ["b2", "bb"],
            ]);
            yield* TestClock.setTime(500);
            const request: SearchRequest = { query: "Zq", interval, accounts: [account(a, [scope]), { account: "b", scopes: [scope], mirror: b }], rows: 1 };
            const first = yield* search(request);
            yield* TestClock.setTime(500 + step);
            yield* pass(a, scope, [
              ["a1", "one"],
              ["a2", "two"],
              ["a3", "Zq zebra"],
              ["a4", "four"],
            ]);
            return { first: first.progress.map(({ state }) => state), resumed: yield* resumed(request, first.cursor), fresh: (yield* search({ ...request, rows: 200 })).hits.map(({ id }) => id) };
          }),
        );
        expect(outcome).toEqual({ first: ["complete", "partial"], resumed: { hits: [], exhausted: true, negative: false }, fresh: ["a3"] });
      });
    });
  }

  test("an absent word gets a negative right after a completed pass, on one page and across a resumed page", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const scope = thread("c-1");
          const mirror = yield* opened(directory, "a");
          yield* pass(mirror, scope, [
            ["m1", "aa"],
            ["m2", "bb"],
            ["m3", "cc"],
          ]);
          const request: SearchRequest = { query: "Zq", interval, accounts: [account(mirror, [scope])] };
          const first = yield* search({ ...request, rows: 1 });
          return { whole: (yield* search(request)).negative, resumed: (yield* resumed(request, first.cursor)).negative };
        }),
      );
      expect(outcome).toEqual({ whole: true, resumed: true });
    });
  });

  test("two text edits that move the only match behind the cursor at an unchanged fence epoch give no negative on resumption", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const scope = thread("c-1");
          const mirror = yield* opened(directory, "a");
          yield* pass(mirror, scope, [
            ["m1", "aa"],
            ["m2", "bb"],
            ["m3", "ne"],
            ["m4", "dd"],
          ]);
          const request: SearchRequest = { query: "ne", interval, accounts: [account(mirror, [scope])] };
          const first = yield* search({ ...request, rows: 2 });
          yield* stored(mirror, scope, "m1", "ne");
          yield* stored(mirror, scope, "m3", "cc");
          return { first: first.hits.length, resumed: yield* resumed(request, first.cursor) };
        }),
      );
      expect(outcome).toEqual({ first: 0, resumed: { hits: [], exhausted: true, negative: false } });
    });
  });

  for (const order of [["C", "C", "O", "O"], ["C", "O", "O", "C"]] as const) {
    test(`passes over c-4 and its legacy id old-4 in the page order ${order.join("")} leave c-4 with no negative for a message that moved to old-4`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            const mirror = yield* opened(directory, "a");
            const rows = [
              ["c-4-m1", "Message 1"],
              ["c-4-m2", "Message 2"],
              ["c-4-m3", "Message 3"],
            ] as const;
            const pages = { C: [rows.slice(0, 2), rows.slice(2)], O: [rows.slice(0, 2), rows.slice(2)] };
            const seen = { C: 0, O: 0 };
            for (const key of order) {
              const scope = thread(key === "C" ? "c-4" : "old-4");
              const page = pages[key][seen[key]] ?? [];
              seen[key] += 1;
              for (const [id, text] of page) yield* stored(mirror, scope, id, text);
              if (seen[key] === 2) yield* Effect.orDie(mirror.verified({ scope, entity: "message", start: interval.start, end: interval.end, fenceEpoch: 0, kind: "searchable", members: rows.map(([id]) => id) }));
            }
            return Object.fromEntries(
              yield* Effect.forEach(["Message 1", "Message 3"], (query) => Effect.map(search({ query, interval, accounts: [account(mirror, [thread("c-4")])] }), ({ hits, negative }) => [query, { hits: hits.length > 0, negative }] as const)),
            );
          }),
        );
        expect(Object.values(outcome).every(({ hits, negative }) => hits || !negative)).toBe(true);
      });
    });
  }

  test("a completed pass over c-2 between two pages of a search over c-1 keeps the negative for c-1 alone and withholds it when both threads are requested", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const [one, two] = [thread("c-1"), thread("c-2")];
          const mirror = yield* opened(directory, "a");
          yield* pass(mirror, one, [
            ["c-1-m1", "aa"],
            ["c-1-m2", "bb"],
          ]);
          const alone: SearchRequest = { query: "Zq", interval, accounts: [account(mirror, [one])] };
          const both: SearchRequest = { ...alone, accounts: [account(mirror, [one, two])] };
          const cursors = { alone: (yield* search({ ...alone, rows: 1 })).cursor, both: (yield* search({ ...both, rows: 1 })).cursor };
          yield* pass(mirror, two, [
            ["c-2-m1", "cc"],
            ["c-2-m2", "dd"],
          ]);
          return { alone: (yield* resumed(alone, cursors.alone)).negative, both: (yield* resumed(both, cursors.both)).negative };
        }),
      );
      expect(outcome).toEqual({ alone: true, both: false });
    });
  });

  test("a resumed search reads coverage and versions from one mirror state, so a write that restores a stale account's range after its versions gives no negative", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        withJournal(
          path.join(directory, "journal.db"),
          (journal) =>
            Effect.gen(function* () {
              const scope = thread("c-1");
              const { mirror: a } = yield* mirrorAt(path.join(directory, "a.db"), "fresh", mirrorMigrations, { fence: { account: "account-a", check: ledger(journal) } });
              const b = yield* opened(directory, "b");
              const epoch = Effect.orDie(journal.fenceOf("account-a", scopeFenceOf("message")));
              const verify = (members: ReadonlyArray<string>, fenceEpoch: number) => Effect.orDie(a.verified({ scope, entity: "message", ...interval, fenceEpoch, kind: "searchable", members }));
              yield* stored(a, scope, "a1", "quiet");
              yield* verify(["a1"], yield* epoch);
              yield* pass(b, scope, [
                ["b1", "quiet"],
                ["b2", "quiet"],
                ["b3", "quiet"],
              ]);
              const request: SearchRequest = { query: "ne", interval, accounts: [account(a, [scope]), { account: "b", scopes: [scope], mirror: b }] };
              const first = yield* search({ ...request, rows: 2 });
              const { claim } = yield* Effect.orDie(journal.admit(budgetOf(), writeOf({ invalidates: [fenceOf("message", "a1")] })));
              yield* Effect.orDie(journal.handoff(claim.id, Effect.void));
              yield* Effect.orDie(journal.settle(claim.id, { outcome: "committed" }, "succeeded"));
              const later: Mirror = {
                ...a,
                versions: (scopes) =>
                  Effect.tap(a.versions(scopes), () =>
                    Effect.gen(function* () {
                      yield* stored(a, scope, "a1", "ne");
                      yield* verify(["a1"], yield* epoch);
                    }),
                  ),
              };
              const resumed = yield* search({ ...request, cursor: first.cursor ?? "", rows: 200, accounts: [account(later, [scope]), { account: "b", scopes: [scope], mirror: b }] });
              return { first: first.progress.map(({ state }) => state), resumed: { hits: resumed.hits.length, negative: resumed.negative }, fresh: (yield* search(request)).hits.map(({ id }) => id) };
            }),
          { generation: "fresh" },
        ),
      );
      expect(outcome).toEqual({ first: ["complete", "partial"], resumed: { hits: 0, negative: false }, fresh: ["a1"] });
    });
  });

  test("a cursor continued with another interval gets InputInvalid", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const mirror = yield* opened(directory, "a");
          yield* pass(mirror, "granted", [
            ["m1", "aa"],
            ["m2", "bb"],
          ]);
          const first = yield* search({ query: "Zq", interval, accounts: [account(mirror)], rows: 1 });
          return yield* outcomeOf({ query: "Zq", interval: { start: 0, end: 2_000 }, accounts: [account(mirror)], cursor: first.cursor ?? "" });
        }),
      );
      expect(outcome).toEqual({ error: "InputInvalid" });
    });
  });
});

const clock = (hour: number, minute: number) => (hour * 60 + minute) * 60_000;

const proven = (mirror: Mirror, start: number, end: number, entity = "granted") => mirror.verified({ scope: "granted", entity, start, end, fenceEpoch: 0, kind: "searchable", members: [] });

const named = (directory: string, name: string, bodies: Readonly<Record<string, string>>, options: Partial<MirrorOptions> = {}) =>
  Effect.gen(function* () {
    const { mirror, sql } = yield* mirrorAt(path.join(directory, `${name}.db`), "fresh", mirrorMigrations, options);
    for (const [id, body] of Object.entries(bodies)) yield* mirror.put(observation(id, body));
    return { mirror, sql, asked: { account: name, scopes: ["granted"], mirror } satisfies AccountSearch };
  });

const Token = Schema.Struct({ uncertain: Schema.Boolean, positions: Schema.Array(Schema.Struct({ account: Schema.String })) });
const decodeToken = Schema.decodeUnknownSync(Schema.fromJsonString(Token));
const tokenOf = (page: SearchPage) => Buffer.from(page.cursor ?? "", "base64url").toString("utf8");
const cursorAccounts = (page: SearchPage) => (page.cursor === null ? null : decodeToken(tokenOf(page)).positions.map((position) => position.account));

const seen = (page: SearchPage) => ({ hits: page.hits.map(({ id }) => id), progress: page.progress.map((entry) => `${entry.account} ${entry.state}`), negative: page.negative });

const refused = (request: SearchRequest) =>
  Effect.match(search(request), { onFailure: (error) => (error._tag === "InputInvalid" ? error.paths : error._tag), onSuccess: () => "answered" });

const after = (page: SearchPage) => ({ cursor: page.cursor ?? "" });

describe("the age of a proof", () => {
  const hour = { start: clock(9, 0), end: clock(10, 0) };
  const since = { ...hour, verifiedSince: clock(10, 3) };

  test("an hour proven at 10:01 in two accounts gives no negative at 10:04 against the bound 10:03, and proven again at 10:03 it does", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const all = [yield* named(directory, "a", { a1: "quiet" }), yield* named(directory, "b", { b1: "quiet" })];
          const accounts = all.map(({ asked }) => asked);
          const negatives = Effect.forEach([hour, since], (interval) => Effect.map(search({ query: "absent", interval, accounts }), ({ negative }) => negative));
          const verified = (at: number) => Effect.andThen(TestClock.setTime(at), Effect.forEach(all, ({ mirror }) => proven(mirror, hour.start, hour.end)));
          yield* verified(clock(10, 1));
          yield* TestClock.setTime(clock(10, 4));
          const early = yield* negatives;
          yield* verified(clock(10, 3));
          yield* TestClock.setTime(clock(10, 4));
          return { early, renewed: yield* negatives };
        }),
      );
      expect(outcome).toEqual({ early: [true, false], renewed: [true, true] });
    });
  });

  for (const [label, first, second, negative] of [
    ["the first proven too early", clock(10, 1), clock(10, 3), false],
    ["the second proven too early", clock(10, 3), clock(10, 1), false],
    ["both proven in time", clock(10, 3), clock(10, 3), true],
  ] as const) {
    test(`two ranges that only together cover the hour, ${label}, give ${negative ? "a" : "no"} negative`, async () => {
      await scratch(async (directory) => {
        const page = await runMirror(
          Effect.gen(function* () {
            const { mirror, asked } = yield* named(directory, "a", { a1: "quiet" });
            yield* TestClock.setTime(first);
            yield* proven(mirror, clock(9, 0), clock(9, 30));
            yield* TestClock.setTime(second);
            yield* proven(mirror, clock(9, 30), clock(10, 0));
            return yield* search({ query: "absent", interval: since, accounts: [asked] });
          }),
        );
        expect(page.negative).toBe(negative);
      });
    });
  }

  for (const [label, lost, negative] of [
    ["is withdrawn and leaves an older one", true, false],
    ["stays", false, true],
  ] as const) {
    test(`a fresh proof that ${label} between the first and the last page gives ${negative ? "a" : "no"} negative`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            let withdrawn = false;
            const check: FenceCheck = (rows) => Effect.sync(() => rows.map((one): Verdict => (withdrawn && "scope" in one && one.entity === "fresh" ? "stale" : "eligible")));
            const { mirror, asked } = yield* named(directory, "a", { a1: "aa", a2: "bb" }, { fence: { account: "a", check } });
            yield* TestClock.setTime(clock(10, 1));
            yield* proven(mirror, hour.start, hour.end, "old");
            yield* TestClock.setTime(clock(10, 3));
            yield* proven(mirror, hour.start, hour.end, "fresh");
            const request: SearchRequest = { query: "Zq", interval: since, accounts: [asked] };
            const first = yield* search({ ...request, rows: 1 });
            withdrawn = lost;
            const last = yield* search({ ...request, ...after(first) });
            return { first: first.progress.map(({ state }) => state), exhausted: last.exhausted, negative: last.negative };
          }),
        );
        expect(outcome).toEqual({ first: ["partial"], exhausted: true, negative });
      });
    });
  }

  test("a proof that becomes fresh only after the first page gives no negative on the last page, and a new search does", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, asked } = yield* named(directory, "a", { a1: "aa", a2: "bb" });
          yield* TestClock.setTime(clock(10, 1));
          yield* proven(mirror, hour.start, hour.end);
          const request: SearchRequest = { query: "Zq", interval: since, accounts: [asked] };
          const first = yield* search({ ...request, rows: 1 });
          yield* TestClock.setTime(clock(10, 3));
          yield* proven(mirror, hour.start, hour.end);
          return { last: (yield* search({ ...request, ...after(first) })).negative, fresh: (yield* search(request)).negative };
        }),
      );
      expect(outcome).toEqual({ last: false, fresh: true });
    });
  });

  test("a hit read before the bound of the proof appears with its time", async () => {
    await scratch(async (directory) => {
      const page = await runMirror(
        Effect.gen(function* () {
          const { mirror, asked } = yield* named(directory, "a", {});
          yield* mirror.put(observation("a1", "cedar", { readAt: clock(9, 42) }));
          return yield* search({ query: "cedar", interval: since, accounts: [asked] });
        }),
      );
      expect({ hits: page.hits.map(({ id, readAt }) => ({ id, readAt })), negative: page.negative }).toEqual({ hits: [{ id: "a1", readAt: clock(9, 42) }], negative: false });
    });
  });

  test("an interval with a member that expires is not proven, so the search gives no negative before or after its expiry", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, asked } = yield* named(directory, "a", { a1: "quiet" });
          yield* mirror.put(observation("a2", "cedar", { retention: cache(1_000) }));
          const range = { scope: "granted", entity: "message", start: 0, end: 100, fenceEpoch: 0, kind: "searchable" } as const;
          const ask = (query: string) => Effect.map(search({ query, interval: { start: 0, end: 100 }, accounts: [asked] }), seen);
          const verified = yield* mirror.verified({ ...range, members: ["a1", "a2"] });
          const before = [yield* ask("cedar"), yield* ask("absent")];
          yield* TestClock.setTime(5_000);
          const expired = [yield* ask("cedar"), yield* ask("absent")];
          return { verified, before, expired, lasting: yield* mirror.verified({ ...range, members: ["a1"] }) };
        }),
      );
      const page = (hits: ReadonlyArray<string>) => ({ hits: [...hits], progress: ["a complete"], negative: false });
      expect(outcome).toEqual({ verified: false, before: [page(["a2"]), page([])], expired: [page([]), page([])], lasting: true });
    });
  });

  test("a cursor continued with another age of the proof gets InputInvalid", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { asked } = yield* named(directory, "a", { a1: "aa", a2: "bb" });
          const next = (from: Interval, to: Interval) =>
            Effect.gen(function* () {
              const first = yield* search({ query: "Zq", interval: from, accounts: [asked], rows: 1 });
              return yield* refused({ query: "Zq", interval: to, accounts: [asked], ...after(first) });
            });
          return [yield* next(since, since), yield* next(since, { ...since, verifiedSince: clock(10, 2) }), yield* next(since, hour), yield* next(hour, since)];
        }),
      );
      expect(outcome).toEqual(["answered", ["/cursor"], ["/cursor"], ["/cursor"]]);
    });
  });
});

describe("a search whose account list gets shorter", () => {
  const interval = { start: 0, end: 100 };
  const accented = "cedar handoff\u0301";

  test("after the first page the other account goes on without a trace of the one that dropped out", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const a = yield* named(directory, "a", { a1: "cedar one", a2: "cedar two" });
          const b = yield* named(directory, "b", { b1: "cedar one", b2: "cedar two" });
          const request = { query: "cedar", rows: 1 };
          const first = yield* search({ ...request, accounts: [a.asked, b.asked] });
          const second = yield* search({ ...request, accounts: [a.asked], ...after(first) });
          const last = yield* search({ ...request, accounts: [a.asked], ...after(second) });
          return [first, second, last].map((page) => ({ ...seen(page), skipped: page.skipped, cursor: cursorAccounts(page), exhausted: page.exhausted }));
        }),
      );
      expect(outcome).toEqual([
        { hits: ["a1"], progress: ["a partial", "b unchecked"], negative: false, skipped: [], cursor: ["a", "b"], exhausted: false },
        { hits: ["a2"], progress: ["a partial"], negative: false, skipped: [], cursor: ["a"], exhausted: false },
        { hits: [], progress: ["a complete"], negative: false, skipped: [], cursor: null, exhausted: true },
      ]);
    });
  });

  for (const [label, kept, before, rest] of [
    ["the first of three", ["b", "c"], ["a1", "a2", "b1"], ["b2", "c1", "c2"]],
    ["the middle one of three", ["a", "c"], ["a1", "a2", "b1"], ["c1", "c2"]],
  ] as const) {
    test(`when ${label} drops out, the others go on at their own place`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            const all = yield* Effect.forEach(["a", "b", "c"], (name) => named(directory, name, { [`${name}1`]: "cedar one", [`${name}2`]: "cedar two" }));
            const accounts = all.map(({ asked }) => asked);
            const request = { query: "cedar", rows: 1 };
            const first = yield* search({ ...request, accounts });
            const second = yield* search({ ...request, accounts, ...after(first) });
            const third = yield* search({ ...request, accounts, ...after(second) });
            const rest = yield* search({ query: "cedar", accounts: accounts.filter(({ account }) => kept.some((name) => name === account)), ...after(third) });
            return { before: [first, second, third].flatMap((page) => seen(page).hits), rest: seen(rest) };
          }),
        );
        expect(outcome).toEqual({ before: [...before], rest: { hits: [...rest], progress: kept.map((name) => `${name} complete`), negative: false } });
      });
    });
  }

  test("an account that drops out behind an empty page leaves every later page without a negative, although a search of the other alone gets one", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const a = yield* named(directory, "a", { a1: accented, a2: accented });
          const b = yield* named(directory, "b", { b1: "cedar handoff" });
          for (const { mirror } of [a, b]) yield* proven(mirror, interval.start, interval.end);
          const request = { query: "cedar handoff", interval, rows: 1 };
          const first = yield* search({ ...request, accounts: [a.asked, b.asked] });
          const second = yield* search({ ...request, accounts: [a.asked], ...after(first) });
          const last = yield* search({ ...request, accounts: [a.asked], ...after(second) });
          return { pages: [first, second, last].map(seen), alone: (yield* search({ query: "cedar handoff", interval, accounts: [a.asked] })).negative };
        }),
      );
      expect(outcome).toEqual({
        pages: [
          { hits: [], progress: ["a partial", "b unchecked"], negative: false },
          { hits: [], progress: ["a partial"], negative: false },
          { hits: [], progress: ["a complete"], negative: false },
        ],
        alone: true,
      });
    });
  });

  test("an added account, another order, other scopes and an account that comes back get InputInvalid", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const [a, b, c] = [yield* named(directory, "a", { a1: "cedar", a2: "cedar", a3: "cedar" }), yield* named(directory, "b", { b1: "cedar" }), yield* named(directory, "c", { c1: "cedar" })];
          const request = { query: "cedar", rows: 1 };
          const first = yield* search({ ...request, accounts: [a.asked, b.asked] });
          const narrowed = yield* search({ ...request, accounts: [a.asked], ...after(first) });
          const next = (page: SearchPage, ...accounts: ReadonlyArray<AccountSearch>) => refused({ ...request, accounts, ...after(page) });
          return {
            added: yield* next(first, a.asked, b.asked, c.asked),
            another: yield* next(first, a.asked, c.asked),
            order: yield* next(first, b.asked, a.asked),
            scopes: yield* next(first, { ...a.asked, scopes: ["granted", "other"] }, b.asked),
            narrowedScopes: yield* next(first, { ...a.asked, scopes: ["granted", "other"] }),
            back: yield* next(narrowed, a.asked, b.asked),
            same: yield* next(first, a.asked, b.asked),
          };
        }),
      );
      expect(outcome).toEqual({ added: ["/cursor"], another: ["/cursor"], order: ["/cursor"], scopes: ["/cursor"], narrowedScopes: ["/cursor"], back: ["/cursor"], same: "answered" });
    });
  });
});

const answerOf = (request: SearchRequest) =>
  Effect.match(search(request), {
    onFailure: (error) => ({ error: error._tag }),
    onSuccess: ({ hits, progress, negative }) => ({ hits: hits.map(({ id }) => id), progress, negative }),
  });

describe("an account whose index cannot answer", () => {
  const interval = { start: 0, end: 100 };
  const failed = { state: "unavailable", reason: "GenerationFailed" } as const;
  const turned = (sql: SqlClient.SqlClient, state: "validated" | "building" | "failed") => sql`UPDATE search_generation SET state = ${state}`;

  test("a failed index of one account leaves the hits of the other, is named with its reason and allows no negative", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const a = yield* named(directory, "a", { a1: "cedar" });
          const b = yield* named(directory, "b", { b1: "cedar" });
          for (const { mirror } of [a, b]) yield* proven(mirror, interval.start, interval.end);
          const accounts = [a.asked, b.asked];
          const answers = Effect.forEach(["cedar", "absent"], (query) => answerOf({ query, interval, accounts }));
          const ready = yield* answers;
          yield* turned(b.sql, "failed");
          return { ready, failed: yield* answers };
        }),
      );
      const complete: Progress = { account: "a", state: "complete" };
      expect(outcome).toEqual({
        ready: [
          { hits: ["a1", "b1"], progress: [complete, { account: "b", state: "complete" }], negative: false },
          { hits: [], progress: [complete, { account: "b", state: "complete" }], negative: true },
        ],
        failed: [
          { hits: ["a1"], progress: [complete, { account: "b", ...failed }], negative: false },
          { hits: [], progress: [complete, { account: "b", ...failed }], negative: false },
        ],
      });
    });
  });

  test("an account that rebuilds on the first page and is ready on the second gives its hits from the beginning", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const a = yield* named(directory, "a", { a1: "cedar", a2: "cedar" });
          const b = yield* named(directory, "b", { b1: "cedar", b2: "cedar" });
          const request = { query: "cedar", accounts: [a.asked, b.asked] };
          yield* turned(b.sql, "building");
          const first = yield* search({ ...request, rows: 1 });
          yield* b.mirror.reindexed("b");
          return { first: { hits: seen(first).hits, progress: first.progress }, slot: (yield* b.mirror.active).slot, second: yield* answerOf({ ...request, ...after(first) }) };
        }),
      );
      expect(outcome).toEqual({
        first: {
          hits: ["a1"],
          progress: [
            { account: "a", state: "partial" },
            { account: "b", state: "unavailable", reason: "Rebuilding" },
          ],
        },
        slot: "b",
        second: {
          hits: ["a2", "b1", "b2"],
          progress: [
            { account: "a", state: "complete" },
            { account: "b", state: "complete" },
          ],
          negative: false,
        },
      });
    });
  });

  const comebacks: ReadonlyArray<readonly [string, "a" | "b", Effect.Success<ReturnType<typeof answerOf>>]> = [
    ["in the same slot goes on after its last row", "a", { hits: ["b2", "c2"], progress: [{ account: "b", state: "complete" }, { account: "c", state: "complete" }], negative: false }],
    ["in another slot ends the search", "b", { error: "CursorExpired" }],
  ];
  for (const [label, slot, third] of comebacks) {
    test(`an account that gave a page, fails on the next and is ready again ${label}`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            const b = yield* named(directory, "b", { b1: "cedar", b2: "cedar" });
            const c = yield* named(directory, "c", { c1: "cedar", c2: "cedar" });
            const request = { query: "cedar", accounts: [b.asked, c.asked] };
            const first = yield* search({ ...request, rows: 1 });
            yield* turned(b.sql, "failed");
            const second = yield* search({ ...request, rows: 1, ...after(first) });
            yield* b.mirror.reindexed(slot);
            return { first: seen(first).hits, second: { hits: seen(second).hits, progress: second.progress }, third: yield* answerOf({ ...request, ...after(second) }) };
          }),
        );
        expect(outcome).toEqual({
          first: ["b1"],
          second: {
            hits: ["c1"],
            progress: [
              { account: "b", ...failed },
              { account: "c", state: "partial" },
            ],
          },
          third,
        });
      });
    });
  }

  for (const [label, bodies, early, negative] of [
    ["had given nothing", { b1: "aa", b2: "bb" }, true, true],
    ["had given a part", { b1: "aa", b2: "bb" }, false, false],
    ["had been read to its end", {}, false, false],
  ] as const) {
    test(`a search without a hit gets ${negative ? "a" : "no"} negative after an account that ${label} failed and came back`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            const b = yield* named(directory, "b", bodies);
            const c = yield* named(directory, "c", { c1: "cc", c2: "dd", c3: "ee" });
            for (const { mirror } of [b, c]) yield* proven(mirror, interval.start, interval.end);
            const request = { query: "Zq", interval, accounts: [b.asked, c.asked] };
            if (early) yield* turned(b.sql, "failed");
            const first = yield* search({ ...request, rows: 1 });
            yield* turned(b.sql, "failed");
            const second = yield* search({ ...request, rows: 1, ...after(first) });
            yield* turned(b.sql, "validated");
            const last = yield* search({ ...request, ...after(second) });
            return { ended: [first, second, last].map(({ exhausted }) => exhausted), last: seen(last) };
          }),
        );
        expect(outcome).toEqual({ ended: [false, false, true], last: { hits: [], progress: ["b complete", "c complete"], negative } });
      });
    });
  }

  test("an account that fails before its first row was read gives no negative, although the other is complete and both are proven", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const a = yield* named(directory, "a", { a1: "cedar handoff\u0301" });
          const b = yield* named(directory, "b", { b1: "cedar handoff" });
          for (const { mirror } of [a, b]) yield* proven(mirror, interval.start, interval.end);
          const request = { query: "cedar handoff", interval, bytes: 20, accounts: [a.asked, b.asked] };
          const first = yield* search(request);
          yield* turned(b.sql, "failed");
          const last = yield* search({ ...request, ...after(first) });
          return { first: seen(first), last: seen(last), exhausted: last.exhausted };
        }),
      );
      expect(outcome).toEqual({
        first: { hits: [], progress: ["a complete", "b partial"], negative: false },
        last: { hits: [], progress: ["a complete", "b unavailable"], negative: false },
        exhausted: true,
      });
    });
  });

  test("an account that answers only from the second page on ends the search once its index is rebuilt in the other slot", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const accented = "cedar handoff\u0301";
          const a = yield* named(directory, "a", { a1: "cedar handoff" });
          const b = yield* named(directory, "b", { b1: accented, b2: accented, b3: accented });
          for (const { mirror } of [a, b]) yield* proven(mirror, interval.start, interval.end);
          yield* a.sql`INSERT INTO search_a (search_a, rowid, text) SELECT 'delete', entry, text FROM search_text_a`;
          const request = { query: "cedar handoff", interval, accounts: [a.asked, b.asked] };
          yield* turned(a.sql, "failed");
          const first = yield* search({ ...request, rows: 1 });
          yield* turned(a.sql, "validated");
          const second = yield* search({ ...request, rows: 1, ...after(first) });
          const checked = yield* a.mirror.checked;
          const rebuilt = yield* a.mirror.reindexed("b");
          return { pages: [seen(first), seen(second)], checked, rebuilt, last: yield* answerOf({ ...request, ...after(second) }), fresh: seen(yield* search(request)).hits };
        }),
      );
      expect(outcome).toEqual({
        pages: [
          { hits: [], progress: ["a unavailable", "b partial"], negative: false },
          { hits: [], progress: ["a complete", "b partial"], negative: false },
        ],
        checked: false,
        rebuilt: true,
        last: { error: "CursorExpired" },
        fresh: ["a1"],
      });
    });
  });

  test("with every account unavailable the page is empty and at its end, names all of them and gives no negative", async () => {
    await scratch(async (directory) => {
      const page = await runMirror(
        Effect.gen(function* () {
          const all = [yield* named(directory, "a", { a1: "cedar" }), yield* named(directory, "b", { b1: "cedar" })];
          for (const { mirror, sql } of all) {
            yield* proven(mirror, interval.start, interval.end);
            yield* turned(sql, "failed");
          }
          return yield* search({ query: "absent", interval, accounts: all.map(({ asked }) => asked) });
        }),
      );
      expect(page).toEqual({
        hits: [],
        skipped: [],
        progress: [
          { account: "a", state: "unavailable", reason: "GenerationFailed" },
          { account: "b", state: "unavailable", reason: "GenerationFailed" },
        ],
        cursor: null,
        exhausted: true,
        negative: false,
      });
    });
  });

  test("a database error of one account still ends the search", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const a = yield* named(directory, "a", { a1: "cedar" });
          const b = yield* named(directory, "b", { b1: "cedar" });
          yield* b.sql`DROP TABLE search_generation`;
          return yield* answerOf({ query: "cedar", accounts: [a.asked, b.asked] });
        }),
      );
      expect(outcome).toEqual({ error: "SqlError" });
    });
  });

  for (const [held, label, smallest] of [
    [4, "the last page without a cursor", { fits: true, hits: 4, more: false }],
    [20, "a page with one hit and a cursor", { fits: true, hits: 1, more: true }],
  ] as const) {
    test(`with six of seven accounts unavailable and ${held} hits in the seventh, the smallest response limit that works gives ${label}, and every larger one gives a page within the limit`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            const a = yield* named(directory, "a", Object.fromEntries(Array.from({ length: held }, (_, index) => [`a${index}`, "cedar"])));
            const others = yield* Effect.forEach(["b", "c", "d", "e", "f", "g"], (name) => named(directory, name, { [`${name}1`]: "cedar" }));
            for (const { sql } of others) yield* turned(sql, "failed");
            const accounts = [a, ...others].map(({ asked }) => asked);
            return yield* Effect.forEach(
              Array.from({ length: 400 }, (_, index) => 500 + index * 10),
              (responseBytes) =>
                Effect.match(search({ query: "cedar", responseBytes, accounts }), {
                  onFailure: (error) => error._tag,
                  onSuccess: (page) => ({ fits: Buffer.byteLength(JSON.stringify(page), "utf8") <= responseBytes, hits: page.hits.length, more: page.cursor !== null }),
                }),
            );
          }),
        );
        const first = outcome.findIndex((one) => typeof one !== "string");
        expect(new Set(outcome.slice(0, first))).toEqual(new Set(["ResultTooLarge"]));
        expect(outcome[first]).toEqual(smallest);
        expect(outcome.slice(first).filter((one) => typeof one === "string" || !one.fits)).toEqual([]);
      });
    });
  }
});

describe("open and closed kinds of entity", () => {
  const interval = { start: 0, end: 100 };
  const person = { kind: "person" };
  const closed = { kinds: ["person"], notSearched: ["message"] };

  test("an account with an open and a closed kind gives the hits of the open one, names the closed one at that account alone and allows no negative", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const a = yield* named(directory, "a", { a1: "cedar" });
          yield* a.mirror.put(observation("a2", "cedar", person));
          const b = yield* named(directory, "b", { b1: "cedar" });
          const answer = (query: string, first: AccountSearch) =>
            Effect.map(search({ query, accounts: [first, b.asked] }), ({ hits, skipped, progress, negative }) => ({ hits: hits.map(({ account, kind, id }) => `${account} ${kind} ${id}`), skipped, progress, negative }));
          return {
            closed: yield* Effect.forEach(["cedar", "ce"], (query) => answer(query, { ...a.asked, ...closed })),
            open: yield* Effect.forEach(["cedar", "ce"], (query) => answer(query, a.asked)),
          };
        }),
      );
      const partly = (): (typeof outcome.closed)[number] => ({ hits: ["a person a2", "b message b1"], skipped: [], progress: [{ account: "a", state: "complete", notSearched: ["message"] }, { account: "b", state: "complete" }], negative: false });
      const whole = (): (typeof outcome.open)[number] => ({ hits: ["a message a1", "a person a2", "b message b1"], skipped: [], progress: [{ account: "a", state: "complete" }, { account: "b", state: "complete" }], negative: false });
      expect(outcome).toEqual({ closed: [partly(), partly()], open: [whole(), whole()] });
    });
  });

  test("a closed kind that holds the only match, holds none or has no row at all gives the same page without a negative", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const stores = [yield* named(directory, "match", { a1: "cedar" }), yield* named(directory, "other", { a1: "quiet" }), yield* named(directory, "none", {})];
          return yield* Effect.forEach(stores, ({ mirror }) =>
            Effect.gen(function* () {
              yield* mirror.put(observation("a2", "quiet", person));
              for (const entity of ["message", "person"]) yield* proven(mirror, interval.start, interval.end, entity);
              const asked = account(mirror);
              return { closed: yield* search({ query: "cedar", interval, accounts: [{ ...asked, ...closed }] }), open: (yield* search({ query: "cedar", interval, accounts: [asked] })).negative };
            }),
          );
        }),
      );
      const page = (): SearchPage => ({ hits: [], skipped: [], progress: [{ account: "a", state: "complete", notSearched: ["message"] }], cursor: null, exhausted: true, negative: false });
      expect(outcome).toEqual([
        { closed: page(), open: false },
        { closed: page(), open: true },
        { closed: page(), open: true },
      ]);
    });
  });

  test("the closed kinds come back in the order and the form in which the caller named them", async () => {
    await scratch(async (directory) => {
      const page = await runMirror(Effect.flatMap(named(directory, "a", {}), ({ asked }) => search({ query: "cedar", accounts: [{ ...asked, kinds: ["person"], notSearched: ["message", "file", "message"] }] })));
      expect(page.progress).toEqual([{ account: "a", state: "complete", notSearched: ["message", "file", "message"] }]);
    });
  });

  test("a kind that stands in neither list gives no hit, no skipped entry and no doubt, and the page does not name it", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const judged: string[] = [];
          const check: FenceCheck = (rows) =>
            Effect.sync(() => {
              judged.push(...rows.map(nameOf));
              return rows.map((): Verdict => "held");
            });
          const { mirror, asked } = yield* named(directory, "a", {}, { fence: { account: "a", check } });
          const dropped = { kind: "reaction" };
          yield* mirror.put(observation("r1", "cedar", dropped));
          yield* mirror.put(observation("r2", `cedar ${"x".repeat(200)}`, dropped));
          yield* mirror.put(observation("r3", "cedar", { ...dropped, retention: cache(1_000), fenceEpoch: 0 }));
          yield* mirror.put(observation("p1", "cedar", person));
          yield* mirror.put(observation("p2", "cedar", person));
          return yield* Effect.forEach(["cedar", "ce"], (query) =>
            Effect.gen(function* () {
              const page = yield* search({ query, rows: 1, bytes: 100, accounts: [{ ...asked, ...closed }] });
              return { hits: seen(page).hits, skipped: page.skipped, progress: page.progress, uncertain: decodeToken(tokenOf(page)).uncertain, named: JSON.stringify(page).includes("reaction"), judged: judged.splice(0) };
            }),
          );
        }),
      );
      const expected = (): (typeof outcome)[number] => ({ hits: ["p1"], skipped: [], progress: [{ account: "a", state: "partial", notSearched: ["message"] }], uncertain: false, named: false, judged: [] });
      expect(outcome).toEqual([expected(), expected()]);
    });
  });

  test("200 rows of other kinds before one row of an open kind take no place on a page of one row", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, asked } = yield* named(directory, "a", Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`m${index}`, "cedar"])));
          yield* mirror.put(observation("p1", "cedar", person));
          return yield* Effect.forEach(["cedar", "ce"], (query) => Effect.map(search({ query, rows: 1, accounts: [{ ...asked, ...closed }] }), (page) => seen(page).hits)).pipe(Effect.provideService(Clock.Clock, ticking(100)));
        }),
      );
      expect(outcome).toEqual([["p1"], ["p1"]]);
    });
  });

  for (const [label, query] of [
    ["one or two characters", "ce"],
    ["three characters or more", "cedar"],
  ] as const) {
    test(`a search for ${label} in named kinds reads its rows in the order of a search without them and sorts nothing`, async () => {
      await scratch(async (directory) => {
        const [open, named] = await runMirror(
          Effect.gen(function* () {
            const file = path.join(directory, "a.db");
            const { sql } = yield* mirrorAt(file, "fresh");
            const sent: Array<{ readonly statement: string; readonly params: ReadonlyArray<unknown> | undefined }> = [];
            const recorded = new Proxy(sql, {
              get: (target, key): unknown =>
                key === "unsafe"
                  ? (statement: string, params?: ReadonlyArray<unknown>) => {
                      sent.push({ statement, params });
                      return target.unsafe(statement, params);
                    }
                  : Reflect.get(target, key),
            });
            const mirror = yield* makeMirror({ proven: () => Effect.never }).pipe(Effect.provideService(SqlClient.SqlClient, recorded));
            const planOf = (asked: AccountSearch) =>
              Effect.gen(function* () {
                sent.length = 0;
                yield* search({ query, accounts: [asked] });
                const reads = sent.filter(({ statement }) => statement.includes("ORDER BY"));
                const plans = yield* Effect.forEach(reads, ({ statement, params }) => sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, params));
                return plans.map((plan) => plan.map(({ detail }) => detail).filter((detail) => /^(?:SEARCH|SCAN) (?:e|search_a)\b|TEMP B-TREE/u.test(detail)));
              });
            return [yield* planOf(account(mirror)), yield* planOf({ ...account(mirror), kinds: ["message", "person"] })];
          }),
        );
        expect(open.map((plan) => plan.length > 0)).toEqual([true]);
        expect(named).toEqual(open);
        expect(named.flat().filter((detail) => detail.includes("TEMP B-TREE"))).toEqual([]);
      });
    });
  }

  test("over a proven interval an empty list of open kinds gives no hit and no negative, and one open kind without a match gives a negative", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, asked } = yield* named(directory, "a", { a1: "cedar" });
          yield* proven(mirror, interval.start, interval.end, "person");
          const answer = (query: string, kinds: ReadonlyArray<string>) => Effect.map(search({ query, interval, accounts: [{ ...asked, kinds }] }), seen);
          return { nothing: [yield* answer("cedar", []), yield* answer("absent", [])], one: yield* answer("cedar", ["person"]) };
        }),
      );
      const page = (negative: boolean) => ({ hits: [], progress: ["a complete"], negative });
      expect(outcome).toEqual({ nothing: [page(false), page(false)], one: page(true) });
    });
  });

  test("a proof of one kind gives no negative for another kind of the same scope, and one of several open kinds is enough", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, asked } = yield* named(directory, "a", {});
          yield* mirror.put(observation("p1", "quiet", person));
          yield* proven(mirror, interval.start, interval.end, "person");
          const negative = (lists: { readonly kinds?: ReadonlyArray<string> }) => Effect.map(search({ query: "cedar", interval, accounts: [{ ...asked, ...(lists.kinds === undefined ? {} : { kinds: lists.kinds }) }] }), (page) => page.negative);
          return { person: yield* negative({ kinds: ["person"] }), message: yield* negative({ kinds: ["message"] }), both: yield* negative({ kinds: ["message", "person"] }), all: yield* negative({}) };
        }),
      );
      expect(outcome).toEqual({ person: true, message: false, both: true, all: true });
    });
  });

  test("a proof of an open kind that is gone at the last page gives no negative, although another kind is still proven", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          let withdrawn = false;
          const check: FenceCheck = (rows) => Effect.sync(() => rows.map((one): Verdict => (withdrawn && "scope" in one && one.entity === "person" ? "stale" : "eligible")));
          const { mirror, asked } = yield* named(directory, "a", {}, { fence: { account: "a", check } });
          for (const id of ["p1", "p2"]) yield* mirror.put(observation(id, "quiet", person));
          for (const entity of ["message", "person"]) yield* proven(mirror, interval.start, interval.end, entity);
          const request: SearchRequest = { query: "ce", interval, accounts: [{ ...asked, kinds: ["person"] }] };
          const first = yield* search({ ...request, rows: 1 });
          const kept = yield* search({ ...request, ...after(first) });
          withdrawn = true;
          return { first: seen(first), kept: kept.negative, gone: (yield* search({ ...request, ...after(first) })).negative };
        }),
      );
      expect(outcome).toEqual({ first: { hits: [], progress: ["a partial"], negative: false }, kept: true, gone: false });
    });
  });

  test("a proof of another kind on the first page gives no negative, although the open kind is proven by the last page", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, asked } = yield* named(directory, "a", {});
          for (const id of ["p1", "p2"]) yield* mirror.put(observation(id, "quiet", person));
          yield* proven(mirror, interval.start, interval.end, "message");
          const request: SearchRequest = { query: "ce", interval, accounts: [{ ...asked, kinds: ["person"] }] };
          const first = yield* search({ ...request, rows: 1 });
          yield* proven(mirror, interval.start, interval.end, "person");
          return { last: (yield* search({ ...request, ...after(first) })).negative, fresh: (yield* search(request)).negative };
        }),
      );
      expect(outcome).toEqual({ last: false, fresh: true });
    });
  });

  test("a cursor continued with other open or other closed kinds gets InputInvalid, and the same lists in another order go on", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, asked } = yield* named(directory, "a", {});
          for (const id of ["p1", "p2"]) yield* mirror.put(observation(id, "cedar", person));
          const both: AccountSearch = { ...asked, kinds: ["person", "note"], notSearched: ["message", "file"] };
          const next = (from: AccountSearch, to: AccountSearch) =>
            Effect.gen(function* () {
              const request = { query: "cedar", rows: 1 };
              return yield* refused({ ...request, accounts: [to], ...after(yield* search({ ...request, accounts: [from] })) });
            });
          return {
            order: yield* next(both, { ...both, kinds: ["note", "person"], notSearched: ["file", "message"] }),
            otherKinds: yield* next(both, { ...both, kinds: ["person"] }),
            otherClosed: yield* next(both, { ...both, notSearched: ["message"] }),
            withoutClosed: yield* next(both, { ...asked, kinds: ["person", "note"] }),
            withoutBoth: yield* next({ ...asked, kinds: ["person", "note"] }, asked),
            withKinds: yield* next(asked, { ...asked, kinds: ["person", "note"] }),
          };
        }),
      );
      expect(outcome).toEqual({ order: "answered", otherKinds: ["/cursor"], otherClosed: ["/cursor"], withoutClosed: ["/cursor"], withoutBoth: ["/cursor"], withKinds: ["/cursor"] });
    });
  });

  test("an unavailable account names its closed kinds too, and the page stays within its limit", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const a = yield* named(directory, "a", { a1: "cedar", a2: "cedar", a3: "cedar", a4: "cedar" });
          const b = yield* named(directory, "b", { b1: "cedar" });
          yield* b.sql`UPDATE search_generation SET state = 'failed'`;
          const lists = { kinds: ["message"], notSearched: Array.from({ length: 10 }, (_, index) => `kind-${index}`) };
          return yield* Effect.forEach(
            Array.from({ length: 200 }, (_, index) => 1_000 + index * 5),
            (responseBytes) =>
              Effect.match(search({ query: "cedar", responseBytes, accounts: [{ ...a.asked, ...lists }, { ...b.asked, ...lists }] }), {
                onFailure: (error) => error._tag,
                onSuccess: (page) => ({ fits: Buffer.byteLength(JSON.stringify(page), "utf8") <= responseBytes, named: page.progress.map((entry) => entry.notSearched?.length) }),
              }),
          );
        }),
      );
      const answered = outcome.slice(outcome.findIndex((one) => typeof one !== "string"));
      expect(answered.length).toBeGreaterThan(100);
      expect(answered.filter((one) => typeof one === "string" || !one.fits || one.named.some((count) => count !== 10))).toEqual([]);
    });
  });
});

describe("a question that covers nothing", () => {
  for (const [label, asks, interval] of [
    ["no account", false, { start: 0, end: 100 }],
    ["an empty interval", true, { start: 50, end: 50 }],
    ["an interval that ends before it starts", true, { start: 100, end: 0 }],
  ] as const) {
    test(`${label} gives no negative`, async () => {
      await scratch(async (directory) => {
        const page = await runMirror(
          Effect.gen(function* () {
            const { mirror, asked } = yield* named(directory, "a", { a1: "quiet" });
            yield* proven(mirror, 0, 100);
            return yield* search({ query: "absent", interval, accounts: asks ? [asked] : [] });
          }),
        );
        expect({ exhausted: page.exhausted, negative: page.negative }).toEqual({ exhausted: true, negative: false });
      });
    });
  }

  for (const field of ["start", "end", "verifiedSince"] as const) {
    test(`an interval whose ${field} is no finite number gets InputInvalid at its path`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            const { mirror, asked } = yield* named(directory, "a", { a1: "quiet" });
            yield* proven(mirror, 0, 100);
            const ask = (value: number) => refused({ query: "absent", interval: { start: 0, end: 100, verifiedSince: 0, [field]: value }, accounts: [asked] });
            return yield* Effect.forEach([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1], ask);
          }),
        );
        const path = `/interval/${field}`;
        expect(outcome).toEqual([[path], [path], [path], "answered"]);
      });
    });
  }
});
