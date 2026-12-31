import { describe, expect, test } from "bun:test";
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Schema } from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import { TestClock } from "effect/testing";
import { type Journal, journalMigrations, makeJournal } from "../core/journal.ts";
import { rowFenceOf } from "../core/mirror-answers.ts";
import { budgetOf, withJournal, writeOf } from "../core/test/journal-store.ts";
import { Carrier } from "./carrier.ts";
import { type Candidate, type FenceCheck, type FenceRow, type Mirror, mirrorMigrations, type Observation, type Verdict } from "./mirror.ts";
import { type AccountSearch, search, type SearchPage, type SearchRequest } from "./search.ts";
import { open } from "./store.ts";
import { cache, ledger, mirrorAt, nameOf, observation, runMirror } from "./test/mirror-support.ts";
import { before } from "./test/migration-sets.ts";
import { carrier, keyOf, scratch } from "./test/support.ts";

const scopes = ["granted"];

const row = (id: string, body = "zebra", overrides: Partial<Observation> = {}) => observation(id, body, { retention: cache(1_000_000), fenceEpoch: 0, attribution: { author: null }, ...overrides });

const sized = (id: string, size: number, overrides: Partial<Observation> = {}) => row(id, `zebra${"x".repeat(size - 5)}`, overrides);

const Token = Schema.Struct({ found: Schema.Boolean, uncertain: Schema.Boolean, positions: Schema.Array(Schema.Struct({ after: Schema.Number })) });
const decodeToken = Schema.decodeUnknownSync(Schema.fromJsonString(Token));
const tokenOf = (page: SearchPage) => (page.cursor === null ? null : decodeToken(Buffer.from(page.cursor, "base64url").toString("utf8")));
const afterOf = (page: SearchPage) => tokenOf(page)?.positions.map((position) => position.after) ?? null;

const ids = (page: SearchPage) => page.hits.map((hit) => hit.id);
const texts = (page: SearchPage) => page.hits.map((hit) => `${hit.id}=${hit.snippet.text}`);
const shape = (page: SearchPage) => ({ hits: texts(page), skipped: page.skipped.map((skip) => skip.id), exhausted: page.exhausted });
const sizeOf = (page: SearchPage) => Buffer.byteLength(JSON.stringify(page), "utf8");

const counted = (verdict: (row: FenceRow, call: number) => Verdict) => {
  const calls: Array<ReadonlyArray<string>> = [];
  const check: FenceCheck = (rows) =>
    Effect.sync(() => {
      calls.push(rows.map((one) => nameOf(one)));
      return rows.map((one) => ("scope" in one ? "eligible" : verdict(one, calls.length)));
    });
  return { check, calls };
};

const fencedAt = (file: string, check: FenceCheck, account = "a") => Effect.map(mirrorAt(file, "fresh", mirrorMigrations, { fence: { account, check } }), ({ mirror, sql }) => ({ mirror, sql }));

const aroundBody = (mirror: Mirror, around: (candidate: Candidate, read: Effect.Effect<string | undefined, never>) => Effect.Effect<string | undefined, never>): Mirror => ({
  ...mirror,
  body: (candidate, wanted) => around(candidate, Effect.orDie(mirror.body(candidate, wanted))),
});

const once = () => {
  let fresh = true;
  return (change: Effect.Effect<void>) =>
    Effect.suspend(() => {
      if (!fresh) return Effect.void;
      fresh = false;
      return change;
    });
};

const claimOf = (journal: Journal, account = "a", key = "message:k") => Effect.map(Effect.orDie(journal.admit(budgetOf(), writeOf({ account, invalidates: [key] }))), ({ claim }) => claim.id);

const marked = (journal: Journal, claim: string) => Effect.orDie(journal.handoff(claim, Effect.void));

const settled = (journal: Journal, claim: string) => Effect.orDie(journal.settle(claim, { outcome: "committed" }, "succeeded"));

const fresh = { generation: "fresh" } as const;

const failed = <A>(exit: Exit.Exit<A, unknown>) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined);

const statementCounter = (match: (statement: string) => boolean, events: Array<string>, label: string): Carrier["Service"] => {
  const statements = new Map<Parameters<typeof carrier.all>[0], string>();
  return {
    ...carrier,
    prepare: (handle, statement) => {
      const prepared = carrier.prepare(handle, statement);
      statements.set(prepared, statement);
      return prepared;
    },
    all: (prepared, args) => {
      if (match(statements.get(prepared) ?? "")) events.push(label);
      return carrier.all(prepared, args);
    },
  };
};

describe("get", () => {
  test("R1 a fenced mirror returns eligible and log rows only", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const verdicts: Record<string, Verdict> = { E: "eligible", S: "stale", H: "held" };
          const found: Record<string, ReadonlyArray<boolean>> = {};
          for (const fenced of [true, false]) {
            const { mirror } = yield* mirrorAt(`${dir}/${fenced}`, "fresh", mirrorMigrations, fenced ? { fence: { account: "a", check: (rows) => Effect.succeed(rows.map((one) => verdicts[nameOf(one)] ?? "eligible")) } } : {});
            for (const id of ["E", "S", "H"]) yield* mirror.put(row(id));
            yield* mirror.put(observation("U", "untagged", { retention: cache(1_000_000) }));
            yield* mirror.put(observation("L", "log"));
            found[String(fenced)] = yield* Effect.forEach(["E", "S", "H", "U", "L"], (id) => Effect.map(mirror.get("message", id), (got) => got !== undefined));
          }
          expect(found).toEqual({ true: [true, false, false, false, true], false: [true, true, true, true, true] });
        }),
      ),
    ));
});

describe("batches", () => {
  for (const needle of ["zeb", "ze"])
    test(`R2 stale rows do not count against the row limit, needle ${needle}`, () =>
      scratch((dir) =>
        runMirror(
          Effect.gen(function* () {
            const { check } = counted((one) => (["2", "3"].includes(nameOf(one)) ? "stale" : "eligible"));
            const { mirror } = yield* fencedAt(`${dir}/m`, check);
            for (const id of ["1", "2", "3", "4", "5"]) yield* mirror.put(row(id));
            const direct = yield* mirror.candidates(yield* mirror.active, { needle, scopes, after: 0, limit: 3 });
            const page = yield* search({ query: needle, accounts: [{ account: "a", mirror, scopes }], rows: 3 });
            expect({ direct: direct.rows.map((one) => one.id), withheld: direct.withheld, after: direct.after, done: direct.done, hits: ids(page) }).toEqual({
              direct: ["1"],
              withheld: 2,
              after: 3,
              done: false,
              hits: ["1", "4", "5"],
            });
          }),
        ),
      ));

  test("R2b a page of held rows ends at the time limit and resumes after its cursor", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const asked: Array<ReadonlyArray<string>> = [];
          const check: FenceCheck = (rows) =>
            Effect.gen(function* () {
              asked.push(rows.map((one) => nameOf(one)));
              if (asked.length === 2) yield* TestClock.adjust(10_000);
              return rows.map((): Verdict => "held");
            });
          const { mirror } = yield* fencedAt(`${dir}/m`, check);
          for (let id = 1; id <= 15; id++) yield* mirror.put(row(String(id)));
          const request = { query: "zebra", accounts: [{ account: "a", mirror, scopes }], rows: 1, timeMs: 250 };
          const page = yield* search(request);
          expect({ hits: page.hits.length, calls: asked.length, after: afterOf(page) }).toEqual({ hits: 0, calls: 2, after: [2] });
          yield* search({ ...request, cursor: page.cursor ?? "" });
          expect(asked[2]).toEqual(["3"]);
        }),
      ),
    ));

  test("R2c withheld rows count as progress once their batch is passed", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const check: FenceCheck = (rows) => Effect.andThen(TestClock.adjust(10_000), Effect.succeed(rows.map((one): Verdict => (nameOf(one) === "2" ? "held" : "eligible"))));
          const { mirror } = yield* fencedAt(`${dir}/m`, check);
          for (let id = 1; id <= 15; id++) yield* mirror.put(row(String(id)));
          const request = { query: "zebra", accounts: [{ account: "a", mirror, scopes }], rows: 2, timeMs: 250 };
          const first = yield* search(request);
          const second = yield* search({ ...request, cursor: first.cursor ?? "" });
          const third = yield* search({ ...request, cursor: second.cursor ?? "" });
          expect(afterOf(first)).toEqual([2]);
          expect([first, second, third].map(ids)).toEqual([["1"], ["3"], ["4"]]);
          expect(new Set([first.cursor, second.cursor, third.cursor]).size).toBe(3);
        }),
      ),
    ));
});

