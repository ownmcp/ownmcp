import { describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { Deferred, Effect, Fiber, Logger, Option } from "effect";
import { SqlClient } from "effect/sql";
import { openWithThread, readOpened, type StoreOptions } from "./store.ts";
import { copiedPages, mostLoggedPages, provingPages, waitedPages } from "./store-settings.ts";
import { idleFor, makeStoreThread, type StoreThread, storeWorker } from "./store-thread.ts";
import type { Job, Reply, Request } from "./store-worker.ts";
import { memoryHolds } from "./test/memory.ts";
import { bodies, carrier, keyOf, optionsOf, scratch, withStore, writtenLarge } from "./test/support.ts";

const pageBytes = 4_120;
const pagesOfOne = 200;
const mostTurns = 400;

const pagesOf = (file: string) => (existsSync(`${file}-wal`) ? Math.ceil(statSync(`${file}-wal`).size / pageBytes) : 0);

const turns = (count: number, from = 0) => Array.from({ length: count }, (_, at) => from + at);

const writtenAll = (list: ReadonlyArray<number>) => Effect.forEach(list, writtenLarge, { discard: true });

const filledAbove = <E, R>(file: string, pages: number, write: (turn: number) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    let count = 0;
    while (count < mostTurns && pagesOf(file) <= pages) yield* write(count++);
    expect(pagesOf(file)).toBeGreaterThan(pages);
    return count;
  });

const kept = Effect.map(bodies, (rows) => rows.map((body) => Number.parseInt(body, 10)));

const sound = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO search (search, rank) VALUES ('integrity-check', 1)`;
  return (yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`).map((row) => row.integrity_check);
});

const faulty = (fault: "dies" | "fails" | "hangs") => {
  const started: Array<Worker> = [];
  const worker = () => {
    const next = new Worker(new URL("./test/faulty-worker.ts", import.meta.url), { argv: [fault] });
    started.push(next);
    return next;
  };
  return { started, worker };
};

const holding = (job: Job["_tag"]) => {
  const gate = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const worker = () => {
    const own = storeWorker();
    const send = own.postMessage.bind(own);
    return Object.assign(own, {
      postMessage: (request: Request, transfer: Array<Bun.Transferable>) => {
        if (request.job._tag !== job) return send(request, transfer);
        asked.resolve();
        void gate.promise.then(() => send(request, transfer));
      },
    });
  };
  return { worker, asked: asked.promise, release: gate.resolve };
};

const someTurns = Effect.promise(async () => {
  for (let turn = 0; turn < 50; turn += 1) await new Promise<void>((resolve) => void setImmediate(resolve));
});

const fresh = (file: string, options: Partial<StoreOptions> = {}) => optionsOf(file, { generation: "fresh", ...options });

