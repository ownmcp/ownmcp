import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { Deferred, Effect, Fiber, Option, type Scope } from "effect";
import type { Fence } from "./fence.ts";
import { type Handles, type HandlesOptions, StoreRetired } from "./lifetime.ts";
import { search } from "./search.ts";
import {
  first,
  handlesAt,
  liveAtMost,
  type Log,
  makeLog,
  markerBody,
  observation,
  openFence,
  outcome,
  type Provided,
  runLifetime,
  seeded,
  seqs,
  storeFile,
  type Vault,
  vaultOf,
} from "./test/lifetime-support.ts";
import { scratch } from "./test/support.ts";

type Refs = ReadonlyArray<readonly [string, string]>;
type Body<A> = (handles: Handles, context: { readonly log: Log; readonly vault: Vault; readonly fence: Fence; readonly root: string }) => Effect.Effect<A, unknown, Provided | Scope.Scope>;

const scenario = <A>(refs: Refs, body: Body<A>, overrides: Partial<HandlesOptions<unknown, Provided>> = {}) =>
  scratch(async (root) => {
    const log = makeLog();
    const vault = vaultOf(refs);
    const result = await runLifetime(
      log,
      vault,
      Effect.gen(function* () {
        yield* seeded(root, refs);
        const fence = yield* openFence(root, "fresh");
        log.events.splice(0);
        return yield* Effect.scoped(Effect.flatMap(handlesAt(root, fence, refs, log, overrides), (handles) => body(handles, { log, vault, fence, root })));
      }),
    );
    return { result, log };
  });

const ab: Refs = [
  ["a", "g1"],
  ["b", "g1"],
];

const marker = (handles: Handles, account: string) =>
  handles.borrow(account, ({ mirror }) =>
    Effect.gen(function* () {
      const row = yield* mirror.get("message", `marker-${account}-g1`);
      const page = yield* search({ query: "zebra", accounts: [{ account, scopes: ["granted"], mirror }] });
      return { row: row?.body === markerBody(account, "g1"), hits: page.hits.map(({ id }) => id) };
    }),
  );

const held = (handles: Handles, account: string, ready: Deferred.Deferred<void>, write: boolean) =>
  handles.borrow(account, ({ mirror, sql }) =>
    write
      ? sql.withTransaction(Effect.andThen(mirror.put(observation(`held-write-${account}`, "held write")), Effect.andThen(Deferred.succeed(ready, undefined), Effect.never)))
      : Effect.andThen(mirror.get("message", `marker-${account}-g1`), Effect.andThen(Deferred.succeed(ready, undefined), Effect.never)),
  );

const sibling = (handles: Handles, account: string, stop: { stopped: boolean }) =>
  Effect.gen(function* () {
    let ok = 0;
    let failed = 0;
    let n = 0;
    while (!stop.stopped) {
      const id = `sibling-${n++}`;
      const exit = yield* Effect.exit(handles.borrow(account, ({ mirror }) => Effect.andThen(mirror.put(observation(id, "sibling write")), mirror.get("message", id))));
      if (outcome(exit) === "success") ok++;
      else failed++;
      yield* Effect.sleep("1 millis");
    }
    return { ok, failed };
  });

const exits = <A, E>(fibers: ReadonlyArray<Fiber.Fiber<A, E>>) => Effect.forEach(fibers, (fiber) => Effect.map(Fiber.await(fiber), outcome));

const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.map(Effect.timeoutOption(effect, "20 seconds"), Option.getOrUndefined);