describe("final read", () => {
  test("R3 a marker that commits during a later body read removes the earlier hit", () =>
    scratch((dir) =>
      runMirror(
        withJournal(
          `${dir}/j`,
          (journal) =>
            Effect.gen(function* () {
              const claim = yield* claimOf(journal);
              const asked: Array<ReadonlyArray<string>> = [];
              const { mirror } = yield* fencedAt(`${dir}/m`, ledger(journal, asked));
              yield* mirror.put(row("k"));
              yield* mirror.put(row("q"));
              const first = once();
              const during = aroundBody(mirror, (candidate, read) => Effect.andThen(candidate.id === "q" ? first(Effect.andThen(Effect.orDie(mirror.invalidate("message", "k")), marked(journal, claim))) : Effect.void, read));
              const page = yield* search({ query: "zebra", accounts: [{ account: "a", mirror: during, scopes }] });
              expect({ hits: ids(page), calls: asked.length }).toEqual({ hits: ["q"], calls: 4 });
            }),
          fresh,
        ),
      ),
    ));

  test("R3b a held row in a verified interval gives no negative", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const { check, calls } = counted(() => "held");
          const { mirror } = yield* fencedAt(`${dir}/m`, check);
          yield* mirror.put(row("k"));
          yield* mirror.verified({ scope: "granted", entity: "granted", start: 0, end: 10, fenceEpoch: 0, kind: "searchable", members: [] });
          const page = yield* search({ query: "zebra", accounts: [{ account: "a", mirror, scopes }], interval: { start: 0, end: 10 } });
          expect({ hits: page.hits.length, negative: page.negative, calls: calls.length }).toEqual({ hits: 0, negative: false, calls: 3 });
        }),
      ),
    ));

  const twoAccounts = (withdraw: boolean, bytes: number) => (dir: string) =>
    runMirror(
      Effect.gen(function* () {
        const statements: Array<string> = [];
        const proxy = statementCounter((statement) => statement.includes("WITH requested"), statements, "journal");
        const journal = makeJournal(yield* open({ path: `${dir}/j`, identity: "dispatch", migrations: journalMigrations, generation: "fresh", key: keyOf(3) }).pipe(Effect.provideService(Carrier, proxy)));
        const claim = yield* claimOf(journal);
        const asked: Array<ReadonlyArray<string>> = [];
        const check = ledger(journal, asked);
        const a = (yield* fencedAt(`${dir}/a`, check, "a")).mirror;
        const b = (yield* fencedAt(`${dir}/b`, check, "b")).mirror;
        yield* a.put(row("k", "zebra-long"));
        yield* b.put(row("q"));
        const first = once();
        const during = aroundBody(b, (_, read) =>
          Effect.gen(function* () {
            yield* first(Effect.andThen(withdraw ? Effect.orDie(a.invalidate("message", "k")) : Effect.void, marked(journal, claim)));
            const body = yield* read;
            statements.push("body b");
            return body;
          }),
        );
        const page = yield* search({
          query: "zebra",
          bytes,
          accounts: [
            { account: "a", scopes, mirror: a },
            { account: "b", scopes, mirror: during },
          ],
        });
        return { page, asked, statements };
      }),
    );

  for (const withdraw of [true, false])
    test(`R3c a marker of another account commits during a body read, row ${withdraw ? "withdrawn" : "left in the store"}`, () =>
      scratch(async (dir) => {
        const { page, asked, statements } = await twoAccounts(withdraw, 1_000)(dir);
        expect(ids(page)).toEqual(["q"]);
        expect(asked[2]).toEqual(["a:k", "b:q"]);
        expect(statements.slice(0, 4)).toEqual(["journal", "journal", "body b", "journal"]);
        expect(asked).toEqual(withdraw ? [["a:k"], ["b:q"], ["a:k", "b:q"], ["b:q"], ["b:q"]] : [["a:k"], ["b:q"], ["a:k", "b:q"], ["a:k"], ["b:q"], ["b:q"]]);
      }));

  test("R3i a skipped row of another account leaves the page when its marker commits", () =>
    scratch(async (dir) => {
      const { page, asked } = await twoAccounts(false, 5)(dir);
      expect({ skipped: page.skipped, hits: ids(page), third: asked[2] }).toEqual({ skipped: [], hits: ["q"], third: ["a:k", "b:q"] });
    }));

  test("R3d a row stored again at the same revision with a new epoch is read with its new text", () =>
    scratch((dir) =>
      runMirror(
        withJournal(
          `${dir}/j`,
          (journal) =>
            Effect.gen(function* () {
              const claim = yield* claimOf(journal);
              const { mirror } = yield* fencedAt(`${dir}/m`, ledger(journal));
              yield* mirror.put(row("k", "zebra-old"));
              const first = once();
              const during = aroundBody(mirror, (_, read) =>
                Effect.tap(
                  read,
                  first(
                    Effect.gen(function* () {
                      yield* Effect.orDie(mirror.invalidate("message", "k"));
                      yield* marked(journal, claim);
                      yield* settled(journal, claim);
                      yield* Effect.orDie(mirror.put(row("k", "zebra-new", { fenceEpoch: 2 })));
                    }),
                  ),
                ),
              );
              const page = yield* search({ query: "zebra", accounts: [{ account: "a", mirror: during, scopes }] });
              expect(texts(page)).toEqual(["k=zebra-new"]);
            }),
          fresh,
        ),
      ),
    ));

  const heldAtFinal = (sizes: readonly [number, number], bytes: number) => (dir: string) =>
    runMirror(
      Effect.gen(function* () {
        let early = false;
        const order: Array<string> = [];
        const { check } = counted((one, call) => {
          order.push(`check ${nameOf(one)}`);
          return nameOf(one) === "k" && (early || call > 1) ? "held" : "eligible";
        });
        const { mirror } = yield* fencedAt(`${dir}/m`, check);
        yield* mirror.put(sized("k", sizes[0]));
        yield* mirror.put(sized("q", sizes[1]));
        const request = { query: "zebra", accounts: [{ account: "a", scopes, mirror }], bytes, responseBytes: 1_000 };
        const late = yield* Effect.exit(search(request));
        const last = order.at(-1);
        early = true;
        const again = yield* Effect.exit(search(request));
        return { late, again, last };
      }),
    );

  const pageOf = (exit: Exit.Exit<SearchPage, unknown>) => (Exit.isSuccess(exit) ? { hits: ids(exit.value), exhausted: exit.value.exhausted } : failed(exit));

  test("R3e a held row returns its response bytes to a later small row", () =>
    scratch(async (dir) => {
      const { late, again } = await heldAtFinal([606, 6], 612)(dir);
      expect([pageOf(late), pageOf(again)]).toEqual([
        { hits: ["q"], exhausted: true },
        { hits: ["q"], exhausted: true },
      ]);
    }));

  test("R3j a held row returns the terminal room to the next row", () =>
    scratch(async (dir) => {
      const { late, again, last } = await heldAtFinal([606, 606], 606)(dir);
      expect([pageOf(late), pageOf(again), last]).toEqual([{ hits: ["q"], exhausted: true }, { hits: ["q"], exhausted: true }, "check q"]);
    }));

  test("R3k a held row returns its byte budget to the next row", () =>
    scratch(async (dir) => {
      const { late, again } = await heldAtFinal([60, 200], 260)(dir);
      expect([pageOf(late), pageOf(again)]).toEqual([
        { hits: ["q"], exhausted: true },
        { hits: ["q"], exhausted: true },
      ]);
    }));

  test("R3f a row held at the final reads is replaced by the next row", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const { check, calls } = counted((one, call) => ((call === 2 || call === 5) && nameOf(one) === "k1" ? "held" : "eligible"));
          const { mirror } = yield* fencedAt(`${dir}/m`, check);
          for (const id of ["k1", "k2", "q"]) yield* mirror.put(row(id));
          const page = yield* search({ query: "zebra", accounts: [{ account: "a", scopes, mirror }], rows: 2 });
          expect({ hits: ids(page), calls }).toEqual({
            hits: ["k2", "q"],
            calls: [
              ["k1", "k2"],
              ["k1", "k2"],
              ["k1", "k2"],
              ["q"],
              ["k2", "q"],
            ],
          });
        }),
      ),
    ));

  test("R3g rows held at every final read end the page at its time limit after a final read", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const events: Array<string> = [];
          let bodyRead = false;
          let calls = 0;
          const check: FenceCheck = (rows) =>
            Effect.gen(function* () {
              calls++;
              const final = bodyRead;
              bodyRead = false;
              events.push(final ? "final" : "batch");
              if (calls === 5) yield* TestClock.adjust(10_000);
              return rows.map((): Verdict => (final ? "held" : "eligible"));
            });
          const { mirror } = yield* fencedAt(`${dir}/m`, check);
          for (let id = 1; id <= 15; id++) yield* mirror.put(row(String(id)));
          const during = aroundBody(mirror, (_, read) =>
            Effect.tap(
              read,
              Effect.sync(() => {
                bodyRead = true;
                events.push("body");
              }),
            ),
          );
          const page = yield* search({ query: "zebra", accounts: [{ account: "a", mirror: during, scopes }], rows: 1, timeMs: 250 });
          expect({ hits: page.hits.length, calls, after: afterOf(page), last: events.at(-1) }).toEqual({ hits: 0, calls: 5, after: [2], last: "final" });
        }),
      ),
    ));

  test("R3h a row held after its body read is not delivered", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          let held = false;
          const { check, calls } = counted(() => (held ? "held" : "eligible"));
          const { mirror } = yield* fencedAt(`${dir}/m`, check);
          yield* mirror.put(row("k"));
          yield* mirror.verified({ scope: "granted", entity: "granted", start: 0, end: 10, fenceEpoch: 0, kind: "searchable", members: [] });
          const during = aroundBody(mirror, (_, read) =>
            Effect.tap(
              read,
              Effect.sync(() => {
                held = true;
              }),
            ),
          );
          const page = yield* search({ query: "zebra", accounts: [{ account: "a", scopes, mirror: during }], interval: { start: 0, end: 10 } });
          expect({ hits: page.hits.length, exhausted: page.exhausted, negative: page.negative, calls }).toEqual({ hits: 0, exhausted: true, negative: false, calls: [["granted"], ["k"], ["k"], ["k"], ["granted"]] });
        }),
      ),
    ));

  test("R3l a spent page drops the held row and returns its bytes", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const calls: Array<ReadonlyArray<string>> = [];
          const check: FenceCheck = (rows) =>
            Effect.gen(function* () {
              calls.push(rows.map((one) => nameOf(one)));
              if (calls.length === 2) yield* TestClock.adjust(10_000);
              return rows.map((one): Verdict => (calls.length > 1 && nameOf(one) === "k" ? "held" : "eligible"));
            });
          const { mirror } = yield* fencedAt(`${dir}/m`, check);
          for (const id of ["k", "q"]) yield* mirror.put(sized(id, 606));
          const exit = yield* Effect.exit(search({ query: "zebra", accounts: [{ account: "a", scopes, mirror }], responseBytes: 1_000, timeMs: 250 }));
          const page = Exit.isSuccess(exit) ? exit.value : undefined;
          expect(failed(exit)).toBeUndefined();
          expect({ hits: page?.hits.length, after: page === undefined ? null : afterOf(page), uncertain: page === undefined ? null : tokenOf(page)?.uncertain, calls: calls.length, second: calls[1] }).toEqual({
            hits: 0,
            after: [1],
            uncertain: true,
            calls: 2,
            second: ["k", "q"],
          });
        }),
      ),
    ));

  test("R3m a row whose snippet cannot fit and turns stale gives the page of a withheld row", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          let early = false;
          const { check } = counted((_, call) => (early || call > 1 ? "stale" : "eligible"));
          const { mirror } = yield* fencedAt(`${dir}/m`, check);
          yield* mirror.put(row("k", "needle Café tail"));
          const run = Effect.map(Effect.exit(search({ query: "Café", snippetBytes: 5, accounts: [{ account: "a", scopes, mirror }] })), (exit) =>
            Exit.isSuccess(exit) ? { hits: exit.value.hits.length, exhausted: exit.value.exhausted, negative: exit.value.negative } : failed(exit),
          );
          const late = yield* run;
          early = true;
          const again = yield* run;
          expect([late, again]).toEqual([
            { hits: 0, exhausted: true, negative: false },
            { hits: 0, exhausted: true, negative: false },
          ]);
        }),
      ),
    ));
});

