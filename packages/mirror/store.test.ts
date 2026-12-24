import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError } from "effect/sql";
import { Carrier } from "./carrier.ts";
import { create, isDamage, open, setAside, type StoreOptions, StoreRefused } from "./store.ts";
import { bodies, carrier, hashes, hits, keyOf, migrations, optionsOf, refusalOf, scratch, tempStore, withStore, write } from "./test/support.ts";

const writer = path.join(import.meta.dir, "test", "writer.ts");
const marker = "ownmcp plaintext marker 1460";

const markedFiles = async (directory: string) => {
  const names = (await readdir(directory)).toSorted();
  const marked = await Promise.all(names.map(async (name) => ((await readFile(path.join(directory, name))).includes(marker) ? [name] : [])));
  return { names, marked: marked.flat() };
};

const damaged = async (file: string, from: number, to?: number) => {
  const bytes = await readFile(file);
  bytes.fill(0x55, from, to);
  await writeFile(file, bytes);
};

const firstLine = async (stream: ReadableStream<Uint8Array>) => {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    const end = text.indexOf("\n");
    if (end >= 0) return text.slice(0, end);
  }
  return text;
};

const killedAt = async (file: string, journal: "wal" | "delete", phase: "commit" | "partial") => {
  const child = Bun.spawn([process.execPath, writer, file, journal, phase], { stdout: "pipe", stderr: "pipe" });
  const line = await firstLine(child.stdout);
  child.kill("SIGKILL");
  await child.exited;
  if (line === "") throw new Error(`the writer stopped before its report: ${await child.stderr.text()}`);
  return { report: JSON.parse(line), files: (await readdir(path.dirname(file))).toSorted() };
};

describe("mirror files", () => {
  test("hold no plaintext marker while open or after close, a wrong or missing key opens nothing, and the right key reopens the marker and its hit", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "mirror.db");
      const baseline = carrier.stats();
      const live = await withStore(
        optionsOf(file, { generation: "fresh" }),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.withTransaction(write(marker));
          yield* sql`SELECT body FROM messages ORDER BY body DESC`;
          return yield* Effect.promise(() => markedFiles(directory));
        }),
      );
      expect(live).toEqual({ names: ["mirror.db", "mirror.db-shm", "mirror.db-wal"], marked: [] });
      expect(await markedFiles(directory)).toEqual({ names: ["mirror.db"], marked: [] });
      const closed = await hashes(directory);
      expect(await refusalOf(optionsOf(file, { key: keyOf(2) }))).toMatchObject({ _tag: "StoreRefused", reason: "KeyRejected" });
      expect(await refusalOf(optionsOf(file, { key: undefined }))).toMatchObject({ _tag: "StoreRefused", reason: "KeyMissing" });
      expect(carrier.stats()).toEqual(baseline);
      expect(await hashes(directory)).toEqual(closed);
      expect(await withStore(optionsOf(file), Effect.all([bodies, hits("plaintext"), hits("aintex")]))).toEqual([[marker], [1], [1]]);
    });
  });
});

