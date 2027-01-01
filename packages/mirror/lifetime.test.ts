import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Deferred, Effect, Fiber, Option, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { keyFor, ready } from "./credential.ts";
import { changes, entities, head } from "./changelog.ts";
import { type ClassEraser, ClassHeld, type ClassOutcome, makeEraser, mirrorClass, ownedParts } from "./erase.ts";
import type { Fence } from "./fence.ts";
import { StoreLocked } from "./gate.ts";
import { type HandleKey, type Handles, type HandlesOptions, mirrorAcquire, StoreRetired } from "./lifetime.ts";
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
  removeCredential,
  runLifetime,
  seeded,
  seqs,
  storeFile,
  type Vault,
  vaultOf,
} from "./test/lifetime-support.ts";
import { copyFiles } from "./migrate.ts";
import { makeMirror, mirrorMigrations } from "./mirror.ts";
import { makeRotator, published, selectorName, stagedSelectorName } from "./rotation.ts";
import { open, openWithThread, proverOf, readOpened } from "./store.ts";
import { cache, logOf } from "./test/mirror-support.ts";
import { openFilesOf, outlasting } from "./test/outlasting.ts";
import { fixedGrowth, hashes, scratch } from "./test/support.ts";

type Refs = ReadonlyArray<readonly [string, string]>;
type Body<A> = (handles: Handles, context: { readonly log: Log; readonly vault: Vault; readonly fence: Fence; readonly root: string }) => Effect.Effect<A, unknown, Provided | Scope.Scope>;

type Overrides = (context: { readonly fence: Fence; readonly log: Log; readonly root: string }) => Partial<HandlesOptions<unknown, Provided>>;

const scenario = <A>(refs: Refs, body: Body<A>, overrides: Overrides = () => ({})) =>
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
        return yield* Effect.scoped(Effect.flatMap(handlesAt(root, fence, refs, log, overrides({ fence, log, root })), (handles) => body(handles, { log, vault, fence, root })));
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

type Progress = { started: number; failed: number; readonly done: Array<number> };

const sibling = (handles: Handles, account: string, stop: { stopped: boolean }, progress: Progress = { started: 0, failed: 0, done: [] }) =>
  Effect.gen(function* () {
    let n = 0;
    while (!stop.stopped) {
      const round = progress.started++;
      const id = `sibling-${n++}`;
      const exit = yield* Effect.exit(handles.borrow(account, ({ mirror }) => Effect.andThen(mirror.put(observation(id, "sibling write")), mirror.get("message", id))));
      if (outcome(exit) === "success") progress.done.push(round);
      else progress.failed++;
      yield* Effect.sleep("1 millis");
    }
    return { ok: progress.done.length, failed: progress.failed };
  });

const advanced = (progress: Progress) =>
  Effect.gen(function* () {
    const mark = progress.started;
    const deadline = Date.now() + 5000;
    while (!progress.done.some((round) => round >= mark) && Date.now() < deadline) yield* Effect.sleep("1 millis");
    return progress.done.some((round) => round >= mark) && progress.failed === 0;
  });

const slowBorrower = (handles: Handles, account: string) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkDetach(handles.borrow(account, () => Effect.uninterruptible(Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(release)))));
    yield* Deferred.await(started);
    return { fiber, release: Effect.asVoid(Deferred.succeed(release, undefined)) };
  });

const read = (handles: Handles, account: string) => Effect.map(Effect.exit(handles.borrow(account, ({ mirror }) => mirror.get("message", `marker-${account}-g1`))), outcome);

const removedBy = (outcomes: ReadonlyArray<ClassOutcome>) => outcomes.reduce((total, outcome) => total + (outcome._tag === "Erased" ? outcome.removed : 0), 0);

const eraserAt = (
  handles: Handles,
  fence: Fence,
  root: string,
  vault: Vault,
  removing: Effect.Effect<void, StoreLocked> = Effect.void,
  afterIntent: Effect.Effect<void> = Effect.void,
  classes: ReadonlyArray<ClassEraser> = [],
) =>
  makeEraser({
    handles,
    fence,
    afterIntent: () => afterIntent,
    classes,
    storeOf: (account, generation) => storeFile(root, account, generation),
    directoryOf: (account) => path.join(root, account),
    removeCredential: (ref) => Effect.andThen(removing, removeCredential(vault)(ref)),
  });

const exits = <A, E>(fibers: ReadonlyArray<Fiber.Fiber<A, E>>) => Effect.forEach(fibers, (fiber) => Effect.map(Fiber.await(fiber), outcome));

const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.map(Effect.timeoutOption(effect, "20 seconds"), Option.getOrUndefined);

