import { describe, expect, test } from "bun:test";
import { copyFile } from "node:fs/promises";
import path from "node:path";
import { Clock, Deferred, Duration, Effect, Exit, Fiber } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Carrier } from "./carrier.ts";
import { type AtCommitPoint, batchRows, largeDeletion } from "./generation.ts";
import { type Mirror, type MirrorOptions, mirrorMigrations, openMirror } from "./mirror.ts";
import { search } from "./search.ts";
import { searchChecked } from "./snapshot.ts";
import { batch, change } from "./test/changelog-support.ts";
import { cache, columnsWith, mirrorAt, observation, runMirror, unicode } from "./test/mirror-support.ts";
import { storeWorker } from "./store-thread.ts";
import type { Request } from "./store-worker.ts";
import { carrier, keyOf, scratch } from "./test/support.ts";
import { Unicode, type UnicodeService } from "./unicode.ts";

const secret = "\u{F0001}\u{F0002}\u{F0003}";
const later = "\u{F0011}\u{F0012}\u{F0013}";

const newer: UnicodeService = { ...unicode, info: { ...unicode.info, versions: { ...unicode.info.versions, data: "99.0" } } };

const [leaving, staying] = [700, 520];

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, at) => `${prefix}${at}`);

const goes = names("gone", leaving);
const stays = names("stay", staying);

const saidAll = (mirror: Mirror) =>
  Effect.forEach([goes.map((id) => change(`harbour ${secret} ${id}`, { id })), stays.map((id) => change(`harbour note ${id}`, { id }))], (changes) => mirror.commit(batch(changes)));

const removedAll = (mirror: Mirror, ids: ReadonlyArray<string>) => mirror.commit(batch(ids.map((id) => change(null, { id, at: 5 }))));

const found = (mirror: Mirror, query: string) =>
  Effect.map(search({ query, rows: 5_000, bytes: 8_388_608, responseBytes: 8_388_608, accounts: [{ account: "a", scopes: ["granted"], mirror }] }), ({ hits, progress: [entry] }) =>
    entry?.state === "unavailable" ? entry.reason : hits.map(({ id }) => id).toSorted(),
  );

const sound = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const lines = yield* sql<Record<string, string>>`PRAGMA integrity_check`;
    yield* searchChecked(sql);
    return lines.flatMap((line) => Object.values(line));
  });

const careful = (sql: SqlClient.SqlClient) =>
  Effect.map(Effect.all((["a", "b"] as const).map((slot) => sql<{ readonly v: number }>`SELECT v FROM ${sql(`search_${slot}_config`)} WHERE k = 'secure-delete'`)), (settings) => settings.flat().every(({ v }) => v === 1));

const template = async (directory: string) => {
  const file = path.join(directory, "template.db");
  await runMirror(Effect.scoped(Effect.flatMap(mirrorAt(file, "fresh"), ({ mirror, sql }) => Effect.andThen(saidAll(mirror), sql`PRAGMA wal_checkpoint(TRUNCATE)`))));
  return file;
};

const halting = (halt: number) => {
  const points: Array<string> = [];
  const halted = Deferred.makeUnsafe<void>();
  const at: AtCommitPoint = (point) =>
    Effect.suspend(() => {
      points.push(point);
      return points.length === halt ? Effect.andThen(Deferred.succeed(halted, undefined), Effect.never) : Effect.void;
    });
  return { at, points, halted: Deferred.await(halted) };
};

const opened = (file: string, options: Partial<MirrorOptions> = {}) => mirrorAt(file, "retained", mirrorMigrations, options);

const meanwhile = (mirror: Mirror) =>
  Effect.gen(function* () {
    yield* mirror.commit(batch([change(`harbour ${later}`, { id: "new", at: 6 }), change(`harbour ${later} moved`, { id: "stay1", at: 6 })]));
    yield* removedAll(mirror, ["stay0"]);
    yield* mirror.commit(batch([change("harbour rewritten", { id: "new", at: 7 }), change("harbour settled", { id: "stay1", at: 7 })]));
  });