describe("existing-only acquisition", () => {
  test("only a fresh generation creates a file, and both missing-file cases leave the path absent", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      expect(await refusalOf(optionsOf(file))).toMatchObject({ _tag: "StoreRefused", reason: "StoreMissing" });
      expect(await readdir(directory)).toEqual([]);
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      expect(fs.existsSync(file)).toBe(true);
      await rm(file);
      expect(await refusalOf(optionsOf(file))).toMatchObject({ _tag: "StoreRefused", reason: "StoreMissing" });
      expect(await readdir(directory)).toEqual([]);
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      const created = await hashes(directory);
      expect(await refusalOf(optionsOf(file, { generation: "fresh" }))).toMatchObject({ _tag: "StoreRefused", reason: "StoreExists" });
      expect(await hashes(directory)).toEqual(created);
    });
  });

  test("a fresh open in a missing directory fails with its native codes, not as an existing store", async () => {
    await scratch(async (directory) => {
      const refusal = await refusalOf(optionsOf(path.join(directory, "absent", "store.db"), { generation: "fresh" }));
      expect(refusal).toMatchObject({ _tag: "SqlError", reason: { _tag: "ConnectionError", cause: { code: 14, extendedCode: 14, operation: "create", osErrno: expect.any(Number) } } });
      expect(await readdir(directory)).toEqual([]);
    });
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a retained store in an unreadable directory fails with its native codes, not as a missing store", async () => {
    await scratch(async (directory) => {
      const parent = path.join(directory, "locked");
      await mkdir(parent);
      const file = path.join(parent, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      await chmod(parent, 0o000);
      try {
        expect(await refusalOf(optionsOf(file))).toMatchObject({ _tag: "SqlError", reason: { _tag: "ConnectionError", cause: { code: 14, operation: "open", osErrno: expect.any(Number) } } });
      } finally {
        await chmod(parent, 0o700);
      }
    });
  });

  const creation = (file: string) => Effect.runPromise(Effect.exit(create(optionsOf(file))).pipe(Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)));

  test("a store created beside the write-ahead log of a lost one opens empty", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), Effect.andThen(write("lost"), Effect.promise(() => copyFile(`${file}-wal`, `${file}.log`))));
      await rm(file);
      await rename(`${file}.log`, `${file}-wal`);
      expect(Exit.isSuccess(await creation(file))).toBe(true);
      expect(await withStore(optionsOf(file), bodies)).toEqual([]);
    });
  });

  test.each([
    ["is empty", async (file: string) => writeFile(file, "")],
    ["has a damaged first page", async (file: string) => damaged(file, 512, 4096)],
    ["has damage behind the first page", async (file: string) => damaged(file, 4096)],
  ] as const)("a store that %s counts as damaged, not as one of another version, and stays as it is", async (_, damage) => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), Effect.forEach(Array.from({ length: 40 }, (_, index) => `${index} ${"x".repeat(400)}`), write, { discard: true }));
      await damage(file);
      const before = await readFile(file);
      const refusal = await Effect.runPromise(Effect.gen(function* () {
        const client = yield* open(optionsOf(file));
        return yield* client`SELECT count(body) FROM messages`;
      }).pipe(Effect.flip, Effect.scoped, Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)));
      const told = refusal instanceof StoreRefused ? refusal.reason : isDamage(refusal) ? "damage" : "other";
      expect({ told: ["Damaged", "KeyRejected", "damage"].includes(told) ? "damaged" : told, same: before.equals(await readFile(file)) }).toEqual({ told: "damaged", same: true });
    });
  });

  const pageBytes = 4096;

  const told = (options: StoreOptions, using: Carrier["Service"] = carrier) =>
    Effect.runPromise(
      Effect.flatMap(open(options), (client) => Effect.provideService(bodies, SqlClient.SqlClient, client)).pipe(
        Effect.match({ onFailure: (error) => (error instanceof StoreRefused ? error.reason : error instanceof SqlError.SqlError ? "SqlError" : "other"), onSuccess: (rows) => `${rows.length} rows` }),
        Effect.scoped,
        Effect.provideService(Carrier, using),
        Effect.provide(Reactivity.layer),
      ),
    );

  const watched = (file: string) => optionsOf(file, { onDamage: () => undefined });

  const markOf = (file: string) => `${file}.suspect`;

  const eachPageDamaged = async (directory: string, seen: (file: string) => Promise<string>) => {
    const file = path.join(directory, "store.db");
    const filled = Effect.gen(function* () {
      yield* Effect.forEach(Array.from({ length: 60 }, (_, index) => `${index} ${"x".repeat(400)}`), write, { discard: true });
      yield* write("y".repeat(20_000));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM messages WHERE id BETWEEN 20 AND 50`;
    });
    await withStore(optionsOf(file, { generation: "fresh" }), filled);
    const whole = await readFile(file);
    const answers = [];
    for (let page = 0; page < whole.length / pageBytes; page += 1) {
      for (const side of ["-wal", "-shm", ".suspect"]) await rm(`${file}${side}`, { force: true });
      await writeFile(file, whole);
      await damaged(file, page * pageBytes, (page + 1) * pageBytes);
      answers.push(await seen(file));
    }
    return answers;
  };

  test("a suspect store opens with all of its rows, or says that it is damaged, whichever page was hit", async () => {
    await scratch(async (directory) => {
      const answers = await eachPageDamaged(directory, async (file) => {
        await writeFile(markOf(file), "");
        return told(watched(file));
      });
      expect(new Set(answers)).toEqual(new Set(["KeyRejected", "Damaged", "30 rows"]));
      expect(answers.filter((answer) => answer === "Damaged").length).toBeGreaterThan(answers.length / 3);
    });
  });

  test("a call that meets a damaged page makes the store suspect, and one that meets none leaves the other pages alone", async () => {
    await scratch(async (directory) => {
      const answers = await eachPageDamaged(directory, async (file) => [await told(watched(file)), fs.existsSync(markOf(file)) ? "suspect" : "trusted", await told(watched(file))].join(", "));
      expect(new Set(answers)).toEqual(new Set(["KeyRejected, trusted, KeyRejected", "Damaged, trusted, Damaged", "SqlError, suspect, Damaged", "30 rows, trusted, 30 rows"]));
    });
  });

  test("a page that a cut write broke opens with all of its rows while the log still has it whole", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), Effect.forEach(["one", "two"], write, { discard: true }));
      const copies = Effect.promise(async () => ({ store: await readFile(file), log: await readFile(`${file}-wal`) }));
      const { store, log } = await withStore(optionsOf(file), Effect.andThen(write("three"), copies));
      const logged = Array.from({ length: (log.length - 32) / (pageBytes + 24) }, (_, frame) => log.readUInt32BE(32 + frame * (pageBytes + 24)));
      const page = logged.find((number) => number > 1 && number * pageBytes <= store.length) ?? 0;
      await writeFile(file, store.fill(0x55, (page - 1) * pageBytes, page * pageBytes));
      await writeFile(markOf(file), "");
      const withoutLog = await told(watched(file));
      await rm(`${file}-shm`, { force: true });
      await writeFile(file, store);
      await writeFile(`${file}-wal`, log);
      const kept = fs.existsSync(markOf(file));
      const withLog = await told(watched(file));
      expect({ page: page > 1, withoutLog, kept, withLog, cleared: !fs.existsSync(markOf(file)) }).toEqual({ page: true, withoutLog: "Damaged", kept: true, withLog: "3 rows", cleared: true });
    });
  });

  test.each([[26, "KeyRejected"], [11, "Damaged"]] as const)("an open that ends with code %s is a loss only if the file can be read, and gets a second try", async (code, loss) => {
    await scratch(async (directory) => {
      const rejecting = (times: number): Carrier["Service"] => {
        let left = times;
        return {
          ...carrier,
          openExisting: (file, key) => {
            left -= 1;
            if (left >= 0) throw Object.assign(new Error("the open failed"), { code, operation: "verify" });
            return carrier.openExisting(file, key);
          },
        };
      };
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      expect([await told(optionsOf(file), rejecting(2)), await told(optionsOf(directory), rejecting(2)), await told(optionsOf(file), rejecting(1))]).toEqual([loss, "SqlError", "1 rows"]);
    });
  });

  const answering = (scripts: ReadonlyArray<readonly [RegExp, "malformed" | ReadonlyArray<ReadonlyArray<string>>]>): Carrier["Service"] => {
    const asked = new Map<unknown, string>();
    return {
      ...carrier,
      prepare: (handle, sql) => {
        const statement = carrier.prepare(handle, sql);
        asked.set(statement, sql);
        return statement;
      },
      values: (statement, params) => {
        const script = scripts.find(([match]) => match.test(asked.get(statement) ?? ""))?.[1];
        if (script === "malformed") throw Object.assign(new Error("database disk image is malformed"), { code: 11, operation: "step" });
        return script === undefined ? carrier.values(statement, params) : script.map((row) => [...row]);
      },
    };
  };

  test("a page that the disk did not give is not a damaged one, although SQLite calls both the same", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      const unreadable = ["HMAC verification failed for page 3", "error reading 4096 bytes from file page 4 at offset 12288"].map((failure) => [failure]);
      const seen = [await told(watched(file), answering([[/FROM ownmcp_store/u, "malformed"]]))];
      await writeFile(markOf(file), "");
      seen.push(await told(watched(file), answering([[/quick_check/u, "malformed"]])));
      seen.push(await told(watched(file), answering([[/quick_check/u, "malformed"], [/cipher_integrity_check/u, unreadable]])));
      const kept = fs.existsSync(markOf(file));
      seen.push(await told(watched(file)));
      expect({ seen, kept, cleared: !fs.existsSync(markOf(file)) }).toEqual({ seen: ["SqlError", "SqlError", "SqlError", "1 rows"], kept: true, cleared: true });
    });
  });

  test("a healthy store opens beside a mark that cannot be removed, and beside one from the file that a backup replaced", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      const backup = await readFile(file);
      await mkdir(markOf(file));
      const stuck = await told(watched(file));
      await rm(markOf(file), { recursive: true });
      await damaged(file, pageBytes);
      await writeFile(markOf(file), "");
      const broken = await told(watched(file));
      await writeFile(file, backup);
      expect({ stuck, broken, replaced: await told(watched(file)), cleared: !fs.existsSync(markOf(file)) }).toEqual({ stuck: "1 rows", broken: "Damaged", replaced: "1 rows", cleared: true });
    });
  });

  test("a mark that cannot be written changes no answer of the call that met the page", async () => {
    await scratch(async (directory) => {
      const answers = await eachPageDamaged(directory, async (file) => {
        let full = 0;
        const writing = spyOn(fs, "writeFileSync").mockImplementation(() => {
          full += 1;
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        });
        try {
          return `${await told(watched(file))}, ${full}`;
        } finally {
          writing.mockRestore();
        }
      });
      expect(new Set(answers)).toEqual(new Set(["KeyRejected, 0", "Damaged, 0", "SqlError, 1", "30 rows, 0"]));
    });
  });

  test("an empty store is damaged also beside its log, and the log stays", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const log = await withStore(optionsOf(file, { generation: "fresh" }), Effect.andThen(write("kept"), Effect.promise(() => readFile(`${file}-wal`))));
      await writeFile(file, "");
      await writeFile(`${file}-wal`, log);
      expect({ told: await told(optionsOf(file)), size: (await stat(file)).size, same: log.equals(await readFile(`${file}-wal`)) }).toEqual({ told: "Damaged", size: 0, same: true });
    });
  });

  test("a store that cannot be put aside leaves the one from before with its log", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await writeFile(`${file}.lost`, "first");
      await writeFile(`${file}.lost-wal`, "the log of first");
      const exit = await Effect.runPromise(Effect.exit(setAside(file)));
      expect({ failed: Exit.isFailure(exit), store: await readFile(`${file}.lost`, "utf8"), log: await readFile(`${file}.lost-wal`, "utf8") }).toEqual({ failed: true, store: "first", log: "the log of first" });
    });
  });

  test("a store that is put aside takes its log along and replaces the one that was put aside before", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const kept = async () => Promise.all((await readdir(directory)).toSorted().map(async (name) => [name, await readFile(path.join(directory, name), "utf8")]));
      const put = async (name: string) => {
        await writeFile(file, name);
        await writeFile(`${file}-shm`, `the index of ${name}`);
        if (name === "first") await writeFile(`${file}-wal`, `the log of ${name}`);
        await Effect.runPromise(setAside(file));
        return kept();
      };
      expect([await put("first"), await put("second")]).toEqual([
        [
          ["store.db.lost", "first"],
          ["store.db.lost-wal", "the log of first"],
        ],
        [["store.db.lost", "second"]],
      ]);
    });
  });

  test("a store never has its name while the log of a lost one lies beside it, so an end in the middle leaves the store missing", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const keptLog = path.join(directory, "store.db.lost-1-wal");
      await writeFile(`${file}-wal`, "the log of the lost store");
      const renamed = fs.renameSync;
      const seen: Array<{ readonly store: boolean; readonly oldLog: boolean }> = [];
      const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        renamed(from, to);
        seen.push({ store: fs.existsSync(file), oldLog: fs.existsSync(`${file}-wal`) });
      });
      try {
        await Effect.runPromise(create({ ...optionsOf(file), keptLog }).pipe(Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)));
      } finally {
        spy.mockRestore();
      }
      expect({ seen, kept: await readFile(keptLog, "utf8") }).toEqual({
        seen: [
          { store: false, oldLog: false },
          { store: true, oldLog: false },
        ],
        kept: "the log of the lost store",
      });
    });
  });

  test("a store created aside takes over a cut attempt, and a second creation refuses the path and keeps its rows", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "new", "store.db");
      await mkdir(path.dirname(file));
      await writeFile(`${file}.partial`, "cut");
      await writeFile(`${file}.partial-journal`, "cut");
      expect(Exit.isSuccess(await creation(file))).toBe(true);
      await withStore(optionsOf(file), write("kept"));
      const again = await creation(file);
      expect(Exit.isFailure(again) ? Cause.squash(again.cause) : undefined).toMatchObject({ _tag: "StoreRefused", reason: "StoreExists" });
      expect({ rows: await withStore(optionsOf(file), bodies), files: await readdir(path.dirname(file)) }).toEqual({ rows: ["kept"], files: ["store.db"] });
    });
  });

  test("refusals before the open change no file, a wrong or swapped key fails, and the right key recovers rows and hits", async () => {
    await scratch(async (directory) => {
      const first = path.join(directory, "first.db");
      const second = path.join(directory, "second.db");
      await withStore(optionsOf(first, { generation: "fresh" }), write("first committed"));
      await withStore(optionsOf(second, { generation: "fresh", key: keyOf(2), identity: "account-b" }), write("second committed"));
      const closed = await hashes(directory);
      const baseline = carrier.stats();
      expect(await refusalOf(optionsOf(first, { key: undefined }))).toMatchObject({ reason: "KeyMissing" });
      expect(await refusalOf(optionsOf(first, { key: new Uint8Array(16) }))).toMatchObject({ reason: "KeyMalformed" });
      expect(await refusalOf(optionsOf(first, { key: new Uint8Array(33) }))).toMatchObject({ reason: "KeyMalformed" });
      expect(await refusalOf(optionsOf(first, { key: keyOf(3) }))).toMatchObject({ reason: "KeyRejected" });
      expect(await hashes(directory)).toEqual(closed);
      expect(carrier.stats()).toEqual(baseline);
      const swapped = await withStore(
        optionsOf(second, { key: keyOf(2), identity: "account-b" }),
        Effect.gen(function* () {
          const before = yield* bodies;
          const refusal = yield* Effect.promise(() => refusalOf(optionsOf(first, { key: keyOf(2) })));
          return { before, refusal, after: yield* bodies };
        }),
      );
      expect(swapped).toMatchObject({ before: ["second committed"], refusal: { reason: "KeyRejected" }, after: ["second committed"] });
      expect(await refusalOf(optionsOf(second, { identity: "account-b" }))).toMatchObject({ reason: "KeyRejected" });
      expect(await withStore(optionsOf(first), Effect.all([bodies, hits("committed")]))).toEqual([["first committed"], [1]]);
    });
  });

  test("an unknown identity, a future schema and an unknown history start no migration and receive zero writes", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const extra = Effect.flatMap(SqlClient.SqlClient, (sql) => sql`CREATE TABLE extra (id INTEGER PRIMARY KEY)`);
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      await withStore(optionsOf(file, { migrations: { ...migrations, "2_extra": extra } }), Effect.void);
      const closed = await hashes(directory);
      let ran = 0;
      const spy = Effect.sync(() => {
        ran += 1;
      });
      expect(await refusalOf(optionsOf(file, { identity: "account-b", migrations: { ...migrations, "2_extra": extra, "3_spy": spy } }))).toMatchObject({ reason: "IdentityMismatch" });
      expect(await refusalOf(optionsOf(file, { migrations: { ...migrations, "3_spy": spy } }))).toMatchObject({ reason: "UnknownHistory" });
      expect(await refusalOf(optionsOf(file, { migrations: { ...migrations, "2_other": extra, "3_spy": spy } }))).toMatchObject({ reason: "UnknownHistory" });
      expect(await refusalOf(optionsOf(file))).toMatchObject({ reason: "FutureSchema" });
      expect(ran).toBe(0);
      expect(await hashes(directory)).toEqual(closed);
    });
  });
});

describe("kill with the mirror open", () => {
  test.each(["wal", "delete"] as const)("in %s mode keeps the committed rows and hits and drops the unfinished batch", async (journal) => {
    await scratch(async (directory) => {
      const file = path.join(directory, "kill.db");
      const committed = await killedAt(file, journal, "commit");
      expect(committed.report).toEqual({ phase: "commit", tempStore: 2 });
      if (journal === "wal") expect((await stat(`${file}-wal`)).size).toBeGreaterThan(0);
      const partial = await killedAt(file, journal, "partial");
      expect(partial.report).toEqual({ phase: "partial", tempStore: 2 });
      expect(partial.files).toContain(journal === "wal" ? "kill.db-wal" : "kill.db-journal");
      const reopened = await withStore(optionsOf(file, { journal }), Effect.all([bodies, hits("checkpointed"), hits("eckpoint"), hits("walonly"), hits("partial"), tempStore]));
      expect(reopened).toEqual([["checkpointed marker", "walonly marker"], [1], [1], [2], [], 2]);
    });
  });
});

describe("transactions", () => {
  test("a duplicate UNIQUE value reaches the caller as a unique violation", async () => {
    await scratch(async (directory) => {
      const failure = await withStore(
        optionsOf(path.join(directory, "store.db"), { generation: "fresh" }),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE tags (name TEXT UNIQUE)`;
          yield* sql`INSERT INTO tags (name) VALUES ('a')`;
          return yield* Effect.flip(sql`INSERT INTO tags (name) VALUES ('a')`);
        }),
      );
      expect(failure).toMatchObject({ _tag: "SqlError", reason: { _tag: "UniqueViolation" } });
    });
  });

  test("rolled-back middle and inner savepoints drop their rows and wakes, and the outer row and its one wake survive alone", async () => {
    await scratch(async (directory) => {
      const result = await withStore(
        optionsOf(path.join(directory, "store.db"), { generation: "fresh" }),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const wakes: Array<string> = [];
          const step = (name: string) => Effect.andThen(write(name), sql.afterCommit(Effect.sync(() => void wakes.push(name))));
          const abandoned = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.ignore(sql.withTransaction(Effect.andThen(effect, Effect.fail("abandoned"))));
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* step("outer");
              yield* abandoned(Effect.andThen(step("middle"), sql.withTransaction(step("inner"))));
              yield* sql.withTransaction(abandoned(step("lone inner")));
            }),
          );
          return { rows: yield* bodies, wakes, inner: yield* hits("inner") };
        }),
      );
      expect(result).toEqual({ rows: ["outer"], wakes: ["outer"], inner: [] });
    });
  });

  test("interleaved writers serialize, and a cancelled queued borrower and an interrupted transaction leave a clean connection", async () => {
    await scratch(async (directory) => {
      const result = await withStore(
        optionsOf(path.join(directory, "store.db"), { generation: "fresh" }),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* write("first");
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                yield* write("second");
              }),
            ),
          );
          yield* Deferred.await(started);
          const queued = yield* Effect.forkChild(write("queued"));
          const reader = yield* Effect.forkChild(bodies);
          yield* Effect.sleep("20 millis");
          yield* Fiber.interrupt(queued);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          const seen = yield* Fiber.join(reader);
          const entered = yield* Deferred.make<void>();
          const interrupted = yield* Effect.forkChild(sql.withTransaction(Effect.andThen(write("interrupted"), Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))));
          yield* Deferred.await(entered);
          yield* Fiber.interrupt(interrupted);
          yield* sql.withTransaction(write("after"));
          return { seen, rows: yield* bodies };
        }),
      );
      expect(result).toEqual({ seen: ["first", "second"], rows: ["first", "second", "after"] });
    });
  });

  test("a failed deferred commit and a failed migration leave no change and no wake, and the next transaction runs clean", async () => {
    await scratch(async (directory) => {
      const links = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE parents (id INTEGER PRIMARY KEY)`;
        yield* sql`CREATE TABLE children (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parents (id) DEFERRABLE INITIALLY DEFERRED)`;
      });
      const result = await withStore(
        optionsOf(path.join(directory, "commit.db"), { generation: "fresh", migrations: { ...migrations, "2_links": links } }),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const wakes: Array<string> = [];
          yield* sql`PRAGMA foreign_keys = ON`;
          const failure = yield* Effect.flip(sql.withTransaction(Effect.andThen(sql`INSERT INTO children (parent) VALUES (7)`, sql.afterCommit(Effect.sync(() => void wakes.push("orphan"))))));
          yield* sql.withTransaction(write("after"));
          const children = yield* sql<{ readonly count: number }>`SELECT count(*) AS count FROM children`;
          return { failure, wakes, children, rows: yield* bodies };
        }),
      );
      expect(result).toMatchObject({ failure: { _tag: "SqlError", reason: { _tag: "ConstraintError" } }, wakes: [], children: [{ count: 0 }], rows: ["after"] });
      const file = path.join(directory, "migration.db");
      const broken = Effect.andThen(
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql`CREATE TABLE broken (id INTEGER PRIMARY KEY)`),
        Effect.fail("the migration breaks"),
      );
      expect(await refusalOf(optionsOf(file, { generation: "fresh", migrations: { ...migrations, "2_broken": broken } }))).toMatchObject({ _tag: "MigrationError" });
      const restarted = await withStore(
        optionsOf(file),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_schema WHERE name IN ('messages', 'broken') ORDER BY name`;
          const history = yield* sql<{ readonly migration_id: number }>`SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id`;
          return { tables, history };
        }),
      );
      expect(restarted).toEqual({ tables: [{ name: "messages" }], history: [{ migration_id: 1 }] });
    });
  });

  test("two prepared multi-key merges with binary values race to 2, a failed change leaves both at 2, and a restart sees whole batches", async () => {
    await scratch(async (directory) => {
      const pairs = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE pairs (key TEXT PRIMARY KEY, value BLOB NOT NULL)`;
        yield* sql`INSERT INTO pairs (key, value) VALUES ('a', x'00'), ('b', x'00')`;
      });
      const options = optionsOf(path.join(directory, "pairs.db"), { migrations: { ...migrations, "2_pairs": pairs } });
      const values = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly key: string; readonly value: Uint8Array }>`SELECT key, value FROM pairs ORDER BY key`;
      });
      const merge = (abandon: boolean) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* values;
              yield* Effect.yieldNow;
              for (const { key, value } of rows) yield* sql`UPDATE pairs SET value = ${new Uint8Array([(value[0] ?? 0) + 1])} WHERE key = ${key}`;
              if (abandon) return yield* Effect.fail("abandoned");
              return rows.map(({ value }) => value[0]);
            }),
          );
        });
      const raced = await withStore(
        { ...options, generation: "fresh" },
        Effect.gen(function* () {
          const seen = yield* Effect.all([merge(false), merge(false)], { concurrency: "unbounded" });
          const failure = yield* Effect.flip(merge(true));
          return { seen: seen.toSorted((left, right) => (left[0] ?? 0) - (right[0] ?? 0)), failure, values: yield* values };
        }),
      );
      const twice = [
        { key: "a", value: new Uint8Array([2]) },
        { key: "b", value: new Uint8Array([2]) },
      ];
      expect(raced).toEqual({ seen: [[0, 0], [1, 1]], failure: "abandoned", values: twice });
      expect(await withStore(options, values)).toEqual(twice);
    });
  });
});

describe("generations", () => {
  test("a closed generation's client refuses use, and repeated leases and failed opens return the carrier to its baseline", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      const baseline = carrier.stats();
      for (let round = 0; round < 10; round++) {
        expect(await withStore(optionsOf(file), bodies)).toEqual(["kept"]);
        expect(await refusalOf(optionsOf(file, { key: keyOf(4) }))).toMatchObject({ reason: "KeyRejected" });
      }
      expect(carrier.stats()).toEqual(baseline);
      const stale = await withStore(
        optionsOf(file),
        Effect.gen(function* () {
          return yield* SqlClient.SqlClient;
        }),
      );
      expect(await Effect.runPromise(Effect.flip(stale`SELECT body FROM messages`))).toMatchObject({ _tag: "SqlError" });
      expect(carrier.stats()).toEqual(baseline);
    });
  });

  test("refusals and native errors carry no key material", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      const wrong = keyOf(5);
      const refusal = await refusalOf(optionsOf(file, { key: wrong }));
      const native = (() => {
        try {
          return carrier.openExisting(file, wrong);
        } catch (cause) {
          return cause;
        }
      })();
      const text = [refusal, native].map((error) => `${String(error)} ${JSON.stringify(error)} ${error instanceof Error ? error.stack : ""}`).join("\n");
      const hex = Buffer.from(wrong).toString("hex");
      for (const material of [hex, hex.toUpperCase(), Array.from(wrong).join(","), "x'"]) expect(text).not.toContain(material);
      expect(refusal).toMatchObject({ reason: "KeyRejected" });
    });
  });
});
