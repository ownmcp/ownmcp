import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Deferred, Effect, Logger } from "effect";
import { SqlClient, SqlError } from "effect/sql";
import { TestClock } from "effect/testing";
import type { AtCommitPoint } from "./generation.ts";
import { type Mirror, type MirrorOptions, mirrorMigrations } from "./mirror.ts";
import { search } from "./search.ts";
import { searchChecked } from "./snapshot.ts";
import { open, openWithThread, type StoreOptions } from "./store.ts";
import { storeWorker } from "./store-thread.ts";
import type { Answer, Request } from "./store-worker.ts";
import { batch, change } from "./test/changelog-support.ts";
import { columnsWith, mirrorAt, runMirror, unicode } from "./test/mirror-support.ts";
import type { Misreading } from "./test/misread-worker.ts";
import { openFilesOf, outlasting } from "./test/outlasting.ts";
import { keyOf, optionsOf, scratch } from "./test/support.ts";
import { Unicode, type UnicodeService } from "./unicode.ts";

const secret = "\u{F0001}\u{F0002}\u{F0003}";

const storeAt = (file: string): StoreOptions => ({ path: file, key: keyOf(5), identity: "account", generation: "retained", migrations: mirrorMigrations });

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, at) => `${prefix}${at}`);

const kept = names("stay", 600);
const gone = names("gone", 40);

const turned = "turned";

const bodyOf = (id: string) => `the harbour near ${id} is quiet`;

const template = async (directory: string) => {
  const file = path.join(directory, "template.db");
  await runMirror(
    Effect.scoped(
      Effect.flatMap(mirrorAt(file, "fresh"), ({ mirror, sql }) =>
        Effect.gen(function* () {
          yield* mirror.commit(batch(kept.map((id) => change(bodyOf(id), { id }))));
          yield* mirror.commit(batch(gone.map((id) => change(`harbour ${secret} ${id}`, { id }))));
          yield* mirror.commit(batch([change("harbour zz1zz2zz", { id: turned })]));
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
        }),
      ),
    ),
  );
  return file;
};

const found = (mirror: Mirror) =>
  Effect.map(search({ query: "harbour", rows: 5_000, bytes: 8_388_608, responseBytes: 8_388_608, accounts: [{ account: "a", scopes: ["granted"], mirror }] }), ({ hits }) => hits.map(({ id }) => id).toSorted());

const instead = (row: number, ...texts: ReadonlyArray<string>) => [
  `INSERT INTO search_a (search_a, rowid, text) SELECT 'delete', entry, text FROM search_text_a WHERE entry = ${row}`,
  ...texts.map((text) => `INSERT INTO search_a (rowid, text) SELECT ${row}, ${text} FROM search_text_a WHERE entry = ${row}`),
];

const leaf = "(SELECT id FROM search_a_data WHERE id > 100 AND ((id >> 31) & 63) = 0 ORDER BY id LIMIT 1 OFFSET 3)";

const damages: Readonly<Record<string, ReadonlyArray<string>>> = {
  "a missing word": ["INSERT INTO search_a (search_a, rowid, text) VALUES ('delete', 9, 'harbour')"],
  "an additional word": ["INSERT INTO search_a (rowid, text) VALUES (90001, 'xyz')"],
  "one additional word in each of two rows": ["INSERT INTO search_a (rowid, text) VALUES (90001, 'xyz'), (90002, 'xyz')"],
  "the words of a row under another row": [...instead(9), "INSERT INTO search_a (rowid, text) SELECT 90001, text FROM search_text_a WHERE entry = 9"],
  "the words of two rows exchanged": [...instead(9), ...instead(10), "INSERT INTO search_a (rowid, text) SELECT 19 - entry, text FROM search_text_a WHERE entry IN (9, 10) ORDER BY entry DESC"],
  "the same words of a row in another order": ["INSERT INTO search_a (search_a, rowid, text) SELECT 'delete', entry, text FROM search_text_a WHERE text = 'harbour zz1zz2zz'", "INSERT INTO search_a (rowid, text) SELECT entry, 'harbour zz2zz1zz' FROM search_text_a WHERE text = 'harbour zz1zz2zz'"],
  "every word of a row one place further": instead(9, "' ' || substr(text, 1, length(text) - 1)"),
  "a row that stands twice": ["INSERT INTO search_a (rowid, text) SELECT entry, text FROM search_text_a WHERE entry = 9"],
  "a wrong length of a row": ["UPDATE search_a_docsize SET sz = x'05' WHERE id = 9"],
  "a missing length of a row": ["DELETE FROM search_a_docsize WHERE id = 9"],
  "a length without a row": ["INSERT INTO search_a_docsize (id, sz) VALUES (90001, x'05')"],
  "wrong totals": ["UPDATE search_a_data SET block = x'8a008a00' WHERE id = 1"],
  "a missing block": [`DELETE FROM search_a_data WHERE id = ${leaf}`],
  "an empty block": [`UPDATE search_a_data SET block = zeroblob(length(block)) WHERE id = ${leaf}`],
  "a missing entry of the word list": ["DELETE FROM search_a_idx WHERE (segid, term) = (SELECT segid, term FROM search_a_idx ORDER BY segid, term LIMIT 1 OFFSET 1)"],
  "a structure nobody can read": ["UPDATE search_a_data SET block = x'ff' WHERE id = 10"],
  "a missing text": ["DROP TRIGGER search_text_a_delete", "DELETE FROM search_text_a WHERE entry = 9"],
  "another text": ["DROP TRIGGER search_text_a_update", "UPDATE search_text_a SET text = 'other words' WHERE entry = 9"],
};