describe("late changes over a journal", () => {
  const blocked = (bytes: number, withdraw: boolean) => (dir: string) =>
    runMirror(
      withJournal(
        `${dir}/j`,
        (journal) =>
          Effect.gen(function* () {
            const claim = yield* claimOf(journal);
            const { mirror } = yield* fencedAt(`${dir}/m`, ledger(journal));
            yield* mirror.put(sized("q", 606));
            yield* mirror.put(sized("k", 606));
            const first = once();
            const during = aroundBody(mirror, (_, read) => Effect.tap(read, first(Effect.andThen(withdraw ? Effect.orDie(mirror.invalidate("message", "k")) : Effect.void, marked(journal, claim)))));
            const request = { query: "zebra", accounts: [{ account: "a", mirror: during, scopes }], bytes, responseBytes: 1_000 };
            const late = yield* search(request);
            const again = yield* search(request);
            return [late, again].map((page) => ({ hits: ids(page), exhausted: page.exhausted, size: sizeOf(page) }));
          }),
        fresh,
      ),
    );

  for (const bytes of [1_212, 606])
    for (const withdraw of [true, false])
      test(`R3n a blocker whose marker commits leaves the page, bytes ${bytes}, ${withdraw ? "withdrawn" : "left in the store"}`, () =>
        scratch(async (dir) => {
          expect(await blocked(bytes, withdraw)(dir)).toEqual([
            { hits: ["q"], exhausted: true, size: 882 },
            { hits: ["q"], exhausted: true, size: 882 },
          ]);
        }));

  for (const responseBytes of [1_300, 3_000])
    test(`R3o a hit whose marker commits gives its room to the next account, response ${responseBytes}`, () =>
      scratch((dir) =>
        runMirror(
          withJournal(
            `${dir}/j`,
            (journal) =>
              Effect.gen(function* () {
                const claim = yield* claimOf(journal);
                const check = ledger(journal);
                const a = (yield* fencedAt(`${dir}/a`, check, "a")).mirror;
                const b = (yield* fencedAt(`${dir}/b`, check, "b")).mirror;
                yield* a.put(sized("k", 500));
                yield* a.put(sized("q", 606));
                yield* b.put(sized("r", 5));
                const first = once();
                const during = aroundBody(a, (_, read) => Effect.tap(read, first(marked(journal, claim))));
                const request = {
                  query: "zebra",
                  bytes: 611,
                  responseBytes,
                  accounts: [
                    { account: "a", mirror: during, scopes },
                    { account: "b", mirror: b, scopes },
                  ],
                };
                const pages = [yield* search(request), yield* search(request)];
                expect(pages.map((page) => ({ hits: ids(page), exhausted: page.exhausted, size: sizeOf(page) }))).toEqual([
                  { hits: ["q", "r"], exhausted: true, size: 1_077 },
                  { hits: ["q", "r"], exhausted: true, size: 1_077 },
                ]);
              }),
            fresh,
          ),
        ),
      ));

  const heldWrite = (journal: Journal, mirror: Mirror, claim: string) =>
    Effect.gen(function* () {
      const begin = yield* Deferred.make<void>();
      const withdrawn = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          yield* Deferred.await(begin);
          yield* Effect.orDie(mirror.invalidate("message", "k"));
          yield* Deferred.succeed(withdrawn, undefined);
          yield* Deferred.await(release);
          yield* marked(journal, claim);
        }),
      );
      const start = Effect.andThen(Deferred.succeed(begin, undefined), Deferred.await(withdrawn));
      const finish = Effect.andThen(Deferred.succeed(release, undefined), Fiber.join(fiber));
      return { start, finish };
    });

  for (const bytes of [100, 5])
    test(`R3p a write held after its withdrawal and before its marker removes the row, bytes ${bytes}`, () =>
      scratch((dir) =>
        runMirror(
          withJournal(
            `${dir}/j`,
            (journal) =>
              Effect.gen(function* () {
                const claim = yield* claimOf(journal);
                const { mirror } = yield* fencedAt(`${dir}/m`, ledger(journal));
                yield* mirror.put(row("k", "zebra-old!"));
                yield* mirror.put(row("q"));
                const write = yield* heldWrite(journal, mirror, claim);
                const first = once();
                const during = aroundBody(mirror, (candidate, read) => Effect.tap(read, candidate.id === "q" ? first(write.start) : Effect.void));
                const page = yield* search({ query: "zebra", accounts: [{ account: "a", scopes, mirror: during }], bytes });
                const state = yield* journal.stateOf(claim);
                yield* write.finish;
                expect({ hits: ids(page), skipped: page.skipped, state }).toEqual({ hits: ["q"], skipped: [], state: "claimed" });
              }),
            fresh,
          ),
        ),
      ));

  for (const bytes of [100, 5])
    test(`R3v a withdrawal between the journal and the presence statement removes the row, bytes ${bytes}`, () =>
      scratch((dir) =>
        runMirror(
          withJournal(
            `${dir}/j`,
            (journal) =>
              Effect.gen(function* () {
                const claim = yield* claimOf(journal);
                const statements = new Set<"journal" | "presence">();
                let between: Effect.Effect<void> = Effect.void;
                const second = (statement: "journal" | "presence") =>
                  Effect.suspend(() => {
                    const other = statement === "journal" ? "presence" : "journal";
                    const fire = statements.has(other) ? between : Effect.void;
                    statements.add(statement);
                    return fire;
                  });
                const check: FenceCheck = (rows) => Effect.andThen(second("journal"), ledger(journal)(rows));
                const { mirror } = yield* fencedAt(`${dir}/m`, check);
                yield* mirror.put(row("k", "zebra-long"));
                yield* mirror.put(row("q"));
                const write = yield* heldWrite(journal, mirror, claim);
                between = once()(write.start);
                const during: Mirror = {
                  ...aroundBody(mirror, (_, read) =>
                    Effect.tap(
                      read,
                      Effect.sync(() => statements.clear()),
                    ),
                  ),
                  present: (candidates) => Effect.andThen(second("presence"), mirror.present(candidates)),
                };
                const request = { query: "zebra", accounts: [{ account: "a", scopes, mirror: during }], bytes };
                const late = yield* search(request);
                const state = yield* journal.stateOf(claim);
                const again = yield* search(request);
                yield* write.finish;
                expect({ pages: [late, again].map((page) => ({ hits: ids(page), skipped: page.skipped })), state }).toEqual({
                  pages: [
                    { hits: ["q"], skipped: [] },
                    { hits: ["q"], skipped: [] },
                  ],
                  state: "claimed",
                });
              }),
            fresh,
          ),
        ),
      ));

  test("R3q a row stored again during a later body read is read with its new text", () =>
    scratch((dir) =>
      runMirror(
        withJournal(
          `${dir}/j`,
          (journal) =>
            Effect.gen(function* () {
              const { mirror } = yield* fencedAt(`${dir}/m`, ledger(journal));
              yield* mirror.put(row("k", "zebra-old!"));
              yield* mirror.put(row("q"));
              const first = once();
              const during = aroundBody(mirror, (candidate, read) => Effect.tap(read, candidate.id === "q" ? first(Effect.asVoid(Effect.orDie(mirror.put(row("k", "zebra-new!", { revision: 2 }))))) : Effect.void));
              const page = yield* search({ query: "zebra", accounts: [{ account: "a", scopes, mirror: during }], bytes: 100 });
              expect(texts(page)).toEqual(["k=zebra-new!", "q=zebra"]);
            }),
          fresh,
        ),
      ),
    ));

  for (const query of ["ze", "zebra"])
    test(`R3r a row stored again at a new epoch before its body read carries both epochs to the checks, needle ${query}`, () =>
      scratch((dir) =>
        runMirror(
          withJournal(
            `${dir}/j`,
            (journal) =>
              Effect.gen(function* () {
                const claim = yield* claimOf(journal);
                const epochs: Array<string> = [];
                const check: FenceCheck = (rows) =>
                  Effect.gen(function* () {
                    const states = yield* Effect.orDie(journal.fences(rows.map((one) => ({ account: one.account, entity: rowFenceOf(one) }))));
                    epochs.push(...rows.map((one, at) => `${one.fenceEpoch}/${states[at]?.epoch}`));
                    return yield* ledger(journal)(rows);
                  });
                const { mirror } = yield* fencedAt(`${dir}/m`, check);
                yield* mirror.put(row("k", "zebra-old!"));
                const first = once();
                const during = aroundBody(mirror, (_, read) =>
                  Effect.andThen(
                    first(
                      Effect.gen(function* () {
                        yield* Effect.orDie(mirror.invalidate("message", "k"));
                        yield* marked(journal, claim);
                        yield* settled(journal, claim);
                        yield* Effect.orDie(mirror.put(row("k", "zebra-new!", { fenceEpoch: 2 })));
                      }),
                    ),
                    read,
                  ),
                );
                const page = yield* search({ query, accounts: [{ account: "a", scopes, mirror: during }] });
                expect({ hits: texts(page), epochs }).toEqual({ hits: ["k=zebra-new!"], epochs: ["0/0", "0/2", "2/2", "2/2"] });
              }),
            fresh,
          ),
        ),
      ));

  for (const query of ["ze", "zebra"])
    test(`R3s a withdrawal before the body read gives the page of a withheld row, needle ${query}`, () =>
      scratch((dir) =>
        runMirror(
          withJournal(
            `${dir}/j`,
            (journal) =>
              Effect.gen(function* () {
                const claim = yield* claimOf(journal);
                const { mirror } = yield* fencedAt(`${dir}/m`, ledger(journal));
                yield* mirror.put(row("k"));
                yield* mirror.put(row("q"));
                const first = once();
                const during = aroundBody(mirror, (_, read) => Effect.andThen(first(Effect.andThen(Effect.orDie(mirror.invalidate("message", "k")), marked(journal, claim))), read));
                const request = { query, accounts: [{ account: "a", scopes, mirror: during }], rows: 1 };
                const pages = [yield* search(request), yield* search(request)];
                expect(pages.map((page) => ({ hits: ids(page), after: afterOf(page) }))).toEqual([
                  { hits: ["q"], after: [2] },
                  { hits: ["q"], after: [2] },
                ]);
              }),
            fresh,
          ),
        ),
      ));

  for (const query of ["ze", "zebra"])
    test(`R3t a row withdrawn and stored again before its body read is read with its new text, needle ${query}`, () =>
      scratch((dir) =>
        runMirror(
          withJournal(
            `${dir}/j`,
            (journal) =>
              Effect.gen(function* () {
                const claim = yield* claimOf(journal);
                const { mirror } = yield* fencedAt(`${dir}/m`, ledger(journal));
                yield* mirror.put(row("k", "zebra"));
                const first = once();
                const during = aroundBody(mirror, (_, read) =>
                  Effect.andThen(
                    first(
                      Effect.gen(function* () {
                        yield* Effect.orDie(mirror.invalidate("message", "k"));
                        yield* marked(journal, claim);
                        yield* settled(journal, claim);
                        yield* Effect.orDie(mirror.put(row("k", "zebra-new", { revision: 2, readAt: 2, fenceEpoch: 2 })));
                      }),
                    ),
                    read,
                  ),
                );
                const request = { query, accounts: [{ account: "a", scopes, mirror: during }], rows: 10 };
                const pages = [yield* search(request), yield* search(request)];
                expect(pages.map((page) => ({ hits: texts(page), exhausted: page.exhausted }))).toEqual([
                  { hits: ["k=zebra-new"], exhausted: true },
                  { hits: ["k=zebra-new"], exhausted: true },
                ]);
              }),
            fresh,
          ),
        ),
      ));

  test("R3u another key that takes the entry of a withdrawn row is read as a new candidate", () =>
    scratch((dir) =>
      runMirror(
        withJournal(
          `${dir}/j`,
          (journal) =>
            Effect.gen(function* () {
              const claim = yield* claimOf(journal);
              const { mirror, sql } = yield* fencedAt(`${dir}/m`, ledger(journal));
              yield* mirror.put(row("k"));
              const before = yield* sql<{ readonly entry: number }>`SELECT entry FROM entity WHERE id = 'k'`;
              const first = once();
              const during = aroundBody(mirror, (_, read) =>
                Effect.tap(
                  read,
                  first(
                    Effect.gen(function* () {
                      yield* Effect.orDie(mirror.invalidate("message", "k"));
                      yield* marked(journal, claim);
                      yield* Effect.orDie(mirror.put(row("r")));
                    }),
                  ),
                ),
              );
              const request = { query: "zebra", accounts: [{ account: "a", scopes, mirror: during }], rows: 10 };
              const pages = [yield* search(request), yield* search(request)];
              const after = yield* sql<{ readonly entry: number }>`SELECT entry FROM entity WHERE id = 'r'`;
              expect(after).toEqual(before);
              expect(pages.map((page) => ({ hits: ids(page), exhausted: page.exhausted }))).toEqual([
                { hits: ["r"], exhausted: true },
                { hits: ["r"], exhausted: true },
              ]);
            }),
          fresh,
        ),
      ),
    ));

  for (const fill of [true, false])
    test(`R3ab a marker after the journal statement and before the presence statement, ${fill ? "with" : "without"} a fill`, () =>
      scratch((dir) =>
        runMirror(
          withJournal(
            `${dir}/j`,
            (journal) =>
              Effect.gen(function* () {
                const claim = yield* claimOf(journal);
                const check = ledger(journal);
                const a = (yield* fencedAt(`${dir}/a`, check, "a")).mirror;
                const b = (yield* fencedAt(`${dir}/b`, check, "b")).mirror;
                yield* a.put(row("k", "zebra-old"));
                yield* b.put(row("r", "zebra-two"));
                const withdrawal = once();
                const marker = once();
                const duringA: Mirror = {
                  ...a,
                  present: (candidates) =>
                    Effect.andThen(
                      marker(
                        Effect.gen(function* () {
                          yield* marked(journal, claim);
                          yield* settled(journal, claim);
                          if (fill) yield* Effect.orDie(a.put(row("k", "zebra-new", { fenceEpoch: 2 })));
                        }),
                      ),
                      a.present(candidates),
                    ),
                };
                const duringB = aroundBody(b, (_, read) => Effect.tap(read, withdrawal(Effect.orDie(a.invalidate("message", "k")))));
                const request = {
                  query: "zebra",
                  accounts: [
                    { account: "a", mirror: duringA, scopes },
                    { account: "b", mirror: duringB, scopes },
                  ],
                };
                const pages = [yield* search(request), yield* search(request)].map((page) => page.hits.map((hit) => `${hit.account}:${hit.snippet.text}`));
                expect(pages).toEqual(fill ? [["a:zebra-new", "b:zebra-two"], ["a:zebra-new", "b:zebra-two"]] : [["b:zebra-two"], ["b:zebra-two"]]);
              }),
            fresh,
          ),
        ),
      ));
});

