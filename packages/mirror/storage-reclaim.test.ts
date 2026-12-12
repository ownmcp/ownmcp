import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import { keyFor } from "./credential.ts";
import type { Fence } from "./fence.ts";
import type { Handles } from "./lifetime.ts";
import { mirrorMigrations } from "./mirror.ts";
import { exported } from "./snapshot.ts";
import { type Host, nodeHost } from "./storage.ts";
import { type Lease, makeReclaimer, ownerAdmits, type ReclaimOptions } from "./storage-reclaim.ts";
import { open as openStore } from "./store.ts";
import { handlesAt, makeLog, observation, openFence, type Provided, runLifetime, storeFile, vaultOf } from "./test/lifetime-support.ts";
import { installed, migrationCopyOf, mirrorRootOf, refs, secret, selectedIn, treeHashes } from "./test/storage-support.ts";

const scratch = async <A>(use: (directory: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-reclaim-test-"));
  try {
    return await use(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const open = [refs[0], refs[2]] as const;

const setup = (installation: string) => runLifetime(makeLog(), vaultOf(refs), Effect.andThen(installed(installation), openFence(installation, "fresh")));

type Context = { readonly handles: Handles; readonly fence: Fence; readonly mirror: string };

const reclaiming = <A, E>(installation: string, body: (reclaimer: ReturnType<typeof makeReclaimer>, context: Context) => Effect.Effect<A, E, Provided>, overrides: Partial<ReclaimOptions> = {}) =>
  runLifetime(
    makeLog(),
    vaultOf(refs),
    Effect.gen(function* () {
      const fence = yield* openFence(installation, "retained");
      const mirror = path.join(installation, "mirror");
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const handles = yield* handlesAt(mirror, fence, open, makeLog());
          const reclaimer = makeReclaimer({
            root: mirrorRootOf(installation),
            secret,
            ledger: path.join(installation, "storage", "reclaim"),
            installation,
            lease: handles,
            owners: fence,
            selected: selectedIn(mirror),
            usable: (account, generation) => Effect.sync(() => existsSync(storeFile(mirror, account, generation))),
            ...overrides,
          });
          return yield* body(reclaimer, { handles, fence, mirror });
        }),
      );
    }),
  );

const child = path.join(import.meta.dir, "test", "storage-reclaim-child.ts");
const spawned = async (installation: string, ...args: ReadonlyArray<string>) => {
  const process_ = Bun.spawn([process.execPath, child, installation, ...args], { stdout: "pipe", stderr: "ignore" });
  const [stdout, code] = await Promise.all([new Response(process_.stdout).text(), process_.exited]);
  return { stdout, code };
};

describe("storage reclaim", () => {
  test("reclaim removes the offered copies and keeps the live store, its WAL, the selector and the other account, while a borrower holds the store", () =>
    scratch(async (installation) => {
      await setup(installation);
      const mirror = path.join(installation, "mirror");
      const result = await reclaiming(installation, (reclaimer, { handles }) =>
        handles.borrow("a", ({ mirror: store }) =>
          Effect.gen(function* () {
            yield* store.put(observation("held", "a write while reclaim runs"));
            const offered = yield* reclaimer.selections;
            const reclaimed = yield* reclaimer.reclaim(offered.map(({ id }) => id), ownerAdmits);
            const row = yield* store.get("message", "held");
            const wal = existsSync(`${storeFile(path.join(installation, "mirror"), "a", "g1")}-wal`);
            return { wal, kinds: offered.map(({ kind, account }) => `${account} ${kind}`).toSorted(), reclaimed, row: row?.body, ids: offered.map(({ id }) => id) };
          }),
        ),
      );
      const live = storeFile(mirror, "a", "g1");
      expect(result.kinds).toEqual(["a migrationCopy", "a stagedGeneration", "a stagedSelector"]);
      expect(result.ids.every((id) => /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/u.test(id))).toBe(true);
      expect(result.reclaimed.completed.toSorted()).toEqual(result.ids.toSorted());
      expect({ remaining: result.reclaimed.remaining, skipped: result.reclaimed.skipped, available: typeof result.reclaimed.capacity.available }).toEqual({ remaining: [], skipped: [], available: "number" });
      expect({ row: result.row, wal: result.wal }).toEqual({ row: "a write while reclaim runs", wal: true });
      expect({
        live: existsSync(live),
        selector: existsSync(path.join(mirror, "a", "selector.json")),
        b: existsSync(storeFile(mirror, "b", "g1")),
        copy: existsSync(migrationCopyOf(mirror, "a", "g1")),
        staged: existsSync(storeFile(mirror, "a", "g2")),
        stagedSelector: existsSync(path.join(mirror, "a", "selector.json.staged")),
      }).toEqual({ live: true, selector: true, b: true, copy: false, staged: false, stagedSelector: false });
    }));

  test("ids of two destinations are refused before any file is removed", () =>
    scratch(async (installation) => {
      await setup(installation);
      const mirror = path.join(installation, "mirror");
      writeFileSync(path.join(mirror, "b", "selector.json.staged"), "{}");
      const bDirectory = realpathSync(path.join(mirror, "b")) + path.sep;
      const moved: Host = {
        ...nodeHost,
        lstat: (file) => {
          const stats = nodeHost.lstat(file);
          if (!file.startsWith(bDirectory)) return stats;
          return new Proxy(stats, {
            get: (target, key) => {
              if (key === "dev") return target.dev + 1n;
              const value: unknown = Reflect.get(target, key);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      };
      const stores = () => Object.fromEntries(Object.entries(treeHashes(installation)).filter(([file]) => !file.startsWith(`fence${path.sep}`)));
      const before = stores();
      const refused = await reclaiming(
        installation,
        (reclaimer) =>
          Effect.gen(function* () {
            const offered = yield* reclaimer.selections;
            return yield* Effect.flip(reclaimer.reclaim(offered.map(({ id }) => id), ownerAdmits));
          }),
        { host: moved },
      );
      expect(refused).toMatchObject({ _tag: "ReclaimRefused", reason: "MixedDestinations" });
      expect(stores()).toEqual(before);
    }));

  test("a leased, an unverifiable and a replaced selection are skipped with their reason and survive", () =>
    scratch(async (installation) => {
      await setup(installation);
      const mirror = path.join(installation, "mirror");
      let usable = true;
      const staged = path.join(mirror, "a", "selector.json.staged");
      const result = await reclaiming(
        installation,
        (reclaimer, { fence }) =>
          Effect.gen(function* () {
            const offered = yield* reclaimer.selections;
            const idOf = (kind: string) => offered.find((entry) => entry.kind === kind)?.id ?? "";
            yield* Effect.orDie(fence.rotating("a", "g1", "g3"));
            const leased = yield* reclaimer.reclaim([idOf("stagedGeneration")], ownerAdmits);
            yield* Effect.orDie(fence.rotated("a"));
            usable = false;
            const unverifiable = yield* reclaimer.reclaim([idOf("migrationCopy")], ownerAdmits);
            usable = true;
            writeFileSync(staged, JSON.stringify({ generation: "g9", file: "g9/mirror.db", note: "written after the selection was offered" }));
            const replaced = yield* reclaimer.reclaim([idOf("stagedSelector")], ownerAdmits);
            return { leased: leased.skipped, unverifiable: unverifiable.skipped, replaced: replaced.skipped, ids: offered };
          }),
        { usable: () => Effect.sync(() => usable) },
      );
      const reasons = (entries: ReadonlyArray<{ readonly reason: string }>) => entries.map(({ reason }) => reason);
      expect({ leased: reasons(result.leased), unverifiable: reasons(result.unverifiable), replaced: reasons(result.replaced) }).toEqual({ leased: ["Leased"], unverifiable: ["Unverifiable"], replaced: ["Replaced"] });
      expect({ staged: existsSync(storeFile(mirror, "a", "g2")), copy: existsSync(migrationCopyOf(mirror, "a", "g1")), selector: readFileSync(staged, "utf8") }).toEqual({
        staged: true,
        copy: true,
        selector: JSON.stringify({ generation: "g9", file: "g9/mirror.db", note: "written after the selection was offered" }),
      });
    }));

  test("a reclaim killed after its first unlink is completed by a retry that removes only the recorded files", () =>
    scratch(async (installation) => {
      const seeded = await spawned(installation, "seed");
      expect({ killed: seeded.code !== 0, held: seeded.stdout.trim() }).toEqual({ killed: true, held: "held" });
      const mirror = path.join(installation, "mirror");
      const copy = migrationCopyOf(mirror, "a", "g1");
      expect([existsSync(copy), existsSync(`${copy}-wal`), existsSync(`${copy}-shm`)]).toEqual([true, true, true]);
      const kept = ["mirror/a/g1/mirror.db", "mirror/a/selector.json", "mirror/b/g1/mirror.db"].map((file) => path.join(...file.split("/")));
      const keptHashes = () => Object.fromEntries(Object.entries(treeHashes(installation)).filter(([file]) => kept.includes(file)));
      const before = keptHashes();
      const killed = await spawned(installation, "reclaim");
      const lines = killed.stdout.trim().split("\n");
      const id = lines.find((line) => line.startsWith("id "))?.slice(3) ?? "";
      const first = lines.find((line) => line.startsWith("unlinked "))?.slice(9) ?? "";
      expect({ killed: killed.code !== 0, id: id.length, first: first.length > 0 }).toEqual({ killed: true, id: 45, first: true });
      const repopulated = path.join(installation, first);
      expect(existsSync(repopulated)).toBe(false);
      writeFileSync(repopulated, "a new file at the unlinked path");
      const retried = await spawned(installation, "retry", id);
      expect(retried.code).toBe(0);
      const result = JSON.parse(retried.stdout.trim()) as { readonly completed: ReadonlyArray<string>; readonly remaining: ReadonlyArray<string>; readonly skipped: ReadonlyArray<unknown>; readonly capacity: { readonly available: unknown } };
      expect({ completed: result.completed, remaining: result.remaining, skipped: result.skipped, available: typeof result.capacity.available }).toEqual({ completed: [id], remaining: [], skipped: [], available: "number" });
      expect(readFileSync(repopulated, "utf8")).toBe("a new file at the unlinked path");
      const others = [copy, `${copy}-wal`, `${copy}-shm`].filter((file) => file !== repopulated);
      expect(others.map(existsSync)).toEqual([false, false]);
      expect(keptHashes()).toEqual(before);
      const again = JSON.parse((await spawned(installation, "retry", id)).stdout.trim()) as { readonly completed: ReadonlyArray<string>; readonly skipped: ReadonlyArray<{ readonly reason: string }> };
      expect({ completed: again.completed, skipped: again.skipped.map(({ reason }) => reason), repopulated: existsSync(repopulated) }).toEqual({ completed: [], skipped: ["Replaced"], repopulated: true });
    }));

  test("a reclaim killed after its first unlink is completed at start from its intent, and a repopulated path survives", () =>
    scratch(async (installation) => {
      await spawned(installation, "seed");
      const copy = migrationCopyOf(path.join(installation, "mirror"), "a", "g1");
      const killed = await spawned(installation, "reclaim");
      const lines = killed.stdout.trim().split("\n");
      const id = lines.find((line) => line.startsWith("id "))?.slice(3) ?? "";
      const first = path.join(installation, lines.find((line) => line.startsWith("unlinked "))?.slice(9) ?? "");
      expect({ killed: killed.code !== 0, removed: existsSync(first) }).toEqual({ killed: true, removed: false });
      writeFileSync(first, "a new file at the unlinked path");
      const recovered = await spawned(installation, "recover");
      expect(recovered.code).toBe(0);
      expect(JSON.parse(recovered.stdout.trim())).toEqual({ completed: [id], remaining: [], skipped: [] });
      expect({ repopulated: readFileSync(first, "utf8"), others: [copy, `${copy}-wal`, `${copy}-shm`].filter((file) => file !== first).map(existsSync), ledger: readdirSync(path.join(installation, "storage", "reclaim")) }).toEqual({
        repopulated: "a new file at the unlinked path",
        others: [false, false],
        ledger: [],
      });
    }));

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a start over a ledger directory that cannot be searched fails with readIntent and keeps the intent, and a start after access returns completes it", () =>
    scratch(async (installation) => {
      await spawned(installation, "seed");
      const copy = migrationCopyOf(path.join(installation, "mirror"), "a", "g1");
      const killed = await spawned(installation, "reclaim");
      const id = killed.stdout.trim().split("\n").find((line) => line.startsWith("id "))?.slice(3) ?? "";
      const storage = path.join(installation, "storage");
      chmodSync(storage, 0o000);
      const failure = await reclaiming(installation, (reclaimer) => Effect.flip(reclaimer.recovered)).finally(() => chmodSync(storage, 0o700));
      expect({ tag: failure._tag, operation: "operation" in failure ? failure.operation : null, intents: readdirSync(path.join(storage, "reclaim")).length }).toEqual({ tag: "ReclaimIoFailed", operation: "readIntent", intents: 1 });
      const recovered = await spawned(installation, "recover");
      expect({ code: recovered.code, result: JSON.parse(recovered.stdout.trim()), left: [copy, `${copy}-wal`, `${copy}-shm`].filter((file) => existsSync(file)), ledger: readdirSync(path.join(storage, "reclaim")) }).toEqual({
        code: 0,
        result: { completed: [id], remaining: [], skipped: [] },
        left: [],
        ledger: [],
      });
    }));

  test("a reclaim whose intent cannot be removed reports the selection remaining, and a retry completes it", () =>
    scratch(async (installation) => {
      await setup(installation);
      const ledger = path.join(installation, "storage", "reclaim");
      const held = path.join(installation, "held-intent");
      const copy = migrationCopyOf(path.join(installation, "mirror"), "a", "g1");
      let blocked = "";
      const block = () =>
        Effect.sync(() => {
          const intent = readdirSync(ledger).find((name) => name.endsWith(".json"));
          if (blocked !== "" || intent === undefined) return;
          blocked = path.join(ledger, intent);
          renameSync(blocked, held);
          mkdirSync(blocked);
          writeFileSync(path.join(blocked, "entry"), "");
        });
      const result = await reclaiming(
        installation,
        (reclaimer) =>
          Effect.gen(function* () {
            const id = (yield* reclaimer.selections).find((entry) => entry.kind === "migrationCopy")?.id ?? "";
            const first = yield* reclaimer.reclaim([id], ownerAdmits);
            yield* Effect.sync(() => {
              rmSync(blocked, { recursive: true });
              renameSync(held, blocked);
            });
            const second = yield* reclaimer.reclaim([id], ownerAdmits);
            return { first: [first.completed.length, first.remaining.length], second: [second.completed.length, second.remaining.length], copy: existsSync(copy), ledger: readdirSync(ledger) };
          }),
        { at: block },
      );
      expect(result).toEqual({ first: [0, 1], second: [1, 0], copy: false, ledger: [] });
    }));

  test("a new copy in the slot of a retained intent is reported completed only after its own files are removed", () =>
    scratch(async (installation) => {
      await setup(installation);
      const ledger = path.join(installation, "storage", "reclaim");
      const held = path.join(installation, "held-intent");
      const mirror = path.join(installation, "mirror");
      const copy = migrationCopyOf(mirror, "a", "g1");
      let blocked = "";
      const block = () =>
        Effect.sync(() => {
          const intent = readdirSync(ledger).find((name) => name.endsWith(".json"));
          if (blocked !== "" || intent === undefined) return;
          blocked = path.join(ledger, intent);
          renameSync(blocked, held);
          mkdirSync(blocked);
          writeFileSync(path.join(blocked, "entry"), "");
        });
      const result = await reclaiming(
        installation,
        (reclaimer) =>
          Effect.gen(function* () {
            const copyId = Effect.map(reclaimer.selections, (offered) => offered.find((entry) => entry.kind === "migrationCopy")?.id ?? "");
            const first = yield* copyId;
            const retained = yield* reclaimer.reclaim([first], ownerAdmits);
            yield* Effect.sync(() => {
              rmSync(blocked, { recursive: true });
              renameSync(held, blocked);
            });
            yield* Effect.scoped(
              Effect.gen(function* () {
                const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
                yield* exported(yield* openStore({ path: storeFile(mirror, "a", "g1"), key, identity: "a", generation: "retained", migrations: mirrorMigrations }), copy, key);
              }),
            );
            const next = yield* copyId;
            const settled = yield* reclaimer.reclaim([next], ownerAdmits);
            return { retained: retained.remaining.length, distinct: next !== first, completed: settled.completed, copy: existsSync(copy), ledger: readdirSync(ledger) };
          }),
        { at: block },
      );
      expect({ ...result, completed: result.completed.length }).toEqual({ retained: 1, distinct: true, completed: 1, copy: false, ledger: [] });
    }));

  test.skipIf(process.platform === "win32")("the first reclaim syncs the parent of every ledger directory it creates before it removes a file", () =>
    scratch(async (installation) => {
      await setup(installation);
      const events: Array<string> = [];
      const host: Host = { ...nodeHost, syncDirectory: (directory) => {
        events.push(`sync ${path.relative(installation, directory)}`);
        nodeHost.syncDirectory(directory);
      } };
      const missing = !existsSync(path.join(installation, "storage"));
      const completed = await reclaiming(
        installation,
        (reclaimer) =>
          Effect.gen(function* () {
            const id = (yield* reclaimer.selections).find((entry) => entry.kind === "migrationCopy")?.id ?? "";
            return (yield* reclaimer.reclaim([id], ownerAdmits)).completed.length;
          }),
        { host, at: () => Effect.sync(() => void events.push("unlink")) },
      );
      const beforeRemoval = events.slice(0, events.indexOf("unlink"));
      expect({ missing, completed, parents: ["sync storage", "sync "].every((event) => beforeRemoval.includes(event)) }).toEqual({ missing: true, completed: 1, parents: true });
    }));

  test("a batch of a retained intent and its slot's new copy keeps the new copy's intent while the new copy remains, and a retry completes it", () =>
    scratch(async (installation) => {
      await setup(installation);
      const ledger = path.join(installation, "storage", "reclaim");
      const held = path.join(installation, "held-intent");
      const mirror = path.join(installation, "mirror");
      const copy = migrationCopyOf(mirror, "a", "g1");
      let blocked = "";
      let failing = false;
      const block = () =>
        Effect.sync(() => {
          const intent = readdirSync(ledger).find((name) => name.endsWith(".json"));
          if (blocked !== "" || intent === undefined) return;
          blocked = path.join(ledger, intent);
          renameSync(blocked, held);
          mkdirSync(blocked);
          writeFileSync(path.join(blocked, "entry"), "");
        });
      const host: Host = {
        ...nodeHost,
        lstat: (file) => {
          if (failing && file.includes(".reclaim-") && existsSync(file)) {
            failing = false;
            throw Object.assign(new Error("EIO: i/o error, lstat"), { code: "EIO" });
          }
          return nodeHost.lstat(file);
        },
      };
      const intentIds = () => readdirSync(ledger).filter((name) => name.endsWith(".json")).map((name) => (JSON.parse(readFileSync(path.join(ledger, name), "utf8")) as { readonly id: string }).id);
      const result = await reclaiming(
        installation,
        (reclaimer) =>
          Effect.gen(function* () {
            const copyId = Effect.map(reclaimer.selections, (offered) => offered.find((entry) => entry.kind === "migrationCopy")?.id ?? "");
            const old = yield* copyId;
            yield* reclaimer.reclaim([old], ownerAdmits);
            yield* Effect.sync(() => {
              rmSync(blocked, { recursive: true });
              renameSync(held, blocked);
            });
            yield* Effect.scoped(
              Effect.gen(function* () {
                const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
                yield* exported(yield* openStore({ path: storeFile(mirror, "a", "g1"), key, identity: "a", generation: "retained", migrations: mirrorMigrations }), copy, key);
              }),
            );
            const next = yield* copyId;
            failing = true;
            const batch = yield* reclaimer.reclaim([next, old], ownerAdmits);
            const kept = intentIds();
            const retried = yield* reclaimer.reclaim([next], ownerAdmits);
            return {
              batch: { remaining: batch.remaining.map((id) => id === next), completed: batch.completed.map((id) => id === old) },
              kept: kept.map((id) => id === next),
              retried: retried.completed.map((id) => id === next),
              left: readdirSync(path.dirname(copy)).filter((name) => name.startsWith(path.basename(copy))),
              ledger: readdirSync(ledger),
            };
          }),
        { at: block, host },
      );
      expect(result).toEqual({ batch: { remaining: [true], completed: [true] }, kept: [true], retried: [true], left: [], ledger: [] });
    }));

  test("a request that planned a copy before another request left a newer copy's intent open in the same slot keeps that intent, and a retry of the newer copy completes it", () =>
    scratch(async (installation) => {
      await setup(installation);
      const ledger = path.join(installation, "storage", "reclaim");
      const mirror = path.join(installation, "mirror");
      const copy = migrationCopyOf(mirror, "a", "g1");
      writeFileSync(path.join(mirror, "b", "selector.json.staged"), JSON.stringify({ generation: "g1", file: path.join("g1", "mirror.db") }));
      let failing = false;
      const host: Host = {
        ...nodeHost,
        lstat: (file) => {
          if (failing && file.includes(".reclaim-") && existsSync(file)) {
            failing = false;
            throw Object.assign(new Error("EIO: i/o error, lstat"), { code: "EIO" });
          }
          return nodeHost.lstat(file);
        },
      };
      const leases = Deferred.makeUnsafe<Handles>();
      const planned = Deferred.makeUnsafe<void>();
      const lease: Lease = {
        exclusive: (account, work) => Effect.andThen(account === "b" ? Deferred.succeed(planned, undefined) : Effect.void, Effect.flatMap(Deferred.await(leases), (handles) => handles.exclusive(account, work))),
      };
      const intentIds = () => readdirSync(ledger).filter((name) => name.endsWith(".json")).map((name) => (JSON.parse(readFileSync(path.join(ledger, name), "utf8")) as { readonly id: string }).id);
      const result = await reclaiming(
        installation,
        (reclaimer, { handles }) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(leases, handles);
            const offered = yield* reclaimer.selections;
            const other = offered.find((entry) => entry.account === "b")?.id ?? "";
            const stale = offered.find((entry) => entry.kind === "migrationCopy")?.id ?? "";
            const holding = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const holder = yield* Effect.forkChild(handles.exclusive("b", () => Effect.andThen(Deferred.succeed(holding, undefined), Deferred.await(release))));
            yield* Deferred.await(holding);
            const waiting = yield* Effect.forkChild(reclaimer.reclaim([other, stale], ownerAdmits));
            yield* Deferred.await(planned);
            yield* Effect.sync(() => {
              for (const name of readdirSync(path.dirname(copy))) if (name.startsWith(path.basename(copy))) rmSync(path.join(path.dirname(copy), name));
            });
            yield* Effect.scoped(
              Effect.gen(function* () {
                const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
                yield* exported(yield* openStore({ path: storeFile(mirror, "a", "g1"), key, identity: "a", generation: "retained", migrations: mirrorMigrations }), copy, key);
              }),
            );
            const newer = (yield* reclaimer.selections).find((entry) => entry.kind === "migrationCopy")?.id ?? "";
            failing = true;
            const interrupted = yield* reclaimer.reclaim([newer], ownerAdmits);
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(holder);
            const settled = yield* Fiber.join(waiting);
            const kept = intentIds();
            const retried = yield* reclaimer.reclaim([newer], ownerAdmits);
            return {
              interrupted: interrupted.remaining.map((id) => id === newer),
              stale: settled.completed.includes(stale),
              kept: kept.map((id) => id === newer),
              retried: retried.completed.map((id) => id === newer),
              left: readdirSync(path.dirname(copy)).filter((name) => name.startsWith(path.basename(copy))),
              ledger: readdirSync(ledger),
            };
          }),
        { host, lease },
      );
      expect(result).toEqual({ interrupted: [true], stale: false, kept: [true], retried: [true], left: [], ledger: [] });
    }));

  test.skipIf(process.platform === "win32")("a failed sync of the installation directory removes no file, and the retry syncs it again before its first removal", () =>
    scratch(async (installation) => {
      await setup(installation);
      const copy = migrationCopyOf(path.join(installation, "mirror"), "a", "g1");
      const events: Array<string> = [];
      let failed = false;
      const host: Host = {
        ...nodeHost,
        syncDirectory: (directory) => {
          if (directory === installation && !failed) {
            failed = true;
            throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
          }
          events.push(`sync ${path.relative(installation, directory)}`);
          nodeHost.syncDirectory(directory);
        },
      };
      const result = await reclaiming(
        installation,
        (reclaimer) =>
          Effect.gen(function* () {
            const id = (yield* reclaimer.selections).find((entry) => entry.kind === "migrationCopy")?.id ?? "";
            const first = yield* reclaimer.reclaim([id], ownerAdmits);
            const kept = existsSync(copy);
            events.length = 0;
            const second = yield* reclaimer.reclaim([id], ownerAdmits);
            return { first: first.remaining.length, kept, second: second.completed.length, removed: !existsSync(copy) };
          }),
        { host, at: () => Effect.sync(() => void events.push("unlink")) },
      );
      expect({ ...result, synced: events.slice(0, events.indexOf("unlink")).includes("sync ") }).toEqual({ first: 1, kept: true, second: 1, removed: true, synced: true });
    }));

  test("a finished intent is removed, so a new copy at the same path gets its own id and is reclaimed, and the finished id reports completed", () =>
    scratch(async (installation) => {
      await setup(installation);
      const mirror = path.join(installation, "mirror");
      const copy = migrationCopyOf(mirror, "a", "g1");
      const result = await reclaiming(installation, (reclaimer) =>
        Effect.gen(function* () {
          const copyId = Effect.map(reclaimer.selections, (offered) => offered.find((entry) => entry.kind === "migrationCopy")?.id ?? "");
          const firstId = yield* copyId;
          const first = yield* reclaimer.reclaim([firstId], ownerAdmits);
          const ledger = readdirSync(path.join(installation, "storage", "reclaim"));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
              yield* exported(yield* openStore({ path: storeFile(mirror, "a", "g1"), key, identity: "a", generation: "retained", migrations: mirrorMigrations }), copy, key);
            }),
          );
          const secondId = yield* copyId;
          const second = yield* reclaimer.reclaim([secondId], ownerAdmits);
          const repeated = yield* reclaimer.reclaim([firstId], ownerAdmits);
          return { first: first.completed.length, ledger, distinct: secondId !== firstId, second: second.completed.length, removed: !existsSync(copy), repeated: repeated.completed.length };
        }),
      );
      expect(result).toEqual({ first: 1, ledger: [], distinct: true, second: 1, removed: true, repeated: 1 });
    }));
});