describe("the log of a store", () => {
  test("stays small while commits follow each other, and is gone at the end", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const outcome = await withStore(fresh(file), Effect.andThen(writtenAll(turns(120)), Effect.all({ pages: Effect.sync(() => pagesOf(file)), kept, sound })));
      expect(outcome.pages).toBeGreaterThan(copiedPages);
      expect(outcome.pages).toBeLessThan(waitedPages + pagesOfOne);
      expect({ kept: outcome.kept, sound: outcome.sound }).toEqual({ kept: turns(120), sound: ["ok"] });
      expect(pagesOf(file)).toBe(0);
      expect(await withStore(optionsOf(file), Effect.all({ kept, sound }))).toEqual({ kept: turns(120), sound: ["ok"] });
    });
  });

  test("grows while a reader holds an older state, and is small again after it", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const outcome = await withStore(
        fresh(file),
        Effect.gen(function* () {
          yield* writtenAll([0]);
          const seen = yield* Effect.scoped(
            Effect.flatMap(readOpened(optionsOf(file)), (read) =>
              read.withTransaction(
                Effect.gen(function* () {
                  const held = Effect.map(read<{ readonly held: number }>`SELECT count(*) AS held FROM messages`, ([row]) => row?.held);
                  const first = yield* held;
                  yield* writtenAll(turns(60, 1));
                  return { first, last: yield* held };
                }),
              ),
            ),
          );
          const pages = pagesOf(file);
          yield* writtenAll(turns(60, 61));
          return { seen, isLonger: pages > waitedPages + pagesOfOne, isSmallAgain: pagesOf(file) <= waitedPages + pagesOfOne, kept: yield* kept };
        }),
      );
      expect(outcome).toEqual({ seen: { first: 1, last: 1 }, isLonger: true, isSmallAgain: true, kept: turns(121) });
    });
  });

  test.each(["dies", "fails", "hangs"] as const)("has a limit, and every commit is saved, while the thread that copies it %s", async (fault) => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const { started, worker } = faulty(fault);
      const start = performance.now();
      const lengths: Array<number> = [];
      const written = Effect.forEach(turns(160), (turn) => Effect.andThen(writtenLarge(turn), Effect.sync(() => lengths.push(pagesOf(file)))), { discard: true });
      const outcome = await withStore(fresh(file, { worker, within: { waitedFor: 100, answersWithin: 1_000 } }), Effect.andThen(written, Effect.all({ kept })));
      expect(performance.now() - start).toBeLessThan(45_000);
      expect(outcome.kept).toEqual(turns(160));
      expect(Math.max(...lengths)).toBeGreaterThan(waitedPages);
      expect(Math.max(...lengths)).toBeLessThan(mostLoggedPages + pagesOfOne);
      expect(started.length).toBeLessThan(5);
      expect(await withStore(optionsOf(file), Effect.all({ kept, sound }))).toEqual({ kept: turns(160), sound: ["ok"] });
    });
  });

  test.each([0, 2, 5, 10, 20])("loses no commit when the process is killed %i ms into a copy", async (pause) => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test", "log-child.ts"), file, String(pause)], { stdout: "pipe", stderr: "pipe" });
      const [output, code] = await Promise.all([child.stdout.text(), child.exited]);
      const told = output.split("\n").filter(Boolean).map(Number);
      expect(code).not.toBe(0);
      expect(told.length).toBeGreaterThan(1);
      expect(pagesOf(file)).toBeGreaterThan(copiedPages - pagesOfOne);
      const after = await withStore(optionsOf(file), Effect.all({ kept, sound }));
      expect(after.sound).toEqual(["ok"]);
      expect(after.kept.slice(0, told.length)).toEqual(told);
    });
  });

  test("makes each write wait above its limit, and nobody else, until the copy is through", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const { worker, release } = holding("Copy");
      const outcome = await withStore(
        fresh(file, { worker, within: { waitedFor: 60_000 } }),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const read = yield* readOpened(optionsOf(file));
          const order: Array<string> = [];
          const told = <A, E, R>(what: string, work: Effect.Effect<A, E, R>) => Effect.tap(work, () => Effect.sync(() => void order.push(what)));
          let count = yield* filledAbove(file, waitedPages, writtenLarge);
          const writes = yield* Effect.forEach(["first write", "second write"], (what) => Effect.forkChild(told(what, writtenLarge(count++))));
          yield* someTurns;
          yield* told("search", sql`SELECT rowid FROM search WHERE search MATCH '"turn 3"'`);
          yield* told("read", read`SELECT count(*) FROM messages`);
          yield* told("small write", sql`INSERT INTO messages (body) VALUES ('small')`);
          release();
          yield* Effect.forEach(writes, Fiber.join);
          return { order: [...order.slice(0, 3), ...order.slice(3).toSorted()], pages: pagesOf(file) };
        }),
      );
      expect(outcome.order).toEqual(["search", "read", "small write", "first write", "second write"]);
    });
  });

  test("lets a write go on after its longest wait while the copy has no answer", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const { worker, release } = holding("Copy");
      const outcome = await withStore(
        fresh(file, { worker, within: { waitedFor: 50 } }),
        Effect.gen(function* () {
          const count = yield* filledAbove(file, waitedPages, writtenLarge);
          const written = yield* Effect.timeoutOption(writtenAll(turns(3, count)), "20 seconds");
          release();
          return { isWritten: Option.isSome(written), isWhole: (yield* kept).length === count + 3 };
        }),
      );
      expect(outcome).toEqual({ isWritten: true, isWhole: true });
    });
  });

  test("stays near its limit while each copy takes longer than a write waits for it", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const worker = () => {
        const own = storeWorker();
        const send = own.postMessage.bind(own);
        return Object.assign(own, { postMessage: (request: Request, transfer: Array<Bun.Transferable>) => void setTimeout(() => send(request, transfer), request.job._tag === "Copy" ? 700 : 0) });
      };
      const lengths: Array<number> = [];
      const written = Effect.forEach(turns(80), (turn) => Effect.andThen(writtenLarge(turn), Effect.sync(() => lengths.push(pagesOf(file)))), { discard: true });
      const outcome = await withStore(fresh(file, { worker, within: { waitedFor: 200 } }), Effect.andThen(written, kept));
      expect(outcome).toEqual(turns(80));
      expect(Math.max(...lengths)).toBeGreaterThan(waitedPages);
      expect(Math.max(...lengths)).toBeLessThan(waitedPages + 20 * pagesOfOne);
    });
  });

  test("is copied by nobody during a proof, however long it takes, and a write above the limit for that time waits for the proof", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const { worker, release } = holding("Prove");
      const outcome = await withStore(
        fresh(file),
        Effect.gen(function* () {
          const { sql, thread } = yield* openWithThread(optionsOf(file, { worker, within: { waitedFor: 60_000, answersWithin: 20 } }));
          const write = (turn: number) => Effect.provideService(writtenLarge(turn), SqlClient.SqlClient, sql);
          const order: Array<string> = [];
          const proof = thread.proven("a").then(() => void order.push("proof"));
          const count = yield* filledAbove(file, provingPages, write);
          const last = yield* Effect.forkChild(Effect.tap(write(count), () => Effect.sync(() => void order.push("write"))));
          yield* someTurns;
          const [log] = yield* sql<{ readonly checkpointed: number }>`PRAGMA wal_checkpoint(NOOP)`;
          release();
          yield* Effect.promise(() => proof);
          yield* Fiber.join(last);
          return { order, copied: log?.checkpointed };
        }),
      );
      expect(outcome).toEqual({ order: ["proof", "write"], copied: 0 });
    });
  }, 120_000);

  test("has its size reported once while its thread gives no answer, and never where the thread answers", async () => {
    await scratch(async (directory) => {
      const reportedOf = (name: string, options: Partial<StoreOptions>, use: (file: string, thread: StoreThread) => Effect.Effect<void>) => {
        const warnings: Array<unknown> = [];
        const listening = Logger.layer([Logger.make(({ message }) => void warnings.push(message))]);
        return withStore(
          fresh(path.join(directory, `other-${name}`)),
          Effect.gen(function* () {
            const file = path.join(directory, name);
            const { sql, thread } = yield* openWithThread(fresh(file, options));
            yield* filledAbove(file, copiedPages, (turn) => Effect.provideService(writtenLarge(turn), SqlClient.SqlClient, sql));
            yield* use(file, thread);
            return [...warnings];
          }).pipe(Effect.provide(listening)),
        );
      };
      const { worker, release } = holding("Copy");
      let bytes = 0;
      const silent = await reportedOf("a.db", { worker, within: { waitedFor: 60_000, answersWithin: 20 } }, (file, thread) =>
        Effect.gen(function* () {
          const copy = thread.copied();
          while (!thread.isGone()) yield* someTurns;
          yield* someTurns;
          bytes = statSync(`${file}-wal`).size;
          release();
          yield* Effect.promise(() => copy);
        }),
      );
      const answering = await reportedOf("b.db", {}, (_file, thread) => Effect.asVoid(Effect.promise(() => thread.copied())));
      expect({ silent, answering }).toEqual({ silent: [[`The background thread of a store gives no answer. The log of the store has ${bytes} bytes.`]], answering: [] });
    });
  }, 120_000);

  test("waits for its copy however long that takes, where the caller asks for it, ends with the caller, and goes on without a thread", async () => {
    await scratch(async (directory) => {
      const filled = (file: string, options: Partial<StoreOptions>) =>
        Effect.gen(function* () {
          const { sql, whole } = yield* openWithThread(fresh(file, options));
          yield* filledAbove(file, waitedPages, (turn) => Effect.provideService(writtenLarge(turn), SqlClient.SqlClient, sql));
          return { sql, whole };
        });
      const uncopied = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly log: number; readonly checkpointed: number }>`PRAGMA wal_checkpoint(NOOP)`, ([row]) => (row === undefined ? undefined : row.log - row.checkpointed));
      const outcome = await withStore(
        fresh(path.join(directory, "other.db")),
        Effect.gen(function* () {
          const { worker, release } = holding("Copy");
          const held = yield* filled(path.join(directory, "a.db"), { worker, within: { waitedFor: 1 } });
          const ended = yield* Effect.forkChild(held.whole);
          const done = yield* Deferred.make<void>();
          yield* Effect.forkChild(Effect.andThen(held.whole, Deferred.succeed(done, undefined)));
          yield* someTurns;
          const during = yield* Deferred.isDone(done);
          yield* Fiber.interrupt(ended);
          release();
          yield* Deferred.await(done);
          const left = yield* uncopied(held.sql);
          const alone = yield* filled(path.join(directory, "b.db"), { worker: faulty("dies").worker });
          yield* alone.whole;
          return { during, left };
        }),
      );
      expect(outcome).toEqual({ during: false, left: 0 });
    });
  });

  test("is copied by the thread once more before that ends", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const copied = await withStore(
        fresh(file),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const thread = makeStoreThread({ addon: carrier.path, file, key: keyOf(1) });
          yield* Effect.promise(() => thread.copied());
          yield* writtenAll([0, 1]);
          const look = Effect.map(sql<{ readonly log: number; readonly checkpointed: number }>`PRAGMA wal_checkpoint(NOOP)`, ([row]) => row !== undefined && row.log > 0 && row.log === row.checkpointed);
          const before = yield* look;
          yield* Effect.promise(() => thread.close());
          return { before, after: yield* look };
        }),
      );
      expect(copied).toEqual({ before: false, after: true });
    });
  });

  test("is copied by a thread that ends when nothing is left to do, and starts again with the next work", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      let started = 0;
      let ended = 0;
      const worker = () => {
        started += 1;
        const next = storeWorker();
        next.addEventListener("close", () => void (ended += 1));
        return next;
      };
      const outcome = await withStore(
        fresh(file, { worker }),
        Effect.gen(function* () {
          yield* writtenAll([0]);
          const atFirst = started;
          yield* writtenAll(turns(20, 1));
          const busy = { started, ended };
          yield* Effect.promise(() => Bun.sleep(idleFor + 2_000));
          const idle = { started, ended };
          yield* writtenAll(turns(20, 21));
          return { atFirst, busy, idle, again: { started, ended }, kept: yield* kept };
        }),
      );
      expect(outcome).toEqual({ atFirst: 0, busy: { started: 1, ended: 0 }, idle: { started: 1, ended: 1 }, again: { started: 2, ended: 1 }, kept: turns(41) });
    });
  });

  test("has a limit, and nobody waits for it without end, while the thread does not answer before its rest", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const { worker, asked, release } = holding("Close");
      const outcome = await withStore(
        fresh(path.join(directory, "other.db")),
        Effect.gen(function* () {
          const { sql, thread, whole } = yield* openWithThread(fresh(file, { worker, within: { waitedFor: 1, answersWithin: 3_000, closedWithin: 20 } }));
          const write = (turn: number) => Effect.provideService(writtenLarge(turn), SqlClient.SqlClient, sql);
          yield* Effect.forEach(turns(10), write, { discard: true });
          yield* Effect.promise(() => asked);
          const count = yield* filledAbove(file, waitedPages, (turn) => write(turn + 10));
          yield* whole;
          const isGone = thread.isGone();
          yield* Effect.forEach(turns(60, count + 10), write, { discard: true });
          return { isGone, pages: pagesOf(file), kept: yield* Effect.provideService(kept, SqlClient.SqlClient, sql), count };
        }),
      ).finally(release);
      expect(outcome).toEqual({ isGone: true, pages: outcome.pages, kept: turns(outcome.count + 70), count: outcome.count });
      expect(outcome.pages).toBeLessThan(mostLoggedPages + pagesOfOne);
    });
  }, 60_000);

  test("does not hold up the end of the store when the thread goes to rest at that moment", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const closes: Array<Promise<void>> = [];
      const worker = () => {
        const own = storeWorker();
        const send = own.postMessage.bind(own);
        return Object.assign(own, {
          postMessage: (request: Request, transfer: Array<Bun.Transferable>) => {
            if (request.job._tag === "Close") closes.push(Bun.sleep(2_000).then(() => send(request, transfer)));
            else send(request, transfer);
          },
        });
      };
      const waited = await withStore(
        fresh(file),
        Effect.gen(function* () {
          yield* writtenLarge(0);
          const thread = makeStoreThread({ addon: carrier.path, file, key: keyOf(1), worker, within: { closedWithin: 30_000 } });
          yield* Effect.promise(() => thread.copied());
          yield* Effect.promise(() => Bun.sleep(idleFor - 1_000));
          const start = performance.now();
          yield* Effect.promise(() => thread.close());
          return performance.now() - start;
        }),
      );
      expect(waited).toBeLessThan(20_000);
      expect(closes.length).toBe(1);
    });
  }, 60_000);

  test("is copied with a key that is gone from the message and from the thread once that has opened the file", async () => {
    await scratch(async (directory) => {
      const left: Array<unknown> = [];
      const sent: Array<number | undefined> = [];
      const worker = () => {
        const own = new Worker(new URL("./test/showing-worker.ts", import.meta.url));
        const send = own.postMessage.bind(own);
        own.addEventListener("message", ({ data }: MessageEvent<Reply & { readonly key?: Uint8Array }>) => void left.push(data.key));
        return Object.assign(own, {
          postMessage: (request: Request, transfer: Array<Bun.Transferable>) => {
            send(request, transfer);
            sent.push(request.place?.key.byteLength);
          },
        });
      };
      const file = path.join(directory, "a.db");
      await withStore(
        fresh(file),
        Effect.gen(function* () {
          yield* writtenLarge(0);
          const thread = makeStoreThread({ addon: carrier.path, file, key: keyOf(1), worker });
          expect(yield* Effect.promise(() => thread.copied())).toEqual({ _tag: "Copied", isWhole: true });
          yield* Effect.promise(() => thread.close());
        }),
      );
      expect({ sent, left: left[0] }).toEqual({ sent: [0, undefined], left: new Uint8Array(32) });
    });
  });

  test.skipIf(process.platform !== "linux")("leaves no more copies of the key in memory after the end of five threads than before", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const key = crypto.getRandomValues(new Uint8Array(32));
      const counts = await withStore(
        fresh(file, { key }),
        Effect.gen(function* () {
          yield* writtenLarge(0);
          const before = memoryHolds(key);
          const threads = turns(5).map(() => makeStoreThread({ addon: carrier.path, file, key }));
          for (const thread of threads) {
            yield* Effect.promise(() => thread.copied());
            yield* Effect.promise(() => thread.close());
          }
          return { before, after: memoryHolds(key), areGone: threads.some((thread) => thread.isGone()) };
        }),
      );
      expect(counts.before).toBeGreaterThan(0);
      expect(counts.after).toBeLessThanOrEqual(counts.before);
      expect(counts.areGone).toBe(false);
    });
  }, 60_000);

  test("leaves the key of the caller as it is", async () => {
    await scratch(async (directory) => {
      const key = Buffer.from(keyOf(1));
      await withStore(fresh(path.join(directory, "a.db"), { key }), writtenAll(turns(12)));
      expect(new Uint8Array(key)).toEqual(keyOf(1));
    });
  });

  test("lets readers come and go while it is copied", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const counts = await withStore(
        fresh(file),
        Effect.gen(function* () {
          const seen: Array<number | undefined> = [];
          for (const turn of turns(60)) {
            yield* writtenLarge(turn);
            for (let reader = 0; reader < 5; reader += 1) {
              seen.push(yield* Effect.scoped(Effect.flatMap(readOpened(optionsOf(file)), (read) => Effect.map(read<{ readonly held: number }>`SELECT count(*) AS held FROM messages`, ([row]) => row?.held))));
            }
          }
          return seen;
        }),
      );
      expect(counts).toEqual(turns(60).flatMap((turn) => Array.from({ length: 5 }, () => turn + 1)));
    });
  });
});