describe("late changes without a journal", () => {
  test("a row with a maximum age of 5,000 ms is given until 4,999 ms, and a page that already left keeps it", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* fencedAt(`${dir}/m`, (rows) => Effect.succeed(rows.map((): Verdict => "eligible")));
          yield* mirror.put(row("k", "zebra", { retention: cache(5_000) }));
          const found = Effect.all([Effect.map(mirror.get("message", "k"), (held) => held?.body), search({ query: "zebra", accounts: [{ account: "a", mirror, scopes }] })]);
          yield* TestClock.setTime(4_999);
          const [last, page] = yield* found;
          yield* TestClock.setTime(5_000);
          const [gone, later] = yield* found;
          expect({ last, page: ids(page), gone, later: ids(later) }).toEqual({ last: "zebra", page: ["k"], gone: undefined, later: [] });
        }),
      ),
    ));

  for (const moment of ["batch", "body", "presence", "final"] as const)
    test(`R3w an age that ends ${moment === "batch" ? "in the batch check" : moment === "body" ? "before the body read" : moment === "presence" ? "before the presence statement" : "inside the final check"} gives the page of a withheld row`, () =>
      scratch((dir) =>
        runMirror(
          Effect.gen(function* () {
            let calls = 0;
            const ticking: FenceCheck = (rows) =>
              Effect.gen(function* () {
                calls++;
                if ((calls === 1 && moment === "batch") || (calls === 2 && moment === "final")) yield* TestClock.adjust(5);
                return rows.map((): Verdict => "eligible");
              });
            const { mirror } = yield* fencedAt(`${dir}/m`, ticking);
            yield* TestClock.adjust(1);
            yield* mirror.put(row("k", "zebra-long", { retention: cache(2) }));
            yield* mirror.put(row("q"));
            const aged = once();
            const during: Mirror = {
              ...aroundBody(mirror, (candidate, read) => Effect.andThen(moment === "body" && candidate.id === "k" ? aged(TestClock.adjust(5)) : Effect.void, read)),
              present: (candidates) => Effect.andThen(moment === "presence" ? aged(TestClock.adjust(5)) : Effect.void, mirror.present(candidates)),
            };
            const request = { query: "zebra", accounts: [{ account: "a", mirror: during, scopes }], rows: 1, bytes: moment === "presence" ? 5 : 100 };
            const pages = [yield* search(request), yield* search(request)];
            expect(pages.map((page) => ({ hits: ids(page), skipped: page.skipped, after: afterOf(page) }))).toEqual([
              { hits: ["q"], skipped: [], after: [2] },
              { hits: ["q"], skipped: [], after: [2] },
            ]);
          }),
        ),
      ));

  test("R3x a spent page cancels the refusal of a failed blocker and moves past it", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          let revision = 1;
          const { mirror } = yield* fencedAt(`${dir}/m`, (rows) => Effect.succeed(rows.map((): Verdict => "eligible")));
          const text = "Café";
          yield* TestClock.adjust(1);
          yield* mirror.put(row("k", text));
          const during = aroundBody(mirror, (_, read) =>
            Effect.tap(
              read,
              Effect.gen(function* () {
                yield* TestClock.adjust(10);
                revision++;
                yield* Effect.orDie(mirror.put(row("k", text, { revision })));
              }),
            ),
          );
          const request = { query: text, accounts: [{ account: "a", mirror: during, scopes }], snippetBytes: 5, timeMs: 5 };
          const first = yield* search(request);
          const next = yield* search({ ...request, cursor: first.cursor ?? "" });
          expect({ hits: first.hits.length, after: afterOf(first), uncertain: tokenOf(first)?.uncertain, exhausted: next.exhausted, negative: next.negative }).toEqual({
            hits: 0,
            after: [1],
            uncertain: true,
            exhausted: true,
            negative: false,
          });
        }),
      ),
    ));

  for (const prior of ["found", "uncertain", "neither"] as const)
    test(`R3y a resumed page whose inspected row turns held after a first page with ${prior}`, () =>
      scratch((dir) =>
        runMirror(
          Effect.gen(function* () {
            let initial = true;
            let late = true;
            const { mirror } = yield* fencedAt(`${dir}/m`, (rows) => Effect.succeed(rows.map((one): Verdict => (!initial && !late && nameOf(one) === "k" ? "held" : "eligible"))));
            yield* mirror.verified({ scope: "granted", entity: "granted", start: 0, end: 10, fenceEpoch: 0, kind: "searchable", members: [] });
            yield* mirror.put(row("p", prior === "found" ? "zebra" : prior === "uncertain" ? "oversize" : "other"));
            yield* mirror.put(row("k", "other"));
            yield* mirror.put(row("q", "zebra"));
            const during = aroundBody(mirror, (candidate, read) =>
              Effect.tap(
                read,
                Effect.sync(() => {
                  if (candidate.id === "k") late = false;
                }),
              ),
            );
            const request = { query: "ze", accounts: [{ account: "a", mirror: during, scopes }], rows: 1, bytes: 5, interval: { start: 0, end: 10 } };
            const first = yield* search(request);
            initial = false;
            const second = yield* search({ ...request, rows: 2, cursor: first.cursor ?? "" });
            const again = yield* search({ ...request, rows: 2, cursor: first.cursor ?? "" });
            const last = second.cursor === null ? second : yield* search({ ...request, cursor: second.cursor });
            expect([second, again].map((page) => ({ hits: ids(page), exhausted: page.exhausted }))).toEqual([
              { hits: ["q"], exhausted: true },
              { hits: ["q"], exhausted: true },
            ]);
            expect(last.negative).toBe(false);
          }),
        ),
      ));

  for (const [label, after, body] of [
    ["before its body read with the same body", false, "zebra-old"],
    ["before its body read with another body", false, "zebra-new"],
    ["after its body read with the same body", true, "zebra-old"],
    ["after its body read with another body", true, "zebra-new"],
  ] as const)
    test(`R3aa a row withdrawn and stored again with the same entry ${label}`, () =>
      scratch((dir) =>
        runMirror(
          Effect.gen(function* () {
            const kind = "conversation";
            const at = (id: string, text: string) => row(id, text, { kind, scope: kind, readAt: 10, revision: 10 });
            const { mirror, sql } = yield* fencedAt(`${dir}/m`, (rows) => Effect.succeed(rows.map((): Verdict => "eligible")));
            yield* TestClock.adjust(20);
            yield* mirror.put(at("q", "zebra-two"));
            yield* mirror.put(at("k", "zebra-old"));
            const fields = sql`SELECT entry, kind, id, revision, read_at, body_bytes, fence_epoch FROM entity WHERE id = 'k'`;
            const before = yield* fields;
            const first = once();
            const change = first(Effect.orDie(Effect.andThen(mirror.invalidate(kind, "k"), mirror.put(at("k", body)))));
            const during = aroundBody(mirror, (candidate, read) => (candidate.id !== "k" ? read : after ? Effect.tap(read, change) : Effect.andThen(change, read)));
            const request = { query: "zebra", accounts: [{ account: "a", mirror: during, scopes: [kind] }] };
            const pages = [yield* search(request), yield* search(request)];
            expect(yield* fields).toEqual(before);
            expect(pages.map((page) => ({ hits: texts(page), exhausted: page.exhausted }))).toEqual([
              { hits: ["q=zebra-two", `k=${body}`], exhausted: true },
              { hits: ["q=zebra-two", `k=${body}`], exhausted: true },
            ]);
          }),
        ),
      ));

  for (const refresh of [true, false])
    test(`R3ac a ${refresh ? "refresh of the equal revision" : "conflict mark"} after the body read gives the stored state`, () =>
      scratch((dir) =>
        runMirror(
          Effect.gen(function* () {
            const kind = "conversation";
            const at = (id: string, text: string, readAt = 10, author: { readonly id: string; readonly name: string } | null = null) => row(id, text, { kind, scope: kind, readAt, revision: 10, attribution: { author } });
            const { mirror } = yield* fencedAt(`${dir}/m`, (rows) => Effect.succeed(rows.map((): Verdict => "eligible")));
            yield* TestClock.adjust(20);
            yield* mirror.put(at("q", "zebra-two"));
            yield* mirror.put(at("k", "zebra-old"));
            const first = once();
            const change = first(Effect.asVoid(Effect.orDie(refresh ? mirror.put(at("k", "zebra-old", 12, { id: "u1", name: "Ann" })) : mirror.put(at("k", "zebra-xxx")))));
            const during = aroundBody(mirror, (candidate, read) => (candidate.id === "k" ? Effect.tap(read, change) : read));
            const request = { query: "zebra", accounts: [{ account: "a", mirror: during, scopes: [kind] }] };
            const view = (page: SearchPage) => page.hits.map((hit) => `${hit.id}=${hit.snippet.text}@${hit.readAt}/${hit.attribution.author?.name ?? "-"}`);
            const pages = [view(yield* search(request)), view(yield* search(request))];
            const expected = refresh ? ["q=zebra-two@10/-", "k=zebra-old@12/Ann"] : ["q=zebra-two@10/-", "k=zebra-old@10/-"];
            expect(pages).toEqual([expected, expected]);
          }),
        ),
      ));

  const queuedAge = (stall: number, bytes: number, jump: number) => (dir: string) =>
    runMirror(
      withJournal(
        `${dir}/j`,
        (journal) =>
          Effect.gen(function* () {
            const clock = yield* Clock.Clock;
            const { mirror } = yield* fencedAt(`${dir}/m`, ledger(journal));
            yield* mirror.put(row("k", "zebra-long", { retention: cache(3) }));
            yield* mirror.put(row("q", "zebra", { retention: cache(30_000) }));
            const first = once();
            const during: Mirror = {
              ...mirror,
              present: (candidates) =>
                Effect.gen(function* () {
                  let held: Effect.Effect<ReadonlyArray<boolean>, SqlError.SqlError> = mirror.present(candidates);
                  yield* first(
                    Effect.orDie(Effect.gen(function* () {
                      if (jump > 0) {
                        let ticks = 0;
                        const jumping: Clock.Clock = {
                          ...clock,
                          currentTimeMillis: Effect.suspend(() => (++ticks === 1 ? Effect.andThen(TestClock.adjust(jump), clock.currentTimeMillis) : clock.currentTimeMillis)),
                        };
                        held = mirror.present(candidates).pipe(Effect.provideService(Clock.Clock, jumping));
                        return;
                      }
                      const locked = yield* Deferred.make<void>();
                      const release = yield* Deferred.make<void>();
                      let ticks = 0;
                      const writerClock: Clock.Clock = {
                        ...clock,
                        currentTimeMillis: Effect.gen(function* () {
                          const now = clock.currentTimeMillisUnsafe();
                          if (++ticks === 2) {
                            yield* Deferred.succeed(locked, undefined);
                            yield* Deferred.await(release);
                          }
                          return now;
                        }),
                      };
                      const writer = yield* Effect.forkChild(Effect.orDie(mirror.put(row("other", "other", { retention: cache(30_000) }))).pipe(Effect.provideService(Clock.Clock, writerClock)));
                      yield* Deferred.await(locked);
                      const reader = yield* Effect.forkChild(mirror.present(candidates));
                      for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
                      yield* TestClock.adjust(stall);
                      yield* Deferred.succeed(release, undefined);
                      yield* Fiber.join(writer);
                      const answered = yield* Fiber.join(reader);
                      held = Effect.succeed(answered);
                    })),
                  );
                  return yield* held;
                }),
            };
            const request = { accounts: [{ account: "a", scopes, mirror: during }], query: "zebra", timeMs: 250, bytes, rows: 1 };
            const view = (page: SearchPage) => ({ hits: ids(page), skipped: page.skipped.map((skip) => skip.id) });
            return [view(yield* search(request)), view(yield* search(request))];
          }),
        fresh,
      ),
    );

  for (const bytes of [100, 5]) {
    test(`R3ad an age that ends while the presence statement waits for the store, bytes ${bytes}`, () =>
      scratch(async (dir) => {
        expect(await queuedAge(5, bytes, 0)(dir)).toEqual([
          { hits: ["q"], skipped: [] },
          { hits: ["q"], skipped: [] },
        ]);
      }));
    test(`R3ad control without a wait, bytes ${bytes}`, () =>
      scratch(async (dir) => {
        const page = bytes === 100 ? { hits: ["k"], skipped: [] } : { hits: [], skipped: ["k"] };
        expect(await queuedAge(0, bytes, 0)(dir)).toEqual([page, page]);
      }));
    test(`R3ad an age that ends between the presence statement and its clock read, bytes ${bytes}`, () =>
      scratch(async (dir) => {
        expect(await queuedAge(0, bytes, 5)(dir)).toEqual([
          { hits: ["q"], skipped: [] },
          { hits: ["q"], skipped: [] },
        ]);
      }));
  }
});