describe("mirror handle lifetimes under the admission gate", () => {
  test("two concurrent borrowers of one account share one native handle per open lifetime (P2.3 L1)", async () => {
    const { result, log } = await scenario(ab, (handles) =>
      Effect.all([handles.borrow("a", ({ sql }) => Effect.succeed(sql)), handles.borrow("a", ({ sql }) => Effect.succeed(sql))], { concurrency: 2 }),
    );
    expect(result[0]).toBe(result[1]);
    expect(seqs(log, "open", "a").length).toBe(1);
  });

  test("a disconnect retires two held borrowers and a racing read, closes the one connection before it publishes closed, and a reconnect reads the marker and its hit while B keeps working (P2.3 L2, L6, L7; row 1456 store half)", async () => {
    const { result, log } = await scenario(ab, (handles) =>
      Effect.gen(function* () {
        yield* marker(handles, "a");
        const stop = { stopped: false };
        const b = yield* Effect.forkChild(sibling(handles, "b", stop));
        const ready = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
        const one = yield* Effect.forkChild(held(handles, "a", ready[0], false));
        yield* Deferred.await(ready[0]);
        const two = yield* Effect.forkChild(held(handles, "a", ready[1], true));
        yield* Deferred.await(ready[1]);
        const retiring = yield* Effect.forkChild(handles.retire("a", "Disconnected"));
        yield* Effect.yieldNow;
        const racing = yield* Effect.forkChild(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1")));
        yield* Fiber.join(retiring);
        const status = handles.status("a");
        const borrowers = yield* exits([one, two, racing]);
        yield* handles.connect("a");
        const reopened = yield* marker(handles, "a");
        const heldWrite = yield* handles.borrow("a", ({ mirror }) => mirror.get("message", "held-write-a"));
        stop.stopped = true;
        return { status, borrowers, reopened, heldWrite, sibling: yield* Fiber.join(b), statusAfter: handles.status("a") };
      }),
    );
    const fence = first(log, "fence", "a");
    const interrupt = first(log, "interrupt", "a");
    const close = first(log, "close", "a");
    const published = first(log, "published", "a");
    expect(result.borrowers).toEqual(["StoreRetired", "StoreRetired", "StoreRetired"]);
    expect([fence < interrupt, interrupt < close, close < published, published < first(log, "open", "a", published)]).toEqual([true, true, true, true]);
    expect(fence).toBeGreaterThanOrEqual(0);
    expect(liveAtMost(log, "a")).toBe(1);
    expect(result.status).toBe("closed");
    expect(result.statusAfter).toBe("ready");
    expect(result.reopened).toEqual({ row: true, hits: ["marker-a-g1"] });
    expect(result.heldWrite).toBeUndefined();
    expect(result.sibling.failed).toBe(0);
    expect(result.sibling.ok).toBeGreaterThan(0);
    expect(seqs(log, "open", "b").length).toBe(1);
  });

  test("a borrower whose use finishes during the retirement gets StoreRetired, not its result (P2.3 L2 suppression)", async () => {
    const { result } = await scenario(ab, (handles) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const late = yield* Effect.forkChild(handles.borrow("a", () => Effect.uninterruptible(Effect.andThen(Deferred.succeed(started, undefined), Effect.andThen(Deferred.await(release), Effect.succeed("late result"))))));
        yield* Deferred.await(started);
        const retiring = yield* Effect.forkChild(handles.retire("a", "Disconnected"));
        yield* Effect.sleep("20 millis");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(retiring);
        return yield* Effect.flip(Fiber.join(late));
      }),
    );
    expect(result).toBeInstanceOf(StoreRetired);
  });

  test("a borrower that signals from inside its use is registered before a lock retirement that runs right after, and an unlock readmits the next borrow (P2.3 L3)", async () => {
    const { result, log } = await scenario([["a", "g1"]], (handles, { vault }) =>
      bounded(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          const one = yield* Effect.forkChild(held(handles, "a", ready, false));
          yield* Deferred.await(ready);
          vault.locked.add("a");
          yield* handles.retire("a", "Locked");
          const [heldOutcome] = yield* exits([one]);
          const status = handles.status("a");
          const whileLocked = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))));
          vault.locked.delete("a");
          const unlocked = yield* marker(handles, "a");
          return { heldOutcome, status, whileLocked, unlocked };
        }),
      ),
    );
    expect(result).toEqual({ heldOutcome: "StoreRetired", status: "locked", whileLocked: "StoreRetired", unlocked: { row: true, hits: ["marker-a-g1"] } });
    const interrupt = first(log, "interrupt", "a");
    expect(first(log, "borrow-end", "a", interrupt)).toBeLessThan(first(log, "close", "a", interrupt));
    expect(first(log, "close", "a", interrupt)).toBeLessThan(first(log, "published", "a"));
  });

  test("a lookup that fails while the vault is locked is not cached, so the borrow right after the unlock opens the store (P2.3 L3)", async () => {
    const { result } = await scenario([["a", "g1"]], (handles, { vault }) =>
      Effect.gen(function* () {
        vault.locked.add("a");
        const locked = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))));
        vault.locked.delete("a");
        const unlocked = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))));
        return { locked, unlocked };
      }),
    );
    expect(result).toEqual({ locked: "StoreLocked", unlocked: "success" });
  });

  test("a direct writer retired mid-loop keeps every acknowledged write after the reopen, and its interrupted transaction leaves nothing (P2.3 L5)", async () => {
    const { result } = await scenario(ab, (handles) =>
      bounded(
        Effect.gen(function* () {
          const acks: Array<string> = [];
          let n = 0;
          const enough = yield* Deferred.make<void>();
          const writer = yield* Effect.forkChild(
            handles.borrow("a", ({ mirror, sql }) =>
              Effect.forever(
                Effect.gen(function* () {
                  const id = `writer-${n++}`;
                  yield* sql.withTransaction(Effect.andThen(mirror.put(observation(id, `writer ${id}`)), Effect.sleep("2 millis")));
                  acks.push(id);
                  if (acks.length >= 5) yield* Deferred.succeed(enough, undefined);
                }),
              ),
            ),
          );
          yield* Deferred.await(enough);
          yield* handles.retire("a", "Disconnected");
          const [writerOutcome] = yield* exits([writer]);
          yield* handles.connect("a");
          const present = yield* handles.borrow("a", ({ sql }) => Effect.map(sql<{ readonly id: string }>`SELECT id FROM entity WHERE id LIKE 'writer-%' ORDER BY entry`, (rows) => rows.map(({ id }) => id)));
          return { writerOutcome, missing: acks.filter((id) => !present.includes(id)), extra: present.filter((id) => !acks.includes(id)).length };
        }),
      ),
    );
    expect(result?.writerOutcome).toBe("StoreRetired");
    expect(result?.missing).toEqual([]);
    expect(result?.extra).toBeLessThanOrEqual(1);
  });

  test("a shutdown with held borrowers on two accounts ends every borrower before its store closes, once per open (P2.3 L10)", async () => {
    const fibers: Array<Fiber.Fiber<unknown, unknown>> = [];
    const { log } = await scenario(ab, (handles) =>
      Effect.gen(function* () {
        const ready = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
        fibers.push(yield* Effect.forkDetach(held(handles, "a", ready[0], false)));
        yield* Deferred.await(ready[0]);
        fibers.push(yield* Effect.forkDetach(held(handles, "b", ready[1], true)));
        yield* Deferred.await(ready[1]);
      }),
    );
    expect(await Effect.runPromise(exits(fibers))).toEqual(["StoreRetired", "StoreRetired"]);
    for (const account of ["a", "b"]) {
      expect(Math.max(...seqs(log, "borrow-end", account))).toBeLessThan(Math.min(...seqs(log, "close", account)));
      expect(seqs(log, "open", account).length).toBe(seqs(log, "close", account).length);
    }
  });

  test("the fence row is committed while the held borrower still runs, before any interrupt (P2.3 L11)", async () => {
    const seen: Array<{ readonly fenced: boolean; readonly running: boolean }> = [];
    const probe = { fence: undefined as Fence | undefined, fiber: undefined as Fiber.Fiber<unknown, unknown> | undefined };
    await scenario(
      [["a", "g1"]],
      (handles, { fence }) =>
        Effect.gen(function* () {
          probe.fence = fence;
          const ready = yield* Deferred.make<void>();
          probe.fiber = yield* Effect.forkChild(held(handles, "a", ready, false));
          yield* Deferred.await(ready);
          yield* handles.retire("a", "Disconnected");
        }),
      {
        atFence: () =>
          Effect.gen(function* () {
            const rows = probe.fence === undefined ? [] : yield* Effect.orDie(probe.fence.lifetimes);
            seen.push({ fenced: rows.some(({ account, state }) => account === "a" && state === "fenced"), running: probe.fiber?.pollUnsafe() === undefined });
          }),
      },
    );
    expect(seen).toEqual([{ fenced: true, running: true }]);
  });

  test("the same raw id stays per account, and a signed-out account keeps serving its eligible mirror rows with source and readAt (row 1458 store half)", async () => {
    const { result } = await scenario(ab, (handles) =>
      Effect.gen(function* () {
        const readAt = Date.now();
        yield* handles.borrow("a", ({ mirror }) => mirror.put({ ...observation("c1", "A conversation"), readAt }));
        yield* handles.borrow("b", ({ mirror }) => mirror.put({ ...observation("c1", "B conversation"), readAt }));
        yield* handles.borrow("a", ({ mirror }) => mirror.put({ ...observation("c2", "A cached copy"), retention: { class: "cache", maxAgeMs: 300 } }));
        yield* handles.signOut("a");
        yield* Effect.sleep("400 millis");
        const a = yield* handles.borrow("a", ({ mirror }) => Effect.all([mirror.get("message", "c1"), mirror.get("message", "c2")]));
        const b = yield* handles.borrow("b", ({ mirror }) => mirror.get("message", "c1"));
        return { a, b, session: handles.session("a"), status: handles.status("a"), readAt };
      }),
    );
    expect(result.session).toBe("signed_out");
    expect(result.status).toBe("ready");
    expect([result.a[0]?.body, result.a[0]?.source, result.a[0]?.readAt]).toEqual(["A conversation", "mirror", result.readAt]);
    expect(result.a[1]).toBeUndefined();
    expect(result.b?.body).toBe("B conversation");
  });
});

describe("the erasure seam (row 1457)", () => {
  const child = path.join(import.meta.dir, "test", "erase-child.ts");
  const run = async (root: string, step: string) => {
    const spawned = Bun.spawn([process.execPath, child, root, step], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(spawned.stdout).text(), new Response(spawned.stderr).text(), spawned.exited]);
    return { code, stdout, stderr };
  };

  test("an erase killed after its durable intent completes at the next start after the release, and the retry repeats zero removals (P2.3 L13)", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      const killed = await run(root, "erase");
      expect(killed.code).not.toBe(0);
      expect(killed.stdout).toContain("after-intent");
      const retried = await run(root, "retry");
      expect(retried.code).toBe(0);
      const report: unknown = JSON.parse(retried.stdout.trim().split("\n").at(-1) ?? "{}");
      expect(report).toEqual({ recovered: [2], requested: 0, removals: ["a/g1"], aLog: true, bRow: true });
      expect(existsSync(storeFile(root, "a", "g1"))).toBe(false);
    });
  });
});