const strays: Readonly<Record<string, ReadonlyArray<string>>> = {
  "a message that is not in the index": ["DELETE FROM search_text_a WHERE entry = 9"],
  "a removed message that is still in the index": ["UPDATE entity SET removed_at = 1 WHERE entry = 9"],
};

const provenAt = (file: string) => Effect.scoped(Effect.flatMap(openWithThread(storeAt(file)), ({ thread }) => Effect.promise(() => thread.proven("a"))));

const sound = { _tag: "Proven", isSound: true } as const;
const unsound = { _tag: "Proven", isSound: false } as const;

describe("the proof of a search index", () => {
  test("passes a sound index and none with damage", async () => {
    await scratch(async (directory) => {
      const from = await template(directory);
      const outcomes = await runMirror(
        Effect.forEach([["no damage", []] as const, ...Object.entries(damages), ...Object.entries(strays)], ([name, statements], at) =>
          Effect.gen(function* () {
            const file = path.join(directory, `${at}.db`);
            yield* Effect.promise(() => copyFile(from, file));
            const sql = yield* open(storeAt(file));
            for (const statement of statements) yield* sql.unsafe(statement);
            const isSound = yield* Effect.match(sql`INSERT INTO search_a (search_a, rank) VALUES ('integrity-check', 1)`, { onFailure: () => false, onSuccess: () => true });
            return [name, { proof: yield* provenAt(file), isSound }] as const;
          }),
        ),
      );
      expect(Object.fromEntries(outcomes)).toEqual({ "no damage": { proof: sound, isSound: true }, ...Object.fromEntries(Object.keys(damages).map((name) => [name, { proof: unsound, isSound: false }])), ...Object.fromEntries(Object.keys(strays).map((name) => [name, { proof: unsound, isSound: true }])) });
    });
  });

  test.each(["search_text_a", "search_a_data", "search_a_docsize"])("does not pass while a page of %s in the file is damaged", async (table) => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const page = await runMirror(Effect.scoped(Effect.flatMap(open(storeAt(file)), (sql) => Effect.map(sql<{ readonly rootpage: number }>`SELECT rootpage FROM sqlite_master WHERE name = ${table}`, ([row]) => row?.rootpage ?? 0))));
      const bytes = await readFile(file);
      bytes.fill(0x55, page * 4096 - 2_000, page * 4096 - 1_900);
      await writeFile(file, bytes);
      expect(await runMirror(provenAt(file))).toEqual(unsound);
    });
  });

  test.each([
    ["passes a sound index when one read of it fails", { times: 1, failures: [] }, sound],
    ["says nothing of an index while a part of the file cannot be read", { times: 100, failures: ["error reading 4096 bytes from file page 3 at offset 8192"] }, { _tag: "Failed" }],
    ["does not pass an index that stays damaged in a file that can be read", { times: 100, failures: [] }, unsound],
  ] satisfies ReadonlyArray<[string, Misreading, Answer]>)("%s", async (_, misreading, expected) => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const worker = () => new Worker(new URL("./test/misread-worker.ts", import.meta.url), { argv: [JSON.stringify(misreading)] });
      expect(await runMirror(Effect.flatMap(openWithThread({ ...storeAt(file), worker }), ({ thread }) => Effect.promise(() => thread.proven("a"))))).toEqual(expected);
    });
  });

  test("says nothing of an index that it does not find", async () => {
    await scratch(async (directory) => {
      const options = optionsOf(path.join(directory, "a.db"), { generation: "fresh" });
      expect(await runMirror(Effect.flatMap(openWithThread(options), ({ thread }) => Effect.promise(() => thread.proven("a"))))).toEqual({ _tag: "Failed" });
    });
  });

  test("passes beside new, edited and removed messages, and the index is sound afterwards", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(file, "retained");
          const { thread } = yield* openWithThread(storeAt(file));
          let answer: Answer | undefined;
          void thread.proven("a").then((given) => {
            answer = given;
          });
          let steps = 0;
          while ((answer === undefined && steps < 10_000) || steps < 5) {
            steps += 1;
            const id = `during${steps}`;
            yield* mirror.commit(batch([change(bodyOf(id), { id, at: steps + 10 }), change(`harbour rewritten ${steps}`, { id: "stay1", at: steps + 10 }), ...(steps > 1 ? [change(null, { id: `during${steps - 1}`, at: steps + 10 })] : [])]));
            yield* Effect.promise(() => Bun.sleep(0));
          }
          yield* sql`INSERT INTO search_a (search_a) VALUES ('optimize')`;
          const later = yield* Effect.promise(() => thread.proven("a"));
          yield* searchChecked(sql);
          return { answer, later, hits: yield* found(mirror), last: `during${steps}` };
        }),
      );
      expect(outcome).toEqual({ answer: sound, later: sound, hits: [...gone, ...kept, turned, outcome.last].toSorted(), last: outcome.last });
    });
  });

  test("gives way to the end of the store, which leaves no log behind", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const answers: Array<Promise<Answer>> = [];
      const asked = Promise.withResolvers<void>();
      const worker = () => {
        const own = storeWorker();
        const send = own.postMessage.bind(own);
        return Object.assign(own, {
          postMessage: (request: Request, transfer: Array<Bun.Transferable>) => {
            send(request, transfer);
            asked.resolve();
          },
        });
      };
      await runMirror(
        Effect.scoped(
          Effect.flatMap(openWithThread({ ...storeAt(file), worker }), ({ thread }) =>
            Effect.promise(() => {
              answers.push(thread.proven("a"), thread.proven("a"), thread.copied(), thread.proven("a"));
              return asked.promise;
            }),
          ),
        ),
      );
      expect((await Promise.all(answers)).map(({ _tag }) => _tag)).toEqual(["Failed", "Failed", "Failed", "Failed"]);
      expect(existsSync(`${file}-wal`)).toBe(false);
      expect(await runMirror(provenAt(file))).toEqual(sound);
    });
  });

  test("lets go of every file by itself when it outlasts the end of the store, and the files can be deleted then", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const { worker, release, gone: ended } = outlasting();
      await runMirror(Effect.scoped(Effect.flatMap(openWithThread({ ...storeAt(file), worker, within: { closedWithin: 20 } }), ({ thread }) => Effect.promise(() => thread.proven("a")))));
      const during = openFilesOf(file);
      let tries = 0;
      const removed = async () => {
        for (;;) {
          tries += 1;
          try {
            for (const one of [`${file}-wal`, `${file}-shm`, file]) rmSync(one, { force: true });
            return;
          } catch {
            release();
            await Bun.sleep(20);
          }
        }
      };
      await removed();
      release();
      await ended;
      expect({ isHeld: process.platform !== "linux" || during > 0, isLate: tries > 1, open: openFilesOf(file), left: readdirSync(directory).filter((name) => name.startsWith(path.basename(file))) }).toEqual({ isHeld: true, isLate: process.platform === "win32", open: 0, left: [] });
    });
  });

  test("is no hindrance and no damage to the next opening of the store while it still reads", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const { worker, proving, release, gone: ended } = outlasting();
      const answers: Array<Promise<Answer>> = [];
      await runMirror(
        Effect.scoped(
          Effect.flatMap(openWithThread({ ...storeAt(file), worker, within: { closedWithin: 0 } }), ({ thread }) =>
            Effect.promise(() => {
              answers.push(thread.proven("a"));
              return proving;
            }),
          ),
        ),
      );
      const next = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* mirrorAt(file, "retained");
          yield* mirror.commit(batch([change(bodyOf("new"), { id: "new" })]));
          release();
          yield* Effect.promise(() => ended);
          yield* mirror.commit(batch([change(bodyOf("newer"), { id: "newer" })]));
          yield* searchChecked(sql);
          const lines = yield* sql<Record<string, string>>`PRAGMA integrity_check`;
          return { hits: yield* found(mirror), lines: lines.flatMap((line) => Object.values(line)) };
        }),
      );
      await Promise.all(answers);
      expect(next).toEqual({ hits: [...gone, ...kept, turned, "new", "newer"].toSorted(), lines: ["ok"] });
      expect(await runMirror(provenAt(file))).toEqual(sound);
    });
  });

  test("says nothing of an index when the thread that proves it cannot, and passes once it can", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const outcome = await runMirror(
        Effect.gen(function* () {
          let starts = 0;
          const worker = () => {
            starts += 1;
            return starts === 1 ? new Worker(new URL("./test/faulty-worker.ts", import.meta.url), { argv: ["dies"] }) : storeWorker();
          };
          const { thread } = yield* openWithThread({ ...storeAt(file), worker });
          return yield* Effect.promise(async () => [await thread.proven("a"), await thread.proven("a")]);
        }),
      );
      expect(outcome).toEqual([{ _tag: "Failed" }, sound]);
    });
  });
});