describe("seeded changes", () => {
  type Kind = "stale" | "withdraw" | "replace" | "resize" | "expire" | "restore" | "rebody" | "refresh" | "conflict";
  type Hook = "check" | "body-before" | "body-after" | "present";
  const kinds: ReadonlyArray<Kind> = ["stale", "withdraw", "replace", "resize", "expire", "restore", "rebody", "refresh", "conflict"];
  const hooks: ReadonlyArray<Hook> = ["check", "body-before", "body-after", "present"];
  const sizes = [5, 6, 60, 200, 500, 606];

  const scenario = (seed: number) => {
    let state = Math.imul(seed, 2654435761) >>> 0;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const pick = <A>(values: ReadonlyArray<A>): A => {
      const value = values[Math.floor(next() * values.length)];
      if (value === undefined) throw new Error("The scenario picked from no values.");
      return value;
    };
    const accounts = Array.from({ length: pick([1, 1, 2]) }, (_, index) => {
      const name = index === 0 ? "a" : "b";
      return { name, rows: Array.from({ length: pick([1, 2, 3, 4]) }, (__, at) => ({ id: `${name}${at}`, size: pick(sizes) })) };
    });
    const target = pick(accounts);
    return {
      accounts,
      target: target.name,
      row: pick(target.rows),
      kind: pick(kinds),
      hook: pick(hooks),
      nth: pick([1, 1, 2, 2, 3, 4]),
      request: { rows: pick([1, 2, 3, 200]), bytes: pick([5, 100, 606, 611, 1_212, 100_000]), responseBytes: pick([1_000, 1_300, 3_000]), query: pick(["zebra", "ze"]) },
    };
  };

  const viewOf = (exit: Exit.Exit<SearchPage, unknown>) => (Exit.isSuccess(exit) ? [exit.value.hits, exit.value.skipped, exit.value.exhausted] : [failed(exit)]);

  const outcome = (seed: number) =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const plan = scenario(seed);
          const stale = new Set<string>();
          let armed = true;
          let seen = 0;
          yield* TestClock.adjust(1);
          const text = (size: number, fill = "x") => `zebra${fill.repeat(size - 5)}`;
          const at = (id: string, body: string, readAt: number, revision: number, overrides: Partial<Observation> = {}) => row(id, body, { readAt, revision, ...overrides });
          const mirrors = new Map<string, Mirror>();
          const change = Effect.gen(function* () {
            const mirror = mirrors.get(plan.target);
            if (mirror === undefined) return;
            const { id, size } = plan.row;
            if (plan.kind === "stale") stale.add(`${plan.target}:${id}`);
            if (plan.kind === "withdraw") yield* mirror.invalidate("message", id);
            if (plan.kind === "replace") yield* mirror.put(at(id, `zebra-new${"y".repeat(Math.max(0, size - 9))}`, 2, 2));
            if (plan.kind === "resize") yield* mirror.put(at(id, text(size === 606 ? 5 : 606), 2, 2));
            if (plan.kind === "expire") yield* TestClock.adjust(5);
            if (plan.kind === "refresh") yield* mirror.put(at(id, text(size), 2, 1, { attribution: { author: { id: "u1", name: "Ann" } } }));
            if (plan.kind === "conflict") yield* mirror.put(at(id, text(size, "c"), 1, 1));
            if (plan.kind === "restore" || plan.kind === "rebody") {
              yield* mirror.invalidate("message", id);
              yield* mirror.put(at(id, plan.kind === "restore" ? text(size) : text(size, "w"), 1, 1));
            }
          }).pipe(Effect.orDie);
          const reached = (hook: Hook, account: string) =>
            Effect.suspend(() => {
              if (!armed || hook !== plan.hook || (hook === "present" && account !== plan.target)) return Effect.void;
              seen += 1;
              if (seen !== plan.nth) return Effect.void;
              armed = false;
              return change;
            });
          const check: FenceCheck = (rows) => Effect.andThen(reached("check", plan.target), Effect.sync(() => rows.map((one): Verdict => (stale.has(`${one.account}:${nameOf(one)}`) ? "stale" : "eligible"))));
          const targets: Array<AccountSearch> = [];
          for (const account of plan.accounts) {
            const { mirror } = yield* fencedAt(`${dir}/${account.name}`, check, account.name);
            mirrors.set(account.name, mirror);
            for (const one of account.rows) yield* mirror.put(at(one.id, text(one.size), 1, 1, { retention: cache(plan.kind === "expire" && one.id === plan.row.id ? 3 : 1_000_000) }));
            targets.push({
              account: account.name,
              scopes,
              mirror: {
                ...aroundBody(mirror, (_, read) => Effect.andThen(reached("body-before", account.name), Effect.tap(read, reached("body-after", account.name)))),
                present: (candidates) => Effect.andThen(reached("present", account.name), mirror.present(candidates)),
              },
            });
          }
          const request: SearchRequest = { ...plan.request, accounts: targets };
          const late = viewOf(yield* Effect.exit(search(request)));
          const fired = !armed;
          armed = false;
          if (!fired) yield* change;
          const again = viewOf(yield* Effect.exit(search(request)));
          return { plan, late, again, fired };
        }),
      ),
    );

  test("R3z 300 seeded late changes give the page of the same request after them", async () => {
    const differing: Array<number> = [];
    const fired = new Set<Kind>();
    let twoAccounts = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const { plan, late, again, fired: changed } = await outcome(seed);
      if (!changed) continue;
      fired.add(plan.kind);
      if (plan.accounts.length === 2) twoAccounts += 1;
      if (plan.hook === "present" && plan.kind === "stale") continue;
      if (JSON.stringify(late) !== JSON.stringify(again)) differing.push(seed);
    }
    expect(differing).toEqual([]);
    expect([...fired].toSorted()).toEqual([...kinds].toSorted());
    expect(twoAccounts).toBeGreaterThan(0);
  }, 600_000);
});