const left = ["new", ...stays.slice(1)].toSorted();

const stopped = (file: string, halt: number) =>
  runMirror(
    Effect.gen(function* () {
      const { at, halted } = halting(halt);
      const { mirror, sql } = yield* opened(file, { atCommitPoint: at });
      yield* removedAll(mirror, goes);
      yield* halted;
      const first = yield* found(mirror, "harbour");
      yield* meanwhile(mirror);
      return { first, then: yield* found(mirror, "harbour"), sound: yield* sound(sql) };
    }),
  );

const reopened = (file: string, own: UnicodeService) =>
  runMirror(
    Effect.gen(function* () {
      const { mirror, sql } = yield* opened(file);
      const atOnce = { hits: yield* found(mirror, "harbour"), sound: yield* sound(sql) };
      yield* mirror.settled;
      yield* mirror.cleaned;
      return { atOnce, hits: yield* found(mirror, "harbour"), words: [...(yield* columnsWith(sql, secret)), ...(yield* columnsWith(sql, later))], careful: yield* careful(sql), sound: yield* sound(sql) };
    }).pipe(Effect.provideService(Unicode, own)),
  );

const clean = { hits: left, words: [], careful: true, sound: ["ok"] };

describe("the words of a large deletion", () => {
  test("leave the texts and the hits at once, and every block once the index is clean", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* opened(file);
          const before = yield* columnsWith(sql, secret);
          yield* removedAll(mirror, goes);
          const [texts] = yield* sql<{ readonly held: number }>`SELECT count(*) AS held FROM search_text_a WHERE instr(text, ${secret}) > 0`;
          const during = { texts: texts?.held, hits: yield* found(mirror, "harbour"), careful: yield* careful(sql) };
          yield* mirror.cleaned;
          return { before, during, after: { words: yield* columnsWith(sql, secret), hits: yield* found(mirror, "harbour"), careful: yield* careful(sql), sound: yield* sound(sql) } };
        }),
      );
      expect(outcome.before).toContain("search_a_data.block");
      expect(outcome.during).toEqual({ texts: 0, hits: stays.toSorted(), careful: false });
      expect(outcome.after).toEqual({ words: [], hits: stays.toSorted(), careful: true, sound: ["ok"] });
    });
  });

  test("leave every block after a stop behind any step, also under other ICU data, and the search goes on all the time", async () => {
    await scratch(async (directory) => {
      const from = await template(directory);
      const steps = await runMirror(
        Effect.gen(function* () {
          const whole = path.join(directory, "whole.db");
          yield* Effect.promise(() => copyFile(from, whole));
          const { at, points } = halting(0);
          const { mirror } = yield* opened(whole, { atCommitPoint: at });
          yield* removedAll(mirror, goes);
          yield* mirror.cleaned;
          return points;
        }),
      );
      expect(steps.filter((step) => step === "C*")).toHaveLength(1);
      expect(steps.at(-1)).toStartWith("emptied");
      for (const [at, step] of steps.entries()) {
        const file = path.join(directory, `${at}.db`);
        const other = path.join(directory, `${at}-newer.db`);
        await copyFile(from, file);
        const during = await stopped(file, at + 1);
        expect({ step, ...during }).toEqual({ step, first: stays.toSorted(), then: left, sound: ["ok"] });
        await copyFile(file, other);
        const [same, moved] = await Promise.all([reopened(file, unicode), reopened(other, newer)]);
        expect({ step, ...same }).toEqual({ step, atOnce: { hits: left, sound: ["ok"] }, ...clean });
        expect({ step, ...moved }).toEqual({ step, atOnce: { hits: "Rebuilding", sound: ["ok"] }, ...clean });
      }
    });
  }, 300_000);

  test("leave with a turn for the app again and again, however many deleted messages stand between the others", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const points: Array<string> = [];
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh", mirrorMigrations, { atCommitPoint: (point) => Effect.sync(() => void points.push(point)) });
          yield* mirror.commit(batch(goes.map((id) => change(`harbour ${secret} ${id}`, { id }))));
          yield* mirror.commit(batch(names("never", 6_000).map((id) => change(null, { id, at: 5 }))));
          yield* mirror.commit(batch([change("harbour note", { id: "last" })]));
          yield* removedAll(mirror, goes);
          yield* mirror.cleaned;
          return { steps: points.filter((point) => /^C[1-9]/u.test(point)).length, hits: yield* found(mirror, "harbour"), words: yield* columnsWith(sql, secret), sound: yield* sound(sql) };
        }),
      );
      expect(outcome).toEqual({ steps: 4, hits: ["last"], words: [], sound: ["ok"] });
    });
  });

  test("leave beside messages that change between the last step and the switch, and each change is found", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const [reached, gate] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* opened(file, { atCommitPoint: (point) => (point === "before C*" ? Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(gate)) : Effect.void) });
          yield* removedAll(mirror, goes);
          yield* Deferred.await(reached);
          yield* meanwhile(mirror);
          yield* Deferred.succeed(gate, undefined);
          yield* mirror.cleaned;
          return { hits: yield* found(mirror, "harbour"), settled: yield* found(mirror, "settled"), words: [...(yield* columnsWith(sql, secret)), ...(yield* columnsWith(sql, later))], sound: yield* sound(sql) };
        }),
      );
      expect(outcome).toEqual({ hits: left, settled: ["stay1"], words: [], sound: ["ok"] });
    });
  });

  const mostRounds = 200;
  for (const [what, halt] of [["go on without an end", 0], ["go on, also after a stop on the way", 2]] as const) {
    test(`leave beside new messages that ${what}, and the index changes with each message in it once`, async () => {
      await scratch(async (directory) => {
        const file = await template(directory);
        const halted = Deferred.makeUnsafe<void>();
        const rests: Array<number> = [];
        const written: Array<ReadonlyArray<string>> = [];
        const outcome = await runMirror(
          Effect.gen(function* () {
            const arrivals = Deferred.makeUnsafe<Mirror>();
            const writer = Deferred.makeUnsafe<Fiber.Fiber<void>>();
            let isOver = false;
            const arrived = (mirror: Mirror) =>
              Effect.suspend(() => {
                if (written.length === mostRounds) return Effect.void;
                const ids = names(`late${written.length}x`, batchRows + 100);
                const edited = written.at(-1)?.[0];
                written.push(ids);
                return mirror.commit(batch([...ids.map((id) => change(`harbour late ${id}`, { id })), ...(edited === undefined ? [] : [change(`harbour edited ${edited}`, { id: edited, at: 2 })])]));
              });
            const atCommitPoint: AtCommitPoint = (point) =>
              Effect.gen(function* () {
                if (point === "C*") isOver = true;
                if (!point.startsWith("caught up")) return;
                yield* Effect.orDie(Effect.flatMap(Deferred.await(arrivals), arrived));
                const [left] = yield* Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ readonly texts: number }>`SELECT count(*) AS texts FROM search_dirty_b`);
                rests.push(left?.texts ?? -1);
                if (rests.length === halt) return yield* Effect.andThen(Deferred.succeed(halted, undefined), Effect.never);
              });
            const proven = () =>
              Effect.as(
                Effect.orDie(
                  Effect.flatMap(Deferred.await(arrivals), (mirror) =>
                    Effect.andThen(
                      Effect.forEach([1, 2, 3, 4], () => arrived(mirror)),
                      Effect.flatMap(
                        Effect.forkDetach(
                          Effect.orDie(
                            Effect.gen(function* () {
                              while (!isOver && written.length < mostRounds) yield* Effect.andThen(arrived(mirror), Effect.yieldNow);
                            }),
                          ),
                        ),
                        (fiber) => Deferred.succeed(writer, fiber),
                      ),
                    ),
                  ),
                ),
                { _tag: "Proven", isSound: true } as const,
              );
            const { mirror, sql } = yield* opened(file, { atCommitPoint, proven });
            yield* Deferred.succeed(arrivals, mirror);
            yield* removedAll(mirror, goes);
            yield* halt === 0 ? mirror.cleaned : Deferred.await(halted);
            isOver = true;
            yield* Fiber.join(yield* Deferred.await(writer));
            return { slot: (yield* mirror.active).slot, sound: yield* sound(sql) };
          }),
        );
        const after = await runMirror(
          Effect.gen(function* () {
            const { mirror, sql } = yield* opened(file);
            const hits = Effect.forEach(["harbour note", ...written.keys().map((at) => `late${at}x`)], (query) => found(mirror, query));
            const atOnce = yield* hits;
            yield* mirror.cleaned;
            return { atOnce, hits: yield* hits, words: yield* columnsWith(sql, secret), careful: yield* careful(sql), sound: yield* sound(sql) };
          }),
        );
        const hits = [stays.toSorted(), ...written.map((ids) => ids.toSorted())];
        expect({ outcome, after }).toEqual({ outcome: { slot: halt === 0 ? "b" : "a", sound: ["ok"] }, after: { ...clean, atOnce: hits, hits } });
        expect(written.length).toBeLessThan(mostRounds);
        expect({ steps: rests.length > 1, last: halt === 0 ? rests.at(-1) : 0 }).toEqual({ steps: true, last: 0 });
      });
    });
  }

  test("leave in steps that take at most half of the time", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      let now = 0;
      let rested = 0;
      let rests = 0;
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: () => now,
        currentTimeMillis: Effect.sync(() => now),
        currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
        monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
        sleep: (duration) =>
          Effect.suspend(() => {
            rests += 1;
            rested += Duration.toMillis(duration);
            now += Duration.toMillis(duration);
            return Effect.yieldNow;
          }),
      };
      const slow: Carrier["Service"] = {
        ...carrier,
        all: (statement, params) => {
          now += 10;
          return carrier.all(statement, params);
        },
      };
      const points: Array<string> = [];
      const share = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* Effect.provideService(opened(file, { atCommitPoint: (point) => Effect.sync(() => void points.push(point)) }), Carrier, slow);
          yield* mirror.cleaned;
          yield* removedAll(mirror, goes);
          const [from, before] = [now, rested];
          rests = 0;
          yield* mirror.cleaned;
          const share = (rested - before) / (now - from);
          expect(yield* columnsWith(sql, secret)).toEqual([]);
          return share;
        }).pipe(Effect.provideService(Clock.Clock, clock)),
      );
      expect(rests).toBeGreaterThanOrEqual(points.filter((point) => !point.startsWith("before") && point !== "C0").length);
      expect(share).toBeGreaterThan(0.45);
    });
  });

  test("wait for the copy of a long log, while new messages go on", async () => {
    await scratch(async (directory) => {
      const gate = Promise.withResolvers<void>();
      const worker = () => {
        const own = storeWorker();
        const send = own.postMessage.bind(own);
        return Object.assign(own, { postMessage: (request: Request, transfer: Array<Bun.Transferable>) => void gate.promise.then(() => send(request, transfer)) });
      };
      const points: Array<string> = [];
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* openMirror(
            { path: path.join(directory, "a.db"), key: keyOf(5), identity: "account", generation: "fresh", migrations: mirrorMigrations, worker, within: { waitedFor: 1 } },
            { atCommitPoint: (point) => Effect.sync(() => void points.push(point)) },
          );
          yield* mirror.cleaned;
          yield* mirror.commit(batch(names("gone", 20).map((id) => change(`harbour ${secret} ${id}`, { id }))));
          for (let turn = 0; turn < 20; turn += 1) yield* mirror.put(observation(`large${turn}`, `${turn} `.repeat(100_000), { text: `harbour ${turn}` }));
          yield* removedAll(mirror, names("gone", 20));
          for (let turn = 0; turn < 50; turn += 1) yield* Effect.promise(() => new Promise<void>((resolve) => void setImmediate(resolve)));
          yield* mirror.commit(batch([change("harbour note", { id: "new", at: 6 })]));
          const during = { steps: points.length, hits: yield* found(mirror, "harbour note") };
          gate.resolve();
          yield* mirror.cleaned;
          return { during, isDone: points.length > 0, words: yield* columnsWith(sql, secret), hits: yield* found(mirror, "harbour note") };
        }),
      );
      expect(outcome).toEqual({ during: { steps: 0, hits: ["new"] }, isDone: true, words: [], hits: ["new"] });
    });
  });

  test("take no hit from a search that began before the index changed", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const hits = await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* opened(file);
          const before = yield* mirror.active;
          yield* removedAll(mirror, goes);
          yield* mirror.cleaned;
          const { rows } = yield* mirror.candidates(before, { needle: "harbour", scopes: ["granted"], after: 0, limit: 5_000 });
          return rows.map(({ id }) => id).toSorted();
        }),
      );
      expect(hits).toEqual(stays.toSorted());
    });
  });

  test("leave every block when the deletion comes during a rebuild for other ICU data", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const gate = Deferred.makeUnsafe<void>();
      const reached = Deferred.makeUnsafe<void>();
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* opened(file, { atCommitPoint: (point) => (point === "C1" ? Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(gate)) : Effect.void) });
          yield* Deferred.await(reached);
          yield* removedAll(mirror, goes);
          const during = yield* found(mirror, "harbour");
          yield* Deferred.succeed(gate, undefined);
          const settled = yield* mirror.settled;
          yield* mirror.cleaned;
          return { during, settled, hits: yield* found(mirror, "harbour"), words: yield* columnsWith(sql, secret), careful: yield* careful(sql), sound: yield* sound(sql) };
        }).pipe(Effect.provideService(Unicode, newer)),
      );
      expect(outcome).toEqual({ during: "Rebuilding", settled: "rebuilt", hits: stays.toSorted(), words: [], careful: true, sound: ["ok"] });
    });
  });

  test("stay marked while the disk is full, and leave once it has room", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const full = Deferred.makeUnsafe<void>();
      let isFull = true;
      const texts = new WeakMap<object, string>();
      const limited: Carrier["Service"] = {
        ...carrier,
        prepare: (connection, text) => {
          const statement = carrier.prepare(connection, text);
          texts.set(statement, text);
          return statement;
        },
        all: (statement, params) => {
          if (isFull && /^\s*INSERT INTO "search_text_b"/u.test(texts.get(statement) ?? "")) {
            Deferred.doneUnsafe(full, Exit.void);
            throw Object.assign(new Error("database or disk is full"), { code: 13 });
          }
          return carrier.all(statement, params);
        },
      };
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* Effect.provideService(opened(file), Carrier, limited);
          yield* removedAll(mirror, goes);
          yield* Deferred.await(full);
          const during = { hits: yield* found(mirror, "harbour"), careful: yield* careful(sql), sound: yield* sound(sql) };
          isFull = false;
          yield* Effect.race(mirror.cleaned, Effect.forever(Effect.andThen(TestClock.adjust("30 seconds"), Effect.promise(() => new Promise<void>((resolve) => void setImmediate(resolve))))));
          return { during, words: yield* columnsWith(sql, secret), careful: yield* careful(sql) };
        }),
      );
      expect(outcome).toEqual({ during: { hits: stays.toSorted(), careful: false, sound: ["ok"] }, words: [], careful: true });
    });
  });

  test("come back whole with a transaction that is taken back, and the next deletion of one message leaves no word", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* opened(file);
          yield* mirror.cleaned;
          const nested = yield* Effect.exit(mirror.atomically(Effect.andThen(Effect.exit(sql.withTransaction(Effect.andThen(removedAll(mirror, goes), Effect.fail("inner")))), Effect.fail("outer"))));
          const back = { hits: yield* found(mirror, "harbour"), careful: yield* careful(sql) };
          yield* mirror.commit(batch([change(`harbour ${later}`, { id: "new", at: 6 })]));
          yield* removedAll(mirror, ["new"]);
          return { nested: Exit.isFailure(nested), back, words: yield* columnsWith(sql, later), careful: yield* careful(sql), sound: yield* sound(sql) };
        }),
      );
      expect(outcome).toEqual({ nested: true, back: { hits: [...goes, ...stays].toSorted(), careful: true }, words: [], careful: true, sound: ["ok"] });
    });
  });

  test("leave with answers that expired together", async () => {
    await scratch(async (directory) => {
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
          yield* mirror.atomically(Effect.forEach(names("answer", 1_200), (id) => mirror.put(observation(id, `harbour ${secret} ${id}`, { retention: cache(1_000) }))));
          yield* TestClock.adjust("2 seconds");
          yield* mirror.put(observation("m1", "harbour note"));
          const [rows] = yield* sql<{ readonly held: number }>`SELECT count(*) AS held FROM entity`;
          const during = { rows: rows?.held, careful: yield* careful(sql) };
          yield* mirror.cleaned;
          return { during, words: yield* columnsWith(sql, secret), hits: yield* found(mirror, "harbour"), careful: yield* careful(sql), sound: yield* sound(sql) };
        }),
      );
      expect(outcome).toEqual({ during: { rows: 1, careful: false }, words: [], hits: ["m1"], careful: true, sound: ["ok"] });
    });
  });

  for (const [what, expires] of [["answers that expired", true], ["answers whose permission ended", false]] as const) {
    test.each([
      [20, true],
      [300, true],
      [301, false],
    ])(`leave with %i ${what} while the app reads and writes, in small steps of their own: %p`, async (count, isCareful) => {
      await scratch(async (directory) => {
        const file = path.join(directory, "a.db");
        const answers = names("answer", count);
        const last = `answer${count - 1}`;
        const outcome = await runMirror(
          Effect.gen(function* () {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const { mirror } = yield* mirrorAt(file, "fresh");
                yield* mirror.atomically(Effect.forEach(answers, (id) => mirror.put(observation(id, `harbour ${secret} ${id}`, { retention: cache(expires ? 1_000 : 9_000_000) }))));
              }),
            );
            yield* TestClock.adjust("2 seconds");
            const { mirror, sql } = yield* mirrorAt(file, "retained", mirrorMigrations, expires ? {} : { fence: { account: "a", check: (rows) => Effect.succeed(rows.map((row) => ("id" in row && row.id.startsWith("answer") && row.fenceEpoch === null ? "stale" : "eligible"))) } });
            const atOnce = { hits: yield* found(mirror, "harbour"), careful: yield* careful(sql) };
            yield* mirror.put(observation(last, "harbour again", { readAt: 2_000, retention: cache(9_000_000), fenceEpoch: 1 }));
            const written = yield* found(mirror, "harbour");
            yield* mirror.cleaned;
            const rows = (yield* sql<{ readonly id: string }>`SELECT id FROM entity`).map(({ id }) => id);
            return { atOnce, written, rows, words: yield* columnsWith(sql, secret), hits: yield* found(mirror, "harbour"), careful: yield* careful(sql), sound: yield* sound(sql) };
          }),
        );
        expect(outcome).toEqual({ atOnce: { hits: [], careful: isCareful }, written: [last], rows: [last], words: [], hits: [last], careful: true, sound: ["ok"] });
      });
    });
  }

  for (const count of [largeDeletion, largeDeletion + 1]) {
    test(`a deletion of ${count} leaves the blocks ${count > largeDeletion ? "with the cleaning" : "in its own transaction"}`, async () => {
      await scratch(async (directory) => {
        const outcome = await runMirror(
          Effect.gen(function* () {
            const { mirror, sql } = yield* mirrorAt(path.join(directory, "a.db"), "fresh");
            yield* saidAll(mirror);
            yield* mirror.cleaned;
            const ids = names("few", count);
            yield* mirror.commit(batch(ids.map((id) => change(`${later} ${id}`, { id }))));
            yield* removedAll(mirror, ids);
            const atOnce = yield* careful(sql);
            yield* mirror.cleaned;
            return { atOnce, words: yield* columnsWith(sql, later), hits: yield* found(mirror, "harbour") };
          }),
        );
        expect(outcome).toEqual({ atOnce: count <= largeDeletion, words: [], hits: [...goes, ...stays].toSorted() });
      });
    });
  }
});
