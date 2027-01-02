import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError } from "effect/sql";
import { TestClock } from "effect/testing";
import { Carrier } from "./carrier.ts";
import { create, isDamage, open, readOpened, type StoreOptions, StoreRefused } from "./store.ts";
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

describe("a connection for reading", () => {
  test("a reader keeps its cut while a writer commits, sees the write after it, and writes nothing itself, inside and outside of a transaction", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const seen = await withStore(
        optionsOf(file, { generation: "fresh" }),
        Effect.gen(function* () {
          yield* write("first");
          const reader = yield* readOpened(optionsOf(file));
          const reading = Effect.provideService(bodies, SqlClient.SqlClient, reader);
          const refused = Effect.map(Effect.exit(Effect.provideService(write("refused"), SqlClient.SqlClient, reader)), Exit.isFailure);
          const cut = yield* reader.withTransaction(
            Effect.gen(function* () {
              const before = yield* reading;
              const committed = Exit.isSuccess(yield* Effect.exit(write("second")));
              return { before, committed, after: yield* reading, refused: yield* refused };
            }),
          ).pipe(Effect.orElseSucceed(() => "the transaction of the reader did not begin"));
          return { cut, later: yield* reading, refused: yield* refused, writer: yield* bodies };
        }),
      );
      expect(seen).toEqual({ cut: { before: ["first"], committed: true, after: ["first"], refused: true }, later: ["first", "second"], refused: true, writer: ["first", "second"] });
    });
  });

  test("a store that waits for a migration opens for reading as it is, and a missing one or one of another account stays closed", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const reading = (options: StoreOptions) =>
        Effect.runPromise(Effect.match(Effect.flatMap(readOpened(options), (sql) => Effect.provideService(bodies, SqlClient.SqlClient, sql)), { onFailure: (error) => (error instanceof StoreRefused ? error.reason : error._tag), onSuccess: (rows) => rows }).pipe(Effect.scoped, Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)));
      const missing = await reading(optionsOf(file));
      await withStore(optionsOf(file, { generation: "fresh" }), write("first"));
      const later = { ...migrations, "2_later": Effect.flatMap(SqlClient.SqlClient, (sql) => sql`DELETE FROM messages`) };
      expect({ missing, other: await reading(optionsOf(file, { identity: "account-b" })), waiting: await reading(optionsOf(file, { migrations: later })) }).toEqual({ missing: "StoreMissing", other: "IdentityMismatch", waiting: ["first"] });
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

  const heldAlone = (file: string) => {
    const other = carrier.openExisting(file, keyOf(1));
    const ran = (statement: string) => {
      const prepared = carrier.prepare(other, statement);
      carrier.all(prepared, []);
      carrier.finalize(prepared);
    };
    ran("PRAGMA journal_mode = DELETE");
    ran("BEGIN EXCLUSIVE");
    return () => {
      ran("COMMIT");
      carrier.close(other);
    };
  };

  test("a store that another connection has for itself opens with its rows once that one lets go, and the thread runs on until then", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "mirror.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      const letGo = heldAlone(file);
      const steps: Array<string> = [];
      setTimeout(() => {
        steps.push("let go");
        letGo();
      }, 200);
      const rows = await withStore(optionsOf(file), Effect.tap(bodies, () => Effect.sync(() => steps.push("open"))));
      expect({ rows, steps }).toEqual({ rows: ["kept"], steps: ["let go", "open"] });
    });
  });

  test("a store that another connection keeps for itself fails as locked at the end of the wait, and opens after it", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "mirror.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      const letGo = heldAlone(file);
      const baseline = carrier.stats();
      expect(await refusalOf(optionsOf(file, { within: { opensWithin: 60 } }))).toMatchObject({ _tag: "SqlError", reason: { _tag: "LockTimeoutError", operation: "open" } });
      expect(carrier.stats()).toEqual(baseline);
      letGo();
      expect(await withStore(optionsOf(file), bodies)).toEqual(["kept"]);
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

  const filled = Effect.forEach(Array.from({ length: 60 }, (_, index) => `${index} ${"x".repeat(400)}`), write, { discard: true });

  const thinned = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM messages WHERE id BETWEEN 20 AND 50`;
  });

  const eachPageDamaged = async (directory: string, seen: (file: string) => Promise<string>) => {
    const file = path.join(directory, "store.db");
    await withStore(optionsOf(file, { generation: "fresh" }), Effect.andThen(filled, Effect.andThen(write("y".repeat(20_000)), thinned)));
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

  test("a store that holds an older state of one page is damaged once a call met it, although each page verifies", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), filled);
      const older = await readFile(file);
      await withStore(optionsOf(file), Effect.andThen(thinned, write("y".repeat(20_000))));
      const newer = await readFile(file);
      const answers = [];
      for (let at = 0; at < older.length; at += pageBytes) {
        const page = older.subarray(at, at + pageBytes);
        if (page.equals(newer.subarray(at, at + pageBytes))) continue;
        for (const side of ["-wal", "-shm", ".suspect"]) await rm(`${file}${side}`, { force: true });
        await writeFile(file, Buffer.concat([newer.subarray(0, at), page, newer.subarray(at + pageBytes)]));
        answers.push([await told(watched(file)), await told(watched(file))].join(", "));
      }
      expect(answers.filter((answer) => answer.endsWith("SqlError"))).toEqual([]);
      expect(answers).toContain("SqlError, Damaged");
    });
  });

  const besideLog = async (file: string, rows: ReadonlyArray<string>) => {
    await withStore(optionsOf(file, { generation: "fresh" }), Effect.forEach(rows, write, { discard: true }));
    const copies = Effect.promise(async () => ({ store: await readFile(file), log: await readFile(`${file}-wal`) }));
    return withStore(optionsOf(file), Effect.andThen(write("three"), copies));
  };

  const cutWrite = async (file: string) => {
    const { store, log } = await besideLog(file, ["one", "two"]);
    const logged = Array.from({ length: (log.length - 32) / (pageBytes + 24) }, (_, frame) => log.readUInt32BE(32 + frame * (pageBytes + 24)));
    const page = logged.find((number) => number > 1 && number * pageBytes <= store.length) ?? 0;
    return { page, store: store.fill(0x55, (page - 1) * pageBytes, page * pageBytes), log };
  };

  test("a page that a cut write broke opens with all of its rows while the log still has it whole", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const { page, store, log } = await cutWrite(file);
      await writeFile(file, store);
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

  test("a page that a cut write broke is no damage while the log has it whole, also when the look ends early and a reader or the memory keeps the log apart", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const { page, store, log } = await cutWrite(file);
      const cut = async () => {
        for (const side of ["-wal", "-shm"]) await rm(`${file}${side}`, { force: true });
        await writeFile(file, store);
        await writeFile(`${file}-wal`, log);
        await writeFile(markOf(file), "");
      };
      const early = [/^PRAGMA integrity_check/u, "out of memory"] as const;
      await cut();
      const seen = { early: await told(watched(file), answering([early])), memory: "", reader: "", kept: false, next: "" };
      await cut();
      seen.memory = await told(watched(file), answering([early, [/wal_checkpoint/u, "out of memory"]]));
      await cut();
      const reader = carrier.openExisting(file, keyOf(1));
      const reading = carrier.prepare(reader, "BEGIN");
      carrier.values(reading, []);
      carrier.finalize(reading);
      const rows = carrier.prepare(reader, "SELECT count(*) FROM messages");
      carrier.values(rows, []);
      carrier.finalize(rows);
      await withStore(optionsOf(file), write("four"));
      seen.reader = await told(watched(file), answering([early]));
      seen.kept = fs.existsSync(markOf(file));
      carrier.close(reader);
      seen.next = await told(watched(file));
      expect({ page: page > 1, seen, cleared: !fs.existsSync(markOf(file)) }).toEqual({ page: true, seen: { early: "SqlError", memory: "SqlError", reader: "SqlError", kept: true, next: "4 rows" }, cleared: true });
    });
  });

  test.each([["between two pages", 0], ["inside a page", 1000]] as const)("a store that was cut short %s is damaged also beside its log, which no longer fits into it", async (_, more) => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const { store, log } = await besideLog(file, Array.from({ length: 40 }, () => "y".repeat(8_000)));
      const left = Math.floor(store.length / pageBytes / 2) * pageBytes + more;
      await rm(`${file}-shm`, { force: true });
      await writeFile(file, store.subarray(0, left));
      await writeFile(`${file}-wal`, log);
      await writeFile(markOf(file), "");
      expect({ fits: store.length - left < log.length + 65_536, told: await told(watched(file)) }).toEqual({ fits: false, told: "Damaged" });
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

  const failures = { malformed: [11, "database disk image is malformed"], "out of memory": [7, "out of memory"] } as const;

  const answering = (scripts: ReadonlyArray<readonly [RegExp, keyof typeof failures | ReadonlyArray<ReadonlyArray<string>>]>, times = Number.POSITIVE_INFINITY): Carrier["Service"] => {
    const asked = new Map<unknown, string>();
    let left = times;
    return {
      ...carrier,
      prepare: (handle, sql) => {
        const statement = carrier.prepare(handle, sql);
        asked.set(statement, sql);
        return statement;
      },
      values: (statement, params) => {
        const script = left > 0 ? scripts.find(([match]) => match.test(asked.get(statement) ?? ""))?.[1] : undefined;
        if (script !== undefined) left -= 1;
        if (script === undefined) return carrier.values(statement, params);
        if (typeof script !== "string") return script.map((row) => [...row]);
        const [code, message] = failures[script];
        throw Object.assign(new Error(message), { code, operation: "step" });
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
      seen.push(await told(watched(file), answering([[/^PRAGMA integrity_check/u, "malformed"]], 1)));
      await writeFile(markOf(file), "");
      seen.push(await told(watched(file), answering([[/^PRAGMA integrity_check/u, "malformed"], [/cipher_integrity_check/u, unreadable]])));
      const kept = fs.existsSync(markOf(file));
      seen.push(await told(watched(file)));
      expect({ seen, kept, cleared: !fs.existsSync(markOf(file)) }).toEqual({ seen: ["SqlError", "1 rows", "SqlError", "1 rows"], kept: true, cleared: true });
    });
  });

  test("a second look on a new connection decides about a store whose pages all verify, unless its log cannot be moved into it", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      const looks = async (answer: "malformed" | string, times?: number, moved: ReadonlyArray<readonly [RegExp, "out of memory"]> = []) => {
        await writeFile(markOf(file), "");
        return told(watched(file), answering([[/^PRAGMA integrity_check/u, answer === "malformed" ? answer : [[answer]]], ...moved], times));
      };
      const broken = "*** in database main ***\nPage 5: never used";
      const seen = { malformed: await looks("malformed"), broken: await looks(broken), once: await looks(broken, 1), index: await looks("row 3 missing from index claim_identity"), content: await looks("NULL value in messages.body") };
      const unread = await looks(broken, undefined, [[/wal_checkpoint/u, "out of memory"]]);
      expect({ ...seen, unread }).toEqual({ malformed: "Damaged", broken: "Damaged", once: "1 rows", index: "Damaged", content: "1 rows", unread: "SqlError" });
    });
  });

  test.each([
    ["the statement fails", "out of memory"],
    ["a page of a table is not read", [["*** in database main ***\nTree 5 page 5: unable to get the page. error code=7\nPage 6: never used"]]],
    ["a page of a long value is not read", [["*** in database main ***\nTree 5 page 5 cell 0: failed to get page 6"], ["wrong # of entries in index claim_identity"]]],
  ] as const)("a look without enough memory, where %s, says nothing about the store, and the next one with memory opens it", async (_, answer) => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      await writeFile(markOf(file), "");
      const short = await told(watched(file), answering([[/^PRAGMA integrity_check/u, answer]]));
      const kept = fs.existsSync(markOf(file));
      expect({ short, kept, next: await told(watched(file)), cleared: !fs.existsSync(markOf(file)) }).toEqual({ short: "SqlError", kept: true, next: "1 rows", cleared: true });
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

  test("a mark that cannot be written changes no answer of the call that met the page, and the running engine still learns of it", async () => {
    await scratch(async (directory) => {
      const answers = await eachPageDamaged(directory, async (file) => {
        let full = 0;
        let learned = 0;
        const writing = spyOn(fs, "writeFileSync").mockImplementation(() => {
          full += 1;
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        });
        try {
          return `${await told(optionsOf(file, { onDamage: () => void (learned += 1) }))}, ${full}, ${learned}`;
        } finally {
          writing.mockRestore();
        }
      });
      expect(new Set(answers)).toEqual(new Set(["KeyRejected, 0, 0", "Damaged, 0, 0", "SqlError, 1, 1", "30 rows, 0, 0"]));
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

  const renewal = (file: string, using: Carrier["Service"] = carrier) =>
    Effect.runPromise(Effect.exit(create({ ...optionsOf(file), renewing: true })).pipe(Effect.provideService(Carrier, using), Effect.provide(Layer.merge(Reactivity.layer, TestClock.layer()))));

  const oldFiles = async (directory: string) =>
    Promise.all((await readdir(directory)).filter((name) => name !== "store.db").toSorted().map(async (name) => [name, await readFile(path.join(directory, name), "utf8")]));

  test("a renewal that cannot write the new store leaves the old one with its log in their place", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await writeFile(file, "first");
      await writeFile(`${file}-wal`, "the log of first");
      const full = Object.assign(new Error("database or disk is full"), { code: 13, operation: "step" });
      const exit = await renewal(file, {
        ...carrier,
        create: () => {
          throw full;
        },
      });
      expect({ failed: Exit.isFailure(exit), store: await readFile(file, "utf8"), besides: await oldFiles(directory) }).toEqual({ failed: true, store: "first", besides: [["store.db-wal", "the log of first"]] });
    });
  });

  test("a renewal puts the old store aside with its log, under a name that no earlier one has, also within the same second", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const aside = "store.db.1970-01-01T00-00-00Z";
      const put = async (name: string, logged: boolean) => {
        await writeFile(file, name);
        await writeFile(`${file}-shm`, `the index of ${name}`);
        if (logged) await writeFile(`${file}-wal`, `the log of ${name}`);
        await renewal(file);
        return { rows: await withStore(optionsOf(file), bodies), besides: await oldFiles(directory) };
      };
      const first = [
        [`${aside}.lost`, "first"],
        [`${aside}.lost-wal`, "the log of first"],
      ];
      expect([await put("first", true), await put("second", false)]).toEqual([
        { rows: [], besides: first },
        { rows: [], besides: [[`${aside}-2.lost`, "second"], ...first] },
      ]);
    });
  });

  test.each([
    ["store", [{ store: false, oldLog: true, together: true }, { store: true, oldLog: false, together: true }]],
    ["log alone", [{ store: true, oldLog: false, together: true }]],
  ] as const)("a new store never has its name while the log of a lost %s lies beside it, and an old store never has its new name without its log, wherever a renewal ends", async (left, moves) => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      if (left === "store") await writeFile(file, "the lost store");
      await writeFile(`${file}-wal`, "the log of the lost store");
      const renamed = fs.renameSync;
      const seen: Array<{ readonly store: boolean; readonly oldLog: boolean; readonly together: boolean }> = [];
      const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        renamed(from, to);
        const together = fs.readdirSync(directory).every((name) => !name.endsWith(".lost") || fs.existsSync(path.join(directory, `${name}-wal`)));
        seen.push({ store: fs.existsSync(file), oldLog: fs.existsSync(`${file}-wal`), together });
      });
      try {
        await renewal(file);
      } finally {
        spy.mockRestore();
      }
      expect({ seen, kept: (await oldFiles(directory)).map(([, text]) => text) }).toEqual({ seen: [...moves], kept: left === "store" ? ["the lost store", "the log of the lost store"] : ["the log of the lost store"] });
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