describe("reconcile at open", () => {
  test("R4a stale rows leave the store before the index rebuild", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const file = `${dir}/m`;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror, sql } = yield* mirrorAt(file, "fresh");
              yield* mirror.put(row("S", "Stoken"));
              yield* mirror.put(row("E", "Etoken"));
              yield* mirror.put(observation("L", "Ltoken"));
              yield* mirror.remove("message", "T", "granted", 5);
              yield* sql`UPDATE search_generation SET data = 'old'`;
            }),
          );
          const points: Array<number> = [];
          const { mirror, sql } = yield* mirrorAt(file, "retained", mirrorMigrations, {
            fence: { account: "a", check: (rows) => Effect.andThen(Effect.yieldNow, Effect.succeed(rows.map((one): Verdict => (nameOf(one) === "S" ? "stale" : "eligible")))) },
            atCommitPoint: () =>
              Effect.gen(function* () {
                const client = yield* SqlClient.SqlClient;
                points.push((yield* client`SELECT 1 FROM entity WHERE id = 'S'`).length);
              }),
          });
          yield* mirror.settled;
          const remaining = (yield* sql<{ readonly id: string }>`SELECT id FROM entity ORDER BY id`).map((one) => one.id);
          const postings = yield* sql`SELECT entry FROM search_text_a WHERE text = 'Stoken' UNION ALL SELECT entry FROM search_text_b WHERE text = 'Stoken'`;
          expect(points.length).toBeGreaterThan(0);
          expect({ points: new Set(points), remaining, postings: postings.length }).toEqual({ points: new Set([0]), remaining: ["E", "L", "T"], postings: 0 });
        }),
      ),
    ));

  test("R4b a check that dies fails the open and keeps the row for the next open", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const file = `${dir}/m`;
          yield* Effect.scoped(Effect.flatMap(mirrorAt(file, "fresh"), ({ mirror }) => mirror.put(row("S"))));
          const exit = yield* Effect.exit(Effect.scoped(mirrorAt(file, "retained", mirrorMigrations, { fence: { account: "a", check: () => Effect.die(new Error("stop")) } })));
          const kept = yield* Effect.scoped(Effect.flatMap(mirrorAt(file, "retained"), ({ sql }) => sql`SELECT 1 FROM entity WHERE id = 'S'`));
          const { sql } = yield* mirrorAt(file, "retained", mirrorMigrations, { fence: { account: "a", check: (rows) => Effect.succeed(rows.map((): Verdict => "stale")) } });
          const gone = yield* sql`SELECT 1 FROM entity WHERE id = 'S'`;
          expect({ failed: Exit.isFailure(exit), kept: kept.length, gone: gone.length }).toEqual({ failed: true, kept: 1, gone: 0 });
        }),
      ),
    ));

  test("R5 invalidate and reconcile leave log rows and tombstones", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const file = `${dir}/m`;
          const stale: FenceCheck = (rows) => Effect.succeed(rows.map((): Verdict => "stale"));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror } = yield* mirrorAt(file, "fresh", mirrorMigrations, { fence: { account: "a", check: stale } });
              yield* mirror.put(observation("L", "zebra"));
              yield* mirror.remove("message", "T", "granted", 5);
              yield* mirror.invalidate("message", "L");
              yield* mirror.invalidate("message", "T");
            }),
          );
          const { sql, mirror } = yield* mirrorAt(file, "retained", mirrorMigrations, { fence: { account: "a", check: stale } });
          const remaining = (yield* sql<{ readonly id: string }>`SELECT id FROM entity ORDER BY id`).map((one) => one.id);
          const page = yield* search({ query: "zebra", accounts: [{ account: "a", scopes, mirror }] });
          expect({ remaining, hits: ids(page), got: (yield* mirror.get("message", "L"))?.body }).toEqual({ remaining: ["L", "T"], hits: ["L"], got: "zebra" });
        }),
      ),
    ));
});