describe("mirror handle lifetimes under the admission gate", () => {
  test("two concurrent borrowers of one account share one native handle per open lifetime", async () => {
    let observed: (seen: { readonly same: boolean; readonly opens: number }) => void = () => undefined;
    const seen = new Promise<{ readonly same: boolean; readonly opens: number }>((resolve) => {
      observed = resolve;
    });
    const ran = scenario(ab, (handles, { log }) =>
      Effect.map(Effect.all([handles.borrow("a", ({ sql }) => Effect.succeed(sql)), handles.borrow("a", ({ sql }) => Effect.succeed(sql))], { concurrency: 2 }), ([one, two]) =>
        observed({ same: one === two, opens: seqs(log, "open", "a").length }),
      ),
    );
    expect(await seen).toEqual({ same: true, opens: 2 });
    await ran;
  });

  test("an account admitted while the handles run opens, a second admission keeps its held borrowers within reach of a disconnect, and a retired account stays retired", async () => {
    const { result, log } = await scenario(
      ab,
      (handles) =>
        Effect.gen(function* () {
          yield* handles.admit("b", "g1");
          const slow = yield* slowBorrower(handles, "b");
          const ready = yield* Deferred.make<void>();
          const endless = yield* Effect.forkDetach(held(handles, "b", ready, false));
          yield* Deferred.await(ready);
          yield* handles.admit("b", "g1");
          const again = yield* read(handles, "b");
          yield* slow.release;
          const [finished] = yield* exits([slow.fiber]);
          const retiring = yield* Effect.forkDetach(handles.retire("b", "Disconnected"));
          const disconnected = yield* bounded(Effect.map(Fiber.await(endless), outcome));
          yield* Fiber.interrupt(endless);
          yield* Fiber.await(retiring);
          yield* handles.retire("a", "Disconnected");
          yield* handles.admit("a", "g1");
          return { again, finished, disconnected, retired: yield* read(handles, "a") };
        }),
      () => ({ accounts: [["a", "g1"]] }),
    );
    expect({ result, opens: seqs(log, "open", "b").length }).toEqual({ result: { again: "success", finished: "success", disconnected: "StoreRetired", retired: "StoreRetired" }, opens: 2 });
  });

  test("a disconnect retires two held borrowers and a racing read, closes the one connection before it publishes closed, and a reconnect reads the marker and its hit while B keeps working", async () => {
    const progress: Progress = { started: 0, failed: 0, done: [] };
    const during: Array<boolean> = [];
    const { result, log } = await scenario(
      ab,
      (handles) =>
      Effect.gen(function* () {
        yield* marker(handles, "a");
        const stop = { stopped: false };
        const b = yield* Effect.forkChild(sibling(handles, "b", stop, progress));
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
      () => ({ atFence: (account) => (account === "a" ? Effect.map(advanced(progress), (moved) => void during.push(moved)) : Effect.void) }),
    );
    const fence = first(log, "fence", "a");
    const interrupt = first(log, "interrupt", "a");
    const close = first(log, "close", "a");
    const published = first(log, "published", "a");
    expect(result.borrowers).toEqual(["StoreRetired", "StoreRetired", "StoreRetired"]);
    expect([fence < interrupt, interrupt < close, close < published, published < first(log, "open", "a", published)]).toEqual([true, true, true, true]);
    expect(fence).toBeGreaterThanOrEqual(0);
    expect(liveAtMost(log, "a")).toBe(2);
    expect(result.status).toBe("closed");
    expect(result.statusAfter).toBe("ready");
    expect(result.reopened).toEqual({ row: true, hits: ["marker-a-g1"] });
    expect(result.heldWrite).toBeUndefined();
    expect(during).toEqual([true]);
    expect(result.sibling.failed).toBe(0);
    expect(seqs(log, "open", "b").length).toBe(2);
  });

  test("a borrower whose use finishes during the retirement gets StoreRetired, not its result", async () => {
    const release = Deferred.makeUnsafe<void>();
    const ended = Deferred.makeUnsafe<void>();
    const { result } = await scenario(
      ab,
      (handles) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const late = yield* Effect.forkChild(handles.borrow("a", () => Effect.uninterruptible(Effect.andThen(Deferred.succeed(started, undefined), Effect.andThen(Deferred.await(release), Effect.succeed("late result"))))));
          yield* Deferred.await(started);
          yield* handles.retire("a", "Disconnected");
          return yield* Effect.flip(Fiber.join(late));
        }),
      () => ({
        atFence: () => Deferred.succeed(release, undefined).pipe(Effect.andThen(Deferred.await(ended)), Effect.andThen(Effect.yieldNow)),
        onEvent: (event) => void (event === "borrow-end" && Deferred.doneUnsafe(ended, Effect.void)),
      }),
    );
    expect(result).toBeInstanceOf(StoreRetired);
  });

  test("a borrower that signals from inside its use is registered before a lock retirement that runs right after, and an unlock readmits the next borrow", async () => {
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

  test("a keyring that is not ready refuses the browser of A with its cause and locks A, and a ready keyring admits B and leaves it ready", async () => {
    const { result } = await scenario(ab, (handles, { vault }) =>
      Effect.gen(function* () {
        vault.keyring = { _tag: "Unavailable", cause: "DefaultLocked" };
        const refused = yield* Effect.flip(handles.admitBrowser("a"));
        vault.keyring = ready;
        yield* handles.admitBrowser("b");
        return { refused, status: [handles.status("a"), handles.status("b")] };
      }),
    );
    expect(result).toEqual({ refused: expect.objectContaining({ _tag: "StoreLocked", cause: "DefaultLocked" }), status: ["locked", "ready"] });
  });

  test("a lookup that fails while the vault is locked is not cached, so the borrow right after the unlock opens the store", async () => {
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

  test("a direct writer retired mid-loop keeps every acknowledged write after the reopen, and its interrupted transaction leaves nothing", async () => {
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

  test("a shutdown with held borrowers on two accounts ends every borrower before its store closes, once per open", async () => {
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

  test("the fence row is committed while the held borrower still runs, before any interrupt", async () => {
    const seen: Array<{ readonly fenced: boolean; readonly running: boolean }> = [];
    const probe: { fiber: Fiber.Fiber<unknown, unknown> | undefined } = { fiber: undefined };
    await scenario(
      [["a", "g1"]],
      (handles) =>
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          probe.fiber = yield* Effect.forkChild(held(handles, "a", ready, false));
          yield* Deferred.await(ready);
          yield* handles.retire("a", "Disconnected");
        }),
      ({ fence }) => ({
        atFence: () =>
          Effect.gen(function* () {
            const rows = yield* Effect.orDie(fence.lifetimes);
            seen.push({ fenced: rows.some(({ account, state }) => account === "a" && state === "fenced"), running: probe.fiber?.pollUnsafe() === undefined });
          }),
      }),
    );
    expect(seen).toEqual([{ fenced: true, running: true }]);
  });

  test("the same raw id stays per account, and a signed-out account keeps serving its eligible mirror rows with source and readAt", async () => {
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
  test("a disconnect after a lock retirement, or queued behind one, keeps the store closed after the unlock until connect", async () => {
    const { result } = await scenario(ab, (handles, { vault }) =>
      bounded(
        Effect.gen(function* () {
          vault.locked.add("a");
          yield* handles.retire("a", "Locked");
          yield* handles.retire("a", "Disconnected");
          vault.locked.delete("a");
          const slow = yield* slowBorrower(handles, "b");
          vault.locked.add("b");
          const locking = yield* Effect.forkChild(handles.retire("b", "Locked"), { startImmediately: true });
          const disconnecting = yield* Effect.forkChild(handles.retire("b", "Disconnected"), { startImmediately: true });
          yield* slow.release;
          yield* Fiber.join(locking);
          yield* Fiber.join(disconnecting);
          vault.locked.delete("b");
          const unlocked = { a: yield* read(handles, "a"), b: yield* read(handles, "b"), status: [handles.status("a"), handles.status("b")] };
          yield* handles.connect("a");
          return { unlocked, connected: yield* marker(handles, "a") };
        }),
      ),
    );
    expect(result).toEqual({ unlocked: { a: "StoreRetired", b: "StoreRetired", status: ["closed", "closed"] }, connected: { row: true, hits: ["marker-a-g1"] } });
  });

  test("opening names what the last opening of a store came to, and nothing before the first one, after a disconnect or for a new epoch", async () => {
    const { result } = await scenario(ab, (handles, { vault }) =>
      bounded(
        Effect.gen(function* () {
          const seen: Array<readonly [string, string]> = [];
          const see = (when: string) => Effect.sync(() => void seen.push([when, handles.opening("a")]));
          const reading = (when: string) => Effect.andThen(read(handles, "a"), see(when));
          const key = vault.keys.get("a/g1");
          yield* see("before the first read");
          vault.locked.add("a");
          yield* reading("a locked key");
          vault.locked.delete("a");
          vault.keys.delete("a/g1");
          yield* reading("a missing key");
          if (key !== undefined) vault.keys.set("a/g1", key);
          yield* reading("an opened store");
          vault.locked.add("a");
          yield* handles.retire("a", "Locked");
          yield* see("a store closed by a lock");
          vault.locked.delete("a");
          yield* reading("an unlocked store");
          yield* handles.retire("a", "Disconnected");
          yield* see("a disconnect");
          yield* handles.connect("a");
          yield* see("a connect without a read");
          return { seen, other: handles.opening("b"), stranger: handles.opening("c") };
        }),
      ),
    );
    expect(result).toEqual({
      seen: [
        ["before the first read", "unknown"],
        ["a locked key", "locked"],
        ["a missing key", "key_missing"],
        ["an opened store", "ready"],
        ["a store closed by a lock", "locked"],
        ["an unlocked store", "ready"],
        ["a disconnect", "unknown"],
        ["a connect without a read", "unknown"],
      ],
      other: "unknown",
      stranger: "unknown",
    });
  });

  test("an account keeps deleted text from a cleaning that did not finish until a later one has, also over a lock and a new opening, and a new generation starts without", async () => {
    const rests: Array<{ now: boolean | undefined }> = [];
    const { result } = await scenario(
      ab,
      (handles, { fence, root, vault }) =>
        bounded(
          Effect.gen(function* () {
            const seen: Array<readonly [string, boolean]> = [];
            const see = (when: string, now: boolean | undefined) =>
              Effect.sync(() => {
                const last = rests.at(-1);
                if (last !== undefined) last.now = now;
                seen.push([when, handles.keepsDeletedText("a")]);
              });
            yield* see("before the first read", undefined);
            yield* read(handles, "a");
            yield* see("an opened store", undefined);
            yield* see("a cleaning that did not finish", true);
            vault.locked.add("a");
            yield* handles.retire("a", "Locked");
            yield* see("a store closed by a lock", true);
            vault.locked.delete("a");
            yield* read(handles, "a");
            yield* see("a new opening", undefined);
            yield* see("a cleaning that finished", false);
            yield* see("the next one that did not", true);
            const other = handles.keepsDeletedText("b");
            yield* eraserAt(handles, fence, root, vault).erase("a", [mirrorClass]);
            yield* see("a deletion of the data", true);
            return { seen, other };
          }),
        ),
      ({ root }) => ({
        acquire: (key) => Effect.map(mirrorAcquire((account, generation) => storeFile(root, account, generation))(key), (lifetime) => {
          const rest: { now: boolean | undefined } = { now: undefined };
          if (key.account === "a") rests.push(rest);
          return { ...lifetime, mirror: { ...lifetime.mirror, hasRest: () => rest.now } };
        }),
      }),
    );
    expect(result).toEqual({
      seen: [
        ["before the first read", false],
        ["an opened store", false],
        ["a cleaning that did not finish", true],
        ["a store closed by a lock", true],
        ["a new opening", true],
        ["a cleaning that finished", false],
        ["the next one that did not", true],
        ["a deletion of the data", false],
      ],
      other: false,
    });
  });

  for (const variant of ["disconnect", "erase"] as const) {
    test(`an unlock read whose credential lookup returns after a completed ${variant} stays refused, the fence stays fenced, and A gets no new open`, async () => {
      const { result, log } = await scenario(ab, (handles, { vault, fence, root }) =>
        bounded(
          Effect.gen(function* () {
            vault.locked.add("a");
            yield* handles.retire("a", "Locked");
            vault.locked.delete("a");
            const looked = yield* Deferred.make<void>();
            const proceed = yield* Deferred.make<void>();
            vault.holds.set("a", Effect.andThen(Deferred.succeed(looked, undefined), Deferred.await(proceed)));
            const reading = yield* Effect.forkChild(read(handles, "a"));
            yield* Deferred.await(looked);
            yield* variant === "disconnect" ? handles.retire("a", "Disconnected") : Effect.asVoid(eraserAt(handles, fence, root, vault).erase("a", ["credential", "store", "wal", "shm"]));
            yield* Deferred.succeed(proceed, undefined);
            const refused = yield* Fiber.join(reading);
            const rows = yield* Effect.orDie(fence.lifetimes);
            return { read: refused, status: handles.status("a"), fence: rows.find(({ account }) => account === "a")?.state };
          }),
        ),
      );
      expect(result).toEqual({ read: "StoreRetired", status: "closed", fence: "fenced" });
      expect(seqs(log, "open", "a")).toEqual([]);
    });
  }

  test("a disconnect whose caller is interrupted while a held borrower finishes still closes the store, and connect reopens it", async () => {
    const fenced = Deferred.makeUnsafe<void>();
    const { result } = await scenario(
      ab,
      (handles) =>
        bounded(
          Effect.gen(function* () {
            const slow = yield* slowBorrower(handles, "a");
            const retiring = yield* Effect.forkChild(handles.retire("a", "Disconnected"));
            yield* Deferred.await(fenced);
            yield* Effect.sleep("20 millis");
            const interrupting = yield* Effect.forkChild(Fiber.interrupt(retiring), { startImmediately: true });
            yield* slow.release;
            yield* Fiber.join(interrupting);
            const slowOutcome = outcome(yield* Fiber.await(slow.fiber));
            const status = handles.status("a");
            yield* handles.connect("a");
            return { slowOutcome, status, reopened: yield* marker(handles, "a") };
          }),
        ),
      () => ({ atFence: () => Effect.asVoid(Deferred.succeed(fenced, undefined)) }),
    );
    expect(result).toEqual({ slowOutcome: "StoreRetired", status: "closed", reopened: { row: true, hits: ["marker-a-g1"] } });
  });

  test("a disconnect whose fence write fails leaves the store open for the next borrow and for a later disconnect", async () => {
    const failures = { left: 1 };
    const { result } = await scenario(
      ab,
      (handles) =>
        bounded(
          Effect.gen(function* () {
            const failed = outcome(yield* Effect.exit(handles.retire("a", "Disconnected")));
            const after = yield* read(handles, "a");
            yield* handles.retire("a", "Disconnected");
            return { failed, after, status: handles.status("a") };
          }),
        ),
      ({ fence }) => ({ fence: { ...fence, fenced: (account, epoch) => (failures.left-- > 0 ? Effect.die(new Error("fence write failed")) : fence.fenced(account, epoch)) } }),
    );
    expect(result).toEqual({ failed: "defect", after: "success", status: "closed" });
  });

  test("from the start of a shutdown a connect and a borrow of an already retired account and an admission of a new one are refused while another account drains", async () => {
    const late: Array<string> = [];
    let draining: () => void = () => undefined;
    const drained = new Promise<void>((resolve) => {
      draining = resolve;
    });
    const { log } = await scenario(
      ab,
      (handles) =>
        Effect.gen(function* () {
          const slow = yield* slowBorrower(handles, "b");
          yield* Effect.forkDetach(
            Effect.gen(function* () {
              yield* Effect.promise(() => drained);
              late.push(outcome(yield* Effect.exit(handles.connect("a"))));
              late.push(outcome(yield* Effect.exit(handles.admit("c", "g1"))));
              late.push(yield* read(handles, "a"));
              yield* slow.release;
            }),
          );
        }),
      ({ log }) => ({
        onEvent: (event, account, detail) => {
          log.push(event, account, detail);
          if (event === "interrupt" && account === "b") draining();
        },
      }),
    );
    expect(late).toEqual(["StoreRetired", "StoreRetired", "StoreRetired"]);
    expect(seqs(log, "open", "a")).toEqual([]);
  });
});

describe("the generation of a log", () => {
  const logged = (handles: Handles) => handles.borrow("a", ({ read }) => logOf(read));
  const changed = (handles: Handles, id: string) => handles.borrow("a", ({ mirror }) => mirror.put(observation(id, `body of ${id}`)));

  const living = <A>(root: string, fence: Fence, refs: Refs, use: (handles: Handles, log: Log) => Effect.Effect<A, unknown, Provided | Scope.Scope>) =>
    Effect.suspend(() => {
      const log = makeLog();
      return Effect.scoped(Effect.flatMap(handlesAt(root, fence, refs, log), (handles) => use(handles, log)));
    });

  test("60 s without use, a keychain that locks and opens again, a new connection, a restart and a new key keep the generation, its number and the number of each row", async () => {
    await scratch(async (root) => {
      const refs: Refs = [["a", "g1"]];
      const vault = vaultOf(refs);
      const outcome = await runLifetime(
        makeLog(),
        vault,
        Effect.gen(function* () {
          yield* seeded(root, refs);
          const fence = yield* openFence(root, "fresh");
          const numbers = (handles: Handles) => handles.borrow("a", ({ read }) => Effect.all({ log: logOf(read), rows: read`SELECT id, seq FROM entity ORDER BY id` }));
          const epoch = Effect.map(fence.lifetimes, (rows) => rows.find(({ account }) => account === "a")?.epoch);
          const first = yield* living(root, fence, refs, (handles) =>
            Effect.gen(function* () {
              yield* changed(handles, "one");
              const start = yield* numbers(handles);
              yield* TestClock.adjust("61 seconds");
              const idle = yield* numbers(handles);
              vault.locked.add("a");
              yield* handles.retire("a", "Locked");
              vault.locked.delete("a");
              const unlocked = yield* numbers(handles);
              yield* handles.retire("a", "Disconnected");
              yield* handles.connect("a");
              return { start, idle, unlocked, connected: yield* numbers(handles) };
            }),
          );
          const second = yield* living(root, fence, refs, (handles) =>
            Effect.gen(function* () {
              const restarted = yield* numbers(handles);
              const rotator = makeRotator({
                handles,
                fence,
                migrations: mirrorMigrations,
                directoryOf: (account) => path.join(root, account),
                fileOf: (account, generation) => storeFile(root, account, generation),
                growth: yield* fixedGrowth([root], 2 ** 40),
                removeCredential: removeCredential(vault),
              });
              yield* rotator.rotate("a", "g1", "g2");
              const rotated = yield* numbers(handles);
              yield* changed(handles, "two");
              return { restarted, rotated, next: yield* logged(handles) };
            }),
          );
          return { ...first, ...second, epoch: yield* epoch };
        }).pipe(Effect.provide(TestClock.layer())),
      );
      const kept = { log: { generation: 1, sequence: 2 }, rows: [{ id: "marker-a-g1", seq: 1 }, { id: "one", seq: 2 }] };
      expect(outcome).toEqual({ start: kept, idle: kept, unlocked: kept, connected: kept, restarted: kept, rotated: kept, next: { generation: 1, sequence: 3 }, epoch: 4 });
    });
  });

  for (const restart of [false, true]) {
    test(`the log after a deletion of the data${restart ? ", a restart" : ""} and a new connection has a higher generation`, async () => {
      await scratch(async (root) => {
        const refs: Refs = [["a", "g1"]];
        const vault = vaultOf(refs);
        const outcome = await runLifetime(
          makeLog(),
          vault,
          Effect.gen(function* () {
            yield* seeded(root, refs);
            const fence = yield* openFence(root, "fresh");
            const connected = (handles: Handles) =>
              Effect.gen(function* () {
                const fresh = (yield* fence.lifetimes)[0]?.generation ?? "";
                vault.keys.set(`a/${fresh}`, new Uint8Array(32).fill(7));
                yield* seeded(root, [["a", fresh]]);
                yield* handles.connect("a");
                yield* changed(handles, "one");
                return yield* logged(handles);
              });
            const first = yield* living(root, fence, refs, (handles) =>
              Effect.gen(function* () {
                const before = yield* logged(handles);
                yield* eraserAt(handles, fence, root, vault).erase("a", [mirrorClass]);
                return { before, after: restart ? undefined : yield* connected(handles) };
              }),
            );
            if (!restart) return first;
            const rows = (yield* fence.lifetimes).map(({ account, generation }) => [account, generation] as const);
            return { ...first, after: yield* living(root, fence, rows, connected) };
          }),
        );
        expect(outcome).toEqual({ before: { generation: 1, sequence: 1 }, after: { generation: 2, sequence: 2 } });
      });
    });
  }

  test("a log without a change keeps its generation over a disconnect and a new connection", async () => {
    await scratch(async (root) => {
      const refs: Refs = [["a", "g1"]];
      const outcome = await runLifetime(
        makeLog(),
        vaultOf(refs),
        Effect.gen(function* () {
          const file = storeFile(root, "a", "g1");
          mkdirSync(path.dirname(file), { recursive: true });
          const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
          yield* Effect.scoped(open({ path: file, key, identity: "a", generation: "fresh", migrations: mirrorMigrations }));
          const fence = yield* openFence(root, "fresh");
          return yield* living(root, fence, refs, (handles) =>
            Effect.gen(function* () {
              const answer = yield* handles.borrow("a", ({ mirror }) => mirror.put({ ...observation("answer", "cached answer"), retention: cache(3_600_000) }));
              const before = yield* logged(handles);
              yield* handles.retire("a", "Disconnected");
              yield* handles.connect("a");
              return { answer, before, after: yield* logged(handles), epoch: (yield* fence.lifetimes)[0]?.epoch };
            }),
          );
        }),
      );
      expect(outcome).toEqual({ answer: "stored", before: { generation: 1, sequence: 0 }, after: { generation: 1, sequence: 0 }, epoch: 2 });
    });
  });

  test("an older copy of a store that comes back keeps the generation and has its own lower number", async () => {
    await scratch(async (root) => {
      const refs: Refs = [["a", "g1"]];
      const file = storeFile(root, "a", "g1");
      const outcome = await runLifetime(
        makeLog(),
        vaultOf(refs),
        Effect.gen(function* () {
          yield* seeded(root, refs);
          const fence = yield* openFence(root, "fresh");
          const after = (id: string) => living(root, fence, refs, (handles) => Effect.andThen(changed(handles, id), logged(handles)));
          const older = yield* after("one");
          yield* Effect.sync(() => copyFileSync(file, `${file}.older`));
          const newer = yield* after("two");
          yield* Effect.sync(() => copyFileSync(`${file}.older`, file));
          const heads = (handles: Handles) =>
            handles.borrow("a", ({ read }) =>
              Effect.gen(function* () {
                return [yield* head(read), (yield* changes(read, { after: 3, limit: 10 })).head, (yield* entities(read, { after: { id: "one", kind: "message" }, limit: 10 })).head];
              }),
            );
          return { older, newer, back: yield* living(root, fence, refs, heads) };
        }),
      );
      expect(outcome).toEqual({ older: { generation: 1, sequence: 2 }, newer: { generation: 1, sequence: 3 }, back: Array.from({ length: 3 }, () => ({ generation: 1, sequence: 2 })) });
    });
  });

  test("each account gives its own hints for its own changes", async () => {
    await scratch(async (root) => {
      const hints: Array<string> = [];
      await runLifetime(
        makeLog(),
        vaultOf(ab),
        Effect.gen(function* () {
          yield* seeded(root, ab);
          const fence = yield* openFence(root, "fresh");
          const acquire = mirrorAcquire((account, generation) => storeFile(root, account, generation), mirrorMigrations, undefined, undefined, (account) => Effect.sync(() => void hints.push(account)));
          const handles = yield* handlesAt(root, fence, ab, makeLog(), { acquire });
          for (const account of ["b", "a", "b"]) yield* handles.borrow(account, ({ mirror }) => mirror.put(observation(`one-${hints.length}`, "body")));
          yield* handles.borrow("a", ({ mirror }) => mirror.get("message", "one-1"));
        }),
      );
      expect(hints).toEqual(["b", "a", "b"]);
    });
  });

  test("a reader of an account writes nothing, and a page is stored while another reader is in a transaction", async () => {
    const { result } = await scenario(ab, (handles) =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const reading = yield* Effect.forkChild(
          handles.borrow("a", ({ read }) =>
            read.withTransaction(
              Effect.gen(function* () {
                const before = yield* logOf(read);
                yield* Deferred.succeed(ready, undefined);
                yield* Deferred.await(release);
                return { before, after: yield* logOf(read) };
              }),
            ),
          ),
        );
        yield* Deferred.await(ready);
        const put = Option.getOrElse(yield* Effect.timeoutOption(changed(handles, "one"), "10 seconds"), () => "waited for the reader");
        yield* Deferred.succeed(release, undefined);
        const reader = yield* Fiber.join(reading);
        const write = outcome(yield* handles.borrow("a", ({ read }) => Effect.exit(read`UPDATE change_log SET sequence = sequence + 1`)));
        return { put, reader, write, log: yield* logged(handles) };
      }),
    );
    expect(result).toEqual({ put: "stored", reader: { before: { generation: 1, sequence: 1 }, after: { generation: 1, sequence: 1 } }, write: "SqlError", log: { generation: 1, sequence: 2 } });
  });

  test("a deletion ends a reader that is in a transaction, closes both connections and removes the files", async () => {
    const { result, log } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          const reading = yield* Effect.forkChild(handles.borrow("a", ({ read }) => read.withTransaction(Effect.andThen(logOf(read), Effect.andThen(Deferred.succeed(ready, undefined), Effect.never)))));
          yield* Deferred.await(ready);
          const outcomes = yield* eraserAt(handles, fence, root, vault).erase("a", [mirrorClass]);
          const [reader] = yield* exits([reading]);
          return { reader, outcomes, files: readdirSync(path.join(root, "a"), { recursive: true, encoding: "utf8" }).filter((name) => name.includes("mirror.db")) };
        }),
      ),
    );
    expect(result).toMatchObject({ reader: "StoreRetired", outcomes: [{ name: "mirror", _tag: "Erased" }], files: [] });
    expect({ opened: seqs(log, "open", "a").length, closed: seqs(log, "close", "a").length }).toEqual({ opened: 2, closed: 2 });
  });
});

describe("the erasure seam", () => {
  const child = path.join(import.meta.dir, "test", "erase-child.ts");
  const run = async (root: string, step: string) => {
    const spawned = Bun.spawn([process.execPath, child, root, step], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(spawned.stdout).text(), new Response(spawned.stderr).text(), spawned.exited]);
    return { code, stdout, stderr };
  };

  test("a connect that arrives while an erase removes the selected files waits, finds no store in the fresh generation, A gets no new open, and B keeps working", async () => {
    const { result, log } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          const removing = yield* Deferred.make<void>();
          const proceed = yield* Deferred.make<void>();
          const eraser = eraserAt(handles, fence, root, vault, Effect.andThen(Deferred.succeed(removing, undefined), Deferred.await(proceed)));
          const erasing = yield* Effect.forkChild(eraser.erase("a", ["credential", "store", "wal", "shm"]));
          yield* Deferred.await(removing);
          const connecting = yield* Effect.forkChild(Effect.andThen(handles.connect("a"), handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))), { startImmediately: true });
          const b = yield* marker(handles, "b");
          yield* Deferred.succeed(proceed, undefined);
          const removed = removedBy(yield* Fiber.join(erasing));
          return { removed, connect: outcome(yield* Fiber.await(connecting)), b, store: existsSync(storeFile(root, "a", "g1")) };
        }),
      ),
    );
    expect(result).toEqual({ removed: 2, connect: "StoreRefused", b: { row: true, hits: ["marker-b-g1"] }, store: false });
    expect(seqs(log, "open", "a")).toEqual([]);
  });

  for (const variant of ["fence write fails", "caller is interrupted"] as const) {
    test(`an erase whose ${variant} after the durable intent keeps A refused for borrow and connect until recovery completes the durable selection, and B keeps working`, async () => {
      const failing = { left: 0 };
      const { result, log } = await scenario(
        ab,
        (handles, { fence, root, vault }) =>
          bounded(
            Effect.gen(function* () {
              const before = yield* marker(handles, "a");
              const intended = yield* Deferred.make<void>();
              const proceed = yield* Deferred.make<void>();
              const pause = variant === "caller is interrupted" ? Effect.andThen(Deferred.succeed(intended, undefined), Deferred.await(proceed)) : Effect.void;
              failing.left = variant === "fence write fails" ? 1 : 0;
              const erasing = yield* Effect.forkChild(eraserAt(handles, fence, root, vault, Effect.void, pause).erase("a", ["credential", "store", "wal", "shm"]));
              if (variant === "caller is interrupted") {
                yield* Deferred.await(intended);
                const interrupting = yield* Effect.forkChild(Fiber.interrupt(erasing), { startImmediately: true });
                yield* Deferred.succeed(proceed, undefined);
                yield* Fiber.join(interrupting);
              }
              const erased = outcome(yield* Fiber.await(erasing));
              const after = { borrow: yield* read(handles, "a"), connect: outcome(yield* Effect.exit(handles.connect("a"))), b: yield* marker(handles, "b"), store: existsSync(storeFile(root, "a", "g1")) };
              const recovered = (yield* eraserAt(handles, fence, root, vault).recovered).map(removedBy);
              const receipt = yield* fence.erasure("a", "g1");
              return { before, erased, after, recovered, receipt: receipt?.removed, store: existsSync(storeFile(root, "a", "g1")), credential: vault.removals };
            }),
          ),
        ({ fence }) => ({ fence: { ...fence, fenced: (account, epoch) => (failing.left-- > 0 ? Effect.die(new Error("fence write failed")) : fence.fenced(account, epoch)) } }),
      );
      expect(result).toEqual({
        before: { row: true, hits: ["marker-a-g1"] },
        erased: variant === "fence write fails" ? "defect" : "interrupted",
        after: { borrow: "StoreRetired", connect: "StoreErased", b: { row: true, hits: ["marker-b-g1"] }, store: true },
        recovered: [2],
        receipt: 2,
        store: false,
        credential: ["a/g1"],
      });
      expect(seqs(log, "open", "a")).toHaveLength(2);
    });
  }

  test("an erase of the owned parts removes A's selector.json with its store and key, and B's directory stays unchanged", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          yield* published(path.join(root, "a"), { generation: "g1", file: path.join("g1", "mirror.db") });
          const before = yield* Effect.promise(() => hashes(path.dirname(storeFile(root, "b", "g1"))));
          const removed = removedBy(yield* eraserAt(handles, fence, root, vault).erase("a", ownedParts));
          const after = yield* Effect.promise(() => hashes(path.dirname(storeFile(root, "b", "g1"))));
          return { removed, selector: existsSync(path.join(root, "a", selectorName)), store: existsSync(storeFile(root, "a", "g1")), credential: vault.removals, b: JSON.stringify(after) === JSON.stringify(before) };
        }),
      ),
    );
    expect(result).toEqual({ removed: 3, selector: false, store: false, credential: ["a/g1"], b: true });
  });

  test("an erase of the owned parts removes A's migration copy with its side files and the staged selector, and B's directory stays unchanged", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          const copies = copyFiles(storeFile(root, "a", "g1"));
          const staged = path.join(root, "a", stagedSelectorName);
          for (const file of [...copies, staged]) writeFileSync(file, "staged bytes");
          const before = yield* Effect.promise(() => hashes(path.dirname(storeFile(root, "b", "g1"))));
          const removed = removedBy(yield* eraserAt(handles, fence, root, vault).erase("a", ownedParts));
          const after = yield* Effect.promise(() => hashes(path.dirname(storeFile(root, "b", "g1"))));
          return { removed, left: [...copies, staged].filter((file) => existsSync(file)).map((file) => path.basename(file)), b: JSON.stringify(after) === JSON.stringify(before) };
        }),
      ),
    );
    expect(result).toEqual({ removed: 2 + copyFiles("x").length + 1, left: [], b: true });
  });

  const current = (fence: Fence, account: string) => Effect.map(fence.lifetimes, (rows) => rows.find((row) => row.account === account)?.generation ?? "");

  const pausing = Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const proceed = yield* Deferred.make<void>();
    return { hold: Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(proceed)), reached: Deferred.await(reached), proceed: Deferred.succeed(proceed, undefined) };
  });

  const browserWhile = (used: () => boolean): ClassEraser => ({ name: "browser", present: () => Effect.succeed(true), erase: () => Effect.suspend(() => (used() ? Effect.fail(new ClassHeld({ cause: "inUse" })) : Effect.succeed(1))) });

  const stored = (handles: Handles, account: string, generation: string) =>
    Effect.map(handles.borrow(account, ({ mirror }) => mirror.get("message", `marker-${account}-${generation}`)), (row) => row?.body === markerBody(account, generation));

  test("two erase requests at once leave A refused until a held class is done, and the next start keeps what A stored since", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          let used = true;
          const { hold, reached, proceed } = yield* pausing;
          const eraser = eraserAt(handles, fence, root, vault, undefined, hold, [browserWhile(() => used)]);
          const first = yield* Effect.forkChild(eraser.erase("a", [mirrorClass]));
          yield* reached;
          const second = yield* Effect.forkChild(eraser.erase("a", ["browser"]), { startImmediately: true });
          const connecting = yield* Effect.forkChild(handles.connect("a"), { startImmediately: true });
          yield* proceed;
          const removed = [yield* Fiber.join(first), yield* Fiber.join(second)];
          const early = [outcome(yield* Fiber.await(connecting)), outcome(yield* Effect.exit(handles.connect("a"))), outcome(yield* Effect.exit(handles.connect("a", "g9")))];
          const intent = (yield* fence.pending).map(({ generation }) => generation);
          const fresh = yield* current(fence, "a");
          used = false;
          const recovered = yield* eraser.recovered;
          yield* handles.connect("a");
          vault.keys.set(`a/${fresh}`, new Uint8Array(32).fill(7));
          yield* seeded(root, [["a", fresh]]);
          const again = yield* eraserAt(handles, fence, root, vault).recovered;
          return { removed, early, same: intent.length === 1 && intent[0] === fresh && fresh !== "g1", recovered, again, kept: yield* stored(handles, "a", fresh) };
        }),
      ),
    );
    expect(result).toEqual({
      removed: [[{ name: "mirror", _tag: "Erased", removed: 2 }], [{ name: "browser", _tag: "Held", cause: "inUse" }]],
      early: ["StoreErased", "StoreErased", "StoreErased"],
      same: true,
      recovered: [[{ name: "browser", _tag: "Erased", removed: 1 }]],
      again: [],
      kept: true,
    });
  });

  test("a rotation behind an erase, and one beside an open erase, are refused and leave A closed with its generation", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          const { hold, reached, proceed } = yield* pausing;
          const rotator = makeRotator({
            handles,
            fence,
            migrations: mirrorMigrations,
            directoryOf: (account) => path.join(root, account),
            fileOf: (account, generation) => storeFile(root, account, generation),
            growth: yield* fixedGrowth([root], 2 ** 40),
            removeCredential: removeCredential(vault),
          });
          yield* eraserAt(handles, fence, root, vault, undefined, undefined, [browserWhile(() => true)]).erase("b", ["browser"]);
          const beside = outcome(yield* Effect.exit(rotator.rotate("b", "g1", "g2")));
          const erasing = yield* Effect.forkChild(eraserAt(handles, fence, root, vault, undefined, hold).erase("a", [mirrorClass]));
          yield* reached;
          const rotating = yield* Effect.forkChild(rotator.rotate("a", "g1", "g2"), { startImmediately: true });
          yield* proceed;
          yield* Fiber.join(erasing);
          const behind = outcome(yield* Fiber.await(rotating));
          return {
            outcomes: { beside, behind },
            status: [handles.status("a"), handles.status("b")],
            generations: { a: (yield* current(fence, "a")) === "g1", b: yield* current(fence, "b") },
            files: { a: existsSync(storeFile(root, "a", "g1")), b: existsSync(storeFile(root, "b", "g1")) },
          };
        }),
      ),
    );
    expect(result).toEqual({
      outcomes: { beside: "StoreErased", behind: "StoreErased" },
      status: ["closed", "closed"],
      generations: { a: false, b: "g1" },
      files: { a: false, b: true },
    });
  });

  test("an account whose erase began before its first store is refused by a connect before and after its admission, until the erase is done", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          let used = true;
          const eraser = eraserAt(handles, fence, root, vault, undefined, undefined, [browserWhile(() => used)]);
          yield* eraser.erase("c", ["browser"]);
          const unknown = outcome(yield* Effect.exit(handles.connect("c")));
          yield* handles.admit("c", "g1");
          const before = { unknown, status: handles.status("c"), connect: outcome(yield* Effect.exit(handles.connect("c"))) };
          used = false;
          yield* eraser.recovered;
          return { before, connect: outcome(yield* Effect.exit(handles.connect("c"))) };
        }),
      ),
    );
    expect(result).toEqual({ before: { unknown: "StoreErased", status: "closed", connect: "StoreErased" }, connect: "success" });
  });

  test("a connect after a restart with a pending erase intent is refused before recovery, A stays retired, and B reads its marker", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      expect((await run(root, "erase")).stdout).toContain("after-intent");
      const connected = await run(root, "connect");
      expect(connected.code).toBe(0);
      const report: unknown = JSON.parse(connected.stdout.trim().split("\n").at(-1) ?? "{}");
      expect(report).toEqual({ connect: "StoreErased", borrow: "StoreRetired", bRow: true });
      expect(existsSync(storeFile(root, "a", "g1"))).toBe(true);
    });
  });

  test("an erase killed after its durable intent completes at the next start after the release, and the retry repeats zero removals", async () => {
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

  test("an erase of the mirror removes every store file and key of A in each of its generations, keeps a file it does not know, and gives A a fresh generation", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          const directory = path.join(root, "a");
          const [live, staged] = [storeFile(root, "a", "g1"), storeFile(root, "a", "g2")];
          mkdirSync(path.dirname(staged), { recursive: true });
          const own = [`${live}-journal`, `${live}.partial`, `${live}.partial-journal`, `${live}.migration.reclaim-slot`, staged, `${staged}-wal`, path.join(directory, selectorName), path.join(directory, stagedSelectorName), path.join(directory, `${stagedSelectorName}.reclaim-slot`)];
          const unknown = [path.join(directory, "notes.txt"), path.join(path.dirname(live), "notes.txt")];
          for (const file of [...own, ...unknown]) writeFileSync(file, "bytes of a");
          vault.keys.set("a/g2", new Uint8Array(32));
          const outcomes = yield* eraserAt(handles, fence, root, vault).erase("a", [mirrorClass]);
          const lifetime = (yield* fence.lifetimes).find(({ account }) => account === "a");
          const fresh = lifetime?.generation ?? "";
          const missing = outcome(yield* Effect.exit(handles.connect("a")));
          vault.keys.set(`a/${fresh}`, new Uint8Array(32).fill(7));
          yield* seeded(root, [["a", fresh]]);
          const old = yield* handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"));
          const now = yield* handles.borrow("a", ({ mirror }) => mirror.get("message", `marker-a-${fresh}`));
          return {
            outcomes,
            left: [live, ...own].filter((file) => existsSync(file)),
            kept: unknown.every((file) => existsSync(file)),
            keys: [...vault.keys.keys()].filter((key) => key === "a/g1" || key === "a/g2"),
            renewed: fresh !== "" && fresh !== "g1" && lifetime?.state === "fenced",
            missing,
            old,
            now: now?.body === markerBody("a", fresh),
            b: yield* marker(handles, "b"),
          };
        }),
      ),
    );
    expect(result).toEqual({
      outcomes: [{ name: "mirror", _tag: "Erased", removed: 12 }],
      left: [],
      kept: true,
      keys: [],
      renewed: true,
      missing: "success",
      old: undefined,
      now: true,
      b: { row: true, hits: ["marker-b-g1"] },
    });
  });

  const capturesOf = (root: string, account: string) => path.join(root, "captures", account);

  const captured = (root: string) => {
    for (const account of ["a", "b"]) {
      mkdirSync(capturesOf(root, account), { recursive: true });
      for (const name of ["1.png", "2.png"]) writeFileSync(path.join(capturesOf(root, account), name), `capture of ${account}`);
    }
  };

  const capturesIn = (root: string, account: string) => readdirSync(capturesOf(root, account)).toSorted();

  const captureClass = (root: string, cutAfter = Number.POSITIVE_INFINITY): ClassEraser => ({
    name: "capture",
    present: () => Effect.succeed(true),
    erase: ({ account }) =>
      Effect.sync(() => {
        const names = capturesIn(root, account);
        for (const [at, name] of names.entries()) {
          if (at === cutAfter) throw new Error("The engine ended here.");
          rmSync(path.join(capturesOf(root, account), name));
        }
        return names.length;
      }),
  });

  test("an erase while the thread of a proof has the store open beyond its end leaves no file, at once or with the next try once the thread is gone", async () => {
    const { worker, open, release, gone } = outlasting();
    const { result } = await scenario(
      ab,
      (handles, { fence, root, vault }) =>
        bounded(
          Effect.gen(function* () {
            const eraser = eraserAt(handles, fence, root, vault);
            yield* read(handles, "a");
            yield* Effect.promise(() => open);
            const first = yield* eraser.erase("a", [mirrorClass]);
            const held = openFilesOf(path.join(root, "a"));
            release();
            yield* Effect.promise(() => gone);
            yield* eraser.recovered;
            return { first: first.map((outcome) => (outcome._tag === "Held" ? outcome.cause : outcome._tag)), isHeld: held > 0, open: openFilesOf(path.join(root, "a")), file: existsSync(storeFile(root, "a", "g1")), pending: (yield* fence.pending).length, other: yield* read(handles, "b") };
          }),
        ),
      ({ root }) => ({
        acquire: (key: HandleKey) =>
          Effect.gen(function* () {
            const store = { path: storeFile(root, key.account, key.generation), key: yield* keyFor({ purpose: "mirror", account: key.account, generation: key.generation }, "retained"), identity: key.account, generation: "retained", migrations: mirrorMigrations } as const;
            const { sql, thread } = yield* openWithThread(key.account === "a" ? { ...store, worker, within: { closedWithin: 20 } } : store);
            if (key.account === "a") void thread.proven("a");
            return { sql, read: yield* readOpened(store), mirror: yield* makeMirror({ proven: proverOf(thread) }).pipe(Effect.provideService(SqlClient.SqlClient, sql)) };
          }),
      }),
    );
    const isWindows = process.platform === "win32";
    expect(result).toEqual({ first: [isWindows ? "inUse" : "Erased"], isHeld: process.platform === "linux", open: 0, file: false, pending: 0, other: "success" });
  });

  test("an erase cut after its first capture is finished by the recovery with the stored selection, A then connects to its old store, and B keeps its captures", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          captured(root);
          const cut = outcome(yield* Effect.exit(eraserAt(handles, fence, root, vault, undefined, undefined, [captureClass(root, 1)]).erase("a", ["capture"])));
          const halfway = { captures: capturesIn(root, "a"), selections: (yield* fence.pending).map(({ selection }) => selection), connect: outcome(yield* Effect.exit(handles.connect("a"))) };
          const recovered = yield* eraserAt(handles, fence, root, vault, undefined, undefined, [captureClass(root)]).recovered;
          yield* handles.connect("a");
          return { cut, halfway, recovered, captures: { a: capturesIn(root, "a"), b: capturesIn(root, "b") }, a: yield* marker(handles, "a") };
        }),
      ),
    );
    expect(result).toEqual({
      cut: "defect",
      halfway: { captures: ["2.png"], selections: [["capture"]], connect: "StoreErased" },
      recovered: [[{ name: "capture", _tag: "Erased", removed: 1 }]],
      captures: { a: [], b: ["1.png", "2.png"] },
      a: { row: true, hits: ["marker-a-g1"] },
    });
  });

  test("a held class stops no other one: a later request joins the open selection, and the intent stays open until the held class is done", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          let used = true;
          const eraser = eraserAt(handles, fence, root, vault, undefined, undefined, [browserWhile(() => used)]);
          const first = yield* eraser.erase("a", ["browser"]);
          const second = yield* eraser.erase("a", [mirrorClass]);
          const open = { store: existsSync(storeFile(root, "a", "g1")), selections: (yield* fence.pending).map(({ selection }) => selection), connect: outcome(yield* Effect.exit(handles.connect("a"))) };
          used = false;
          const third = yield* eraser.recovered;
          return { first, second, open, third, pending: yield* fence.pending, connect: outcome(yield* Effect.exit(handles.connect("a"))) };
        }),
      ),
    );
    const held = { name: "browser", _tag: "Held", cause: "inUse" } as const;
    expect(result).toEqual({
      first: [held],
      second: [held, { name: "mirror", _tag: "Erased", removed: 2 }],
      open: { store: false, selections: [["browser", "mirror"]], connect: "StoreErased" },
      third: [[{ name: "browser", _tag: "Erased", removed: 1 }, { name: "mirror", _tag: "Erased", removed: 0 }]],
      pending: [],
      connect: "success",
    });
  });

  test("a class without an eraser and a locked key service each hold A alone, and the files of A go without its key", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          const locked = yield* eraserAt(handles, fence, root, vault, Effect.fail(new StoreLocked({ cause: "ItemLocked" }))).erase("a", [mirrorClass, "hologram"]);
          const after = { store: existsSync(storeFile(root, "a", "g1")), key: vault.keys.has("a/g1"), pending: (yield* fence.pending).map(({ account }) => account), a: yield* read(handles, "a"), b: yield* marker(handles, "b") };
          const opened = yield* eraserAt(handles, fence, root, vault).recovered;
          return { locked, after, opened, key: vault.keys.has("a/g1"), pending: (yield* fence.pending).map(({ account }) => account) };
        }),
      ),
    );
    const unknown = { name: "hologram", _tag: "Held", cause: "unknownClass" } as const;
    expect(result).toEqual({
      locked: [{ name: "mirror", _tag: "Held", cause: "locked" }, unknown],
      after: { store: false, key: true, pending: ["a"], a: "StoreRetired", b: { row: true, hits: ["marker-b-g1"] } },
      opened: [[{ name: "mirror", _tag: "Erased", removed: 1 }, unknown]],
      key: false,
      pending: ["a"],
    });
  });

  test("a file of A that cannot go holds the class, while the key and every other file of A go at once, and the next start removes the rest", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          const store = storeFile(root, "a", "g1");
          const stuck = `${store}-journal`;
          mkdirSync(stuck);
          writeFileSync(`${store}.reclaim-1`, "old");
          const eraser = eraserAt(handles, fence, root, vault);
          const held = yield* eraser.erase("a", [mirrorClass]);
          const between = { store: existsSync(store), tomb: existsSync(`${store}.reclaim-1`), key: vault.keys.has("a/g1"), left: yield* eraser.left("a"), b: yield* marker(handles, "b") };
          rmdirSync(stuck);
          return { held, between, recovered: yield* eraser.recovered, left: { a: yield* eraser.left("a"), b: yield* eraser.left("b") } };
        }),
      ),
    );
    expect(result).toEqual({
      held: [{ name: "mirror", _tag: "Held", cause: "fileError" }],
      between: { store: false, tomb: false, key: false, left: ["mirror"], b: { row: true, hits: ["marker-b-g1"] } },
      recovered: [[{ name: "mirror", _tag: "Erased", removed: 0 }]],
      left: { a: [], b: ["mirror"] },
    });
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an erase whose folder cannot be synced keeps the key until the folder is synced", async () => {
    const { result } = await scenario(ab, (handles, { fence, root, vault }) =>
      bounded(
        Effect.gen(function* () {
          const folder = path.dirname(storeFile(root, "a", "g1"));
          chmodSync(folder, 0o300);
          const unsynced = yield* Effect.ensuring(eraserAt(handles, fence, root, vault).erase("a", ["store", "credential"]), Effect.sync(() => chmodSync(folder, 0o700)));
          const between = { store: existsSync(storeFile(root, "a", "g1")), key: vault.keys.has("a/g1") };
          return { unsynced, between, recovered: yield* eraserAt(handles, fence, root, vault).recovered, key: vault.keys.has("a/g1") };
        }),
      ),
    );
    expect(result).toEqual({
      unsynced: [{ name: "store", _tag: "Held", cause: "fileError" }, { name: "credential", _tag: "Held", cause: "fileError" }],
      between: { store: false, key: true },
      recovered: [[{ name: "store", _tag: "Erased", removed: 0 }, { name: "credential", _tag: "Erased", removed: 1 }]],
      key: false,
    });
  });

  test("work that waits for the store and fails there is tried again after a while, until it is done", async () => {
    const tries = await scratch((root) =>
      runLifetime(
        makeLog(),
        vaultOf([["a", "g1"]]),
        Effect.gen(function* () {
          yield* seeded(root, [["a", "g1"]]);
          const seen: Array<number> = [];
          let count = 0;
          const finishes = () => Effect.suspend(() => ((count += 1) < 3 ? Effect.fail("the disk is full") : Effect.void));
          yield* mirrorAcquire((account, generation) => storeFile(root, account, generation), mirrorMigrations, undefined, undefined, undefined, finishes)({ account: "a", generation: "g1", epoch: 1 });
          for (let day = 0; day < 3; day += 1) {
            for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
            seen.push(count);
            yield* TestClock.adjust("1 day");
          }
          return seen;
        }).pipe(Effect.provide(TestClock.layer())),
      ),
    );
    expect(tries).toEqual([1, 3, 3]);
  });
});