const opened = (file: string, options: Partial<MirrorOptions> = {}) => mirrorAt(file, "retained", mirrorMigrations, options);

const removed = (mirror: Mirror) => mirror.commit(batch(gone.map((id) => change(null, { id, at: 5 }))));

const inTurn = Effect.promise(() => new Promise<void>((resolve) => void setImmediate(resolve)));

const state = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly slot: string; readonly state: string }>`SELECT slot, state FROM search_generation ORDER BY slot`, (rows) => rows.map((row) => `${row.slot} ${row.state}`));

describe("a cleaning that waits for its proof", () => {
  test("gives way to the end of the app, serves the old index until then, and begins again at the next start", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const reached = Deferred.makeUnsafe<void>();
      const during = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* opened(file, { proven: () => Effect.andThen(Deferred.succeed(reached, undefined), Effect.never) });
          yield* removed(mirror);
          yield* Deferred.await(reached);
          yield* mirror.commit(batch([change(bodyOf("new"), { id: "new" })]));
          return { hits: yield* found(mirror), state: yield* state(sql) };
        }),
      );
      const log = `${file}-wal`;
      const isLogEmpty = !existsSync(log) || statSync(log).size === 0;
      const after = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* opened(file);
          const atOnce = { hits: yield* found(mirror) };
          yield* mirror.cleaned;
          yield* searchChecked(sql);
          return { atOnce, hits: yield* found(mirror), words: yield* columnsWith(sql, secret), state: yield* state(sql) };
        }),
      );
      const hits = [...kept, turned, "new"].toSorted();
      expect({ during, isLogEmpty, after }).toEqual({ during: { hits, state: ["a validated", "b building"] }, isLogEmpty: true, after: { atOnce: { hits }, hits, words: [], state: ["b validated"] } });
    });
  });

  test("keeps serving the old index when the proof of the new one fails, and tries again later", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      let proofs = 0;
      const outcome = await runMirror(
        Effect.gen(function* () {
          const damaged: AtCommitPoint = (point) =>
            Effect.gen(function* () {
              if (point !== "before C*") return;
              proofs += 1;
              const sql = yield* SqlClient.SqlClient;
              if (proofs === 1) yield* sql`DELETE FROM search_b_docsize WHERE id = 9`;
            });
          const { mirror, sql } = yield* opened(file, { atCommitPoint: damaged });
          yield* removed(mirror);
          for (let turn = 0; turn < 2_000 && !(yield* state(sql)).includes("b failed"); turn += 1) yield* Effect.promise(() => new Promise<void>((resolve) => void setImmediate(resolve)));
          const during = { hits: yield* found(mirror), active: (yield* mirror.active).slot };
          yield* Effect.race(mirror.cleaned, Effect.forever(Effect.andThen(TestClock.adjust("30 seconds"), Effect.promise(() => new Promise<void>((resolve) => void setImmediate(resolve))))));
          yield* searchChecked(sql);
          return { during, proofs, hits: yield* found(mirror), words: yield* columnsWith(sql, secret), active: (yield* mirror.active).slot };
        }),
      );
      const hits = [...kept, turned].toSorted();
      expect(outcome).toEqual({ during: { hits, active: "a" }, proofs: 2, hits, words: [], active: "b" });
    });
  });

  const full = new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause: Object.assign(new Error(`database or disk is full near ${secret}`), { code: 13, osErrno: 28 }), message: secret }) });

  const failures: Readonly<Record<string, readonly [failure: Partial<MirrorOptions>, warning: string]>> = {
    "a damaged index": [{ proven: () => Effect.succeed({ _tag: "Proven", isSound: false }) }, "The rebuilt search index of a store did not pass its check, so the store leaves it unused."],
    "a full disk": [{ atCommitPoint: () => Effect.fail(full) }, "The store could not finish the cleaning of its search index: SqlError, SQLite code 13."],
    "a defect": [{ proven: () => Effect.die(new RangeError(secret)) }, "The store could not finish the cleaning of its search index: RangeError."],
  };

  test.each(Object.keys(failures))("warns once in each round that ends with %s, without a word of a message, and says that deleted text is left until a later round has removed it", async (name) => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const [failure, warning] = failures[name] ?? [{}, ""];
      const warnings: Array<unknown> = [];
      const listening = Logger.layer([Logger.make(({ message }) => void warnings.push(message))]);
      let isFailing = true;
      const outcome = await runMirror(
        Effect.gen(function* () {
          const { proven = () => Effect.succeed(sound), atCommitPoint = () => Effect.void } = failure;
          const { mirror, sql } = yield* opened(file, { proven: (slot) => (isFailing ? proven(slot) : Effect.succeed(sound)), atCommitPoint: (point, slot) => (isFailing ? atCommitPoint(point, slot) : Effect.void) });
          yield* mirror.cleaned;
          const before = mirror.hasRest();
          yield* removed(mirror);
          const rounds: Array<readonly [number, boolean | undefined]> = [];
          for (const [round, pause] of [[1, 0], [2, 30], [3, 60]] as const) {
            yield* TestClock.adjust(`${pause} seconds`);
            for (let turn = 0; turn < 20_000 && warnings.length < round; turn += 1) yield* inTurn;
            for (let turn = 0; turn < 20; turn += 1) yield* inTurn;
            rounds.push([warnings.length, mirror.hasRest()]);
          }
          isFailing = false;
          yield* TestClock.adjust("2 minutes");
          yield* Effect.raceFirst(mirror.cleaned, Effect.forEach(Array.from({ length: 20_000 }), () => inTurn, { discard: true }));
          return { before, rounds, after: mirror.hasRest(), words: yield* columnsWith(sql, secret) };
        }).pipe(Effect.provide(listening)),
      );
      expect({ outcome, warnings }).toEqual({ outcome: { before: false, rounds: [[1, true], [2, true], [3, true]], after: false, words: [] }, warnings: [[warning], [warning], [warning]] });
    });
  });

  test.each([
    ["with deleted text in it", true],
    ["without deleted text", false],
  ])("says that deleted text is left after a start under other ICU data whose proof cannot run, for an index %s", async (_, isLeft) => {
    await scratch(async (directory) => {
      const file = await template(directory);
      const newer: UnicodeService = { ...unicode, info: { ...unicode.info, versions: { ...unicode.info.versions, data: "99.0" } } };
      const stopping = () => Effect.never;
      if (isLeft) await runMirror(Effect.flatMap(opened(file, { proven: stopping }), ({ mirror }) => removed(mirror)));
      const rest = await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* opened(file, { proven: () => Effect.succeed({ _tag: "Failed" }) });
          for (let turn = 0; turn < 2_000 && mirror.hasRest() === undefined; turn += 1) yield* inTurn;
          return mirror.hasRest();
        }).pipe(Effect.provideService(Unicode, newer)),
      );
      expect(rest).toBe(isLeft);
    });
  });

  test("keeps serving the old index while no thread can prove the new one, tries once, and is done at the next start", async () => {
    await scratch(async (directory) => {
      const file = await template(directory);
      let proofs = 0;
      const warnings: Array<unknown> = [];
      const listening = Logger.layer([Logger.make(({ message }) => void warnings.push(message))]);
      const failing = () => Effect.sync((): Answer => ((proofs += 1), { _tag: "Failed" }));
      const during = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* opened(file, { proven: failing });
          yield* removed(mirror);
          while (proofs === 0) yield* inTurn;
          yield* mirror.commit(batch([change(bodyOf("new"), { id: "new" }), change(null, { id: "stay1", at: 9 })]));
          for (let turn = 0; turn < 20; turn += 1) yield* Effect.andThen(TestClock.adjust("1 hour"), inTurn);
          return { hits: yield* found(mirror), state: yield* state(sql), proofs, rest: mirror.hasRest() };
        }).pipe(Effect.provide(listening)),
      );
      const after = await runMirror(
        Effect.gen(function* () {
          const { mirror, sql } = yield* opened(file);
          yield* mirror.cleaned;
          yield* searchChecked(sql);
          return { hits: yield* found(mirror), words: yield* columnsWith(sql, secret), state: yield* state(sql), rest: mirror.hasRest() };
        }),
      );
      const hits = [...kept.filter((id) => id !== "stay1"), turned, "new"].toSorted();
      expect({ during, warnings: warnings.length, after }).toEqual({ during: { hits, state: ["a validated", "b building"], proofs: 1, rest: true }, warnings: 1, after: { hits, words: [], state: ["b validated"], rest: false } });
    });
  });
});