describe("migration and indexed text", () => {
  test("R6 a store at 0003 keeps its rows, hits and coverage under every later migration, each range with its scope as entity and as membership, which proves no negative", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const file = `${dir}/m`;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const sql = yield* open({ path: file, key: keyOf(5), identity: "account", generation: "fresh", migrations: before(mirrorMigrations, "0004_fence_epoch") });
              yield* sql`INSERT INTO coverage (scope, start, end, verified_at) VALUES ('granted', 0, 10, 5)`;
              yield* sql`INSERT INTO entity (kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision) VALUES ('message', 'C', 'granted', 'cache', 10000, 1, '{"author":null}', 'zebra', 5, 1)`;
              yield* sql`INSERT INTO entity (kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision) VALUES ('message', 'L', 'granted', 'log', NULL, 1, '{"author":null}', 'zebra log', 9, 1)`;
            }),
          );
          yield* Effect.scoped(Effect.flatMap(mirrorAt(file, "retained"), ({ sql }) => sql`UPDATE search_generation SET data = 'old'`));
          const { sql, mirror } = yield* mirrorAt(file, "retained");
          expect(yield* mirror.settled).toBe("rebuilt");
          const rows = yield* sql`SELECT id, body, fence_epoch, text, stamp FROM entity ORDER BY id`;
          const hits = yield* Effect.forEach(["zebra", "ze"], (query) => Effect.map(search({ query, accounts: [{ account: "a", scopes, mirror }] }), ids));
          const coverage = yield* sql`SELECT fence_epoch, entity, kind FROM coverage`;
          expect({ rows, hits, covers: yield* mirror.covers("granted", 0, 10), coverage }).toEqual({
            rows: [
              { id: "C", body: "zebra", fence_epoch: null, text: null, stamp: null },
              { id: "L", body: "zebra log", fence_epoch: null, text: null, stamp: null },
            ],
            hits: [
              ["C", "L"],
              ["C", "L"],
            ],
            covers: false,
            coverage: [{ fence_epoch: null, entity: "granted", kind: "membership" }],
          });
        }),
      ),
    ));

  test("R7 a row with empty text indexes nothing before and after a rebuild", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const file = `${dir}/m`;
          const observed = (mirror: Mirror, sql: SqlClient.SqlClient) =>
            Effect.gen(function* () {
              const { slot } = yield* mirror.active;
              const hits = (query: string) => Effect.map(search({ query, accounts: [{ account: "a", scopes, mirror }] }), (page) => page.hits.length);
              const postings = yield* sql.unsafe(`SELECT rowid FROM search_${slot} WHERE search_${slot} MATCH 'zebra'`);
              const counts = yield* sql.unsafe(`SELECT (SELECT count(*) FROM search_text_${slot}) AS texts, (SELECT count(*) FROM entity WHERE removed_at IS NULL) AS live`);
              return { zebra: yield* hits("zebra"), ze: yield* hits("ze"), postings: postings.length, counts };
            });
          const expected = { zebra: 0, ze: 0, postings: 0, counts: [{ texts: 1, live: 1 }] };
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror, sql } = yield* mirrorAt(file, "fresh");
              yield* mirror.put({ ...row("k"), text: "" });
              expect(yield* observed(mirror, sql)).toEqual(expected);
              yield* sql`UPDATE search_generation SET data = 'old'`;
            }),
          );
          const { mirror, sql } = yield* mirrorAt(file, "retained");
          expect(yield* mirror.settled).toBe("rebuilt");
          expect(yield* observed(mirror, sql)).toEqual(expected);
        }),
      ),
    ));

  test("R8 each written state gets its own stamp and a row without one is served", () =>
    scratch((dir) =>
      runMirror(
        Effect.gen(function* () {
          const kind = "conversation";
          const at = (body: string, readAt: number, revision = 10) => row("k", body, { kind, scope: kind, readAt, revision });
          const { mirror, sql } = yield* fencedAt(`${dir}/m`, (rows) => Effect.succeed(rows.map((): Verdict => "eligible")));
          yield* TestClock.adjust(20);
          const stamp = Effect.map(sql<{ readonly stamp: number | null }>`SELECT stamp FROM entity WHERE id = 'k'`, (rows) => rows[0]?.stamp);
          const written: Array<string> = [];
          const stamps: Array<number | null | undefined> = [];
          for (const write of [mirror.put(at("zebra-old", 10)), mirror.put(at("zebra-old", 12)), mirror.put(at("zebra-xxx", 12)), mirror.put(at("zebra-new", 12, 11))]) {
            written.push(yield* write);
            stamps.push(yield* stamp);
          }
          yield* mirror.invalidate(kind, "k");
          written.push(yield* mirror.put(at("zebra-new", 12, 11)));
          stamps.push(yield* stamp);
          expect(written).toEqual(["stored", "unchanged", "conflict", "stored", "stored"]);
          expect(stamps.every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)).toBe(true);
          expect(new Set(stamps).size).toBe(5);
          yield* sql`UPDATE entity SET stamp = NULL`;
          const page = yield* search({ query: "zebra", accounts: [{ account: "a", mirror, scopes: [kind] }] });
          expect({ hits: ids(page), exhausted: page.exhausted }).toEqual({ hits: ["k"], exhausted: true });
        }),
      ),
    ));
});
