import { describe, expect, test } from "bun:test";
import path from "node:path";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import type { Mirror } from "./mirror.ts";
import { type AccountSearch, limits, type SearchPage, type SearchRequest, search, snippetOf, validQuery } from "./search.ts";
import corpus from "./test/search-corpus.json";
import { beforeFirstBody, cache, mirrorAt, observation, runMirror, ticking, unicode } from "./test/mirror-support.ts";
import { Unicode } from "./unicode.ts";
import { scratch } from "./test/support.ts";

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

describe("stored search", () => {
  test("the 15-body, 27-query corpus matches its expected list on the keyed store and again after a restart (row 1397)", async () => {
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

  test("with a row budget of 2 and the first match on a later page, an empty partial page advances to the hit once and claims no exhaustion (row 1398)", async () => {
    await scratch(async (directory) => {
      const all = await runMirror(Effect.flatMap(withBodies(directory, [family, family, "pair \u{1F468}\u200D\u{1F469} here"]), (mirror) => pages({ query: "\u{1F468}\u200D\u{1F469}", rows: 2, accounts: [account(mirror)] })));
      expect(all.map(({ hits, exhausted, negative, progress }) => ({ hits: hits.map(({ id }) => id), exhausted, negative, state: progress[0]?.state }))).toEqual([
        { hits: [], exhausted: false, negative: false, state: "partial" },
        { hits: ["m2"], exhausted: true, negative: false, state: "complete" },
      ]);
    });
  });

  test("byte and time limits return partial pages that together hold every hit once, and an oversized row is reported as ResultTooLarge (row 1398)", async () => {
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

  test("the family fixture has the match [10,21) and the snippet [2,29), and the snippet equals its slice of the body (row 1398)", async () => {
    await scratch(async (directory) => {
      const body = `I met the ${family} at the park.`;
      const page = await runMirror(Effect.flatMap(withBodies(directory, [body]), (mirror) => search({ query: family, snippetBytes: 41, accounts: [account(mirror)] })));
      const [hit] = page.hits;
      expect(hit).toMatchObject({ match: [10, 21], snippet: { start: 2, end: 29, text: `met the ${family} at the ` } });
      expect(body.slice(hit?.snippet.start, hit?.snippet.end)).toBe(hit?.snippet.text ?? "");
    });
  });

  test("a six-byte allowance yields the original decomposed Café at [7,12), and five bytes yield ResultTooLarge (row 1398)", async () => {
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

  test("under the default allowance a match of 4,096 bytes returns its text, and one of 4,097 bytes has no snippet (row 1398, at the snippet seam)", () => {
    const body = "x".repeat(5_000);
    expect([snippetOf(unicode, body, [0, 4_096], 4_096)?.text.length, snippetOf(unicode, body, [0, 4_097], 4_096)]).toEqual([4_096, undefined]);
  });

  test("six representable rows with JSON escapes under a 1,000-byte ceiling arrive over several pages that each fit the ceiling (row 1398)", async () => {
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
          yield* mirror.verified("granted", 0, 100);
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
          yield* mirror.verified("g1", 0, 100);
          const moved = beforeFirstBody(mirror, mirror.put(observation("m1", "needle private", { scope: "g2", revision: 2 })));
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

  test("a whole-request negative needs a verified interval for every account, and an unchecked account gives none (row 1398)", async () => {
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
          yield* first.mirror.verified("granted", 0, 60);
          yield* first.mirror.verified("granted", 50, 100);
          const partly = yield* search(request);
          yield* second.mirror.verified("granted", 0, 100);
          const unchecked = yield* search({ ...request, query: "\u{1F468}\u200D\u{1F469}", rows: 1 });
          return { partly: partly.negative, unchecked: { negative: unchecked.negative, hits: unchecked.hits.length, progress: unchecked.progress.map(({ state }) => state) }, covered: (yield* search(request)).negative };
        }),
      );
      expect(outcome).toEqual({ partly: false, unchecked: { negative: false, hits: 0, progress: ["partial", "unchecked"] }, covered: true });
    });
  });
});
