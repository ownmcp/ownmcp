import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LoginAttemptId } from "@ownmcp.dev/bridge-sdk/attempt";
import { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { RouteId, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { Clock, DateTime, Deferred, Duration, Effect, Exit, Fiber, References, Schema, Scope } from "effect";
import { pooled } from "../../test/bridge/pooled.ts";
import { bridge, registryOf } from "../../test/bridge/library.ts";
import { isAlive, settled } from "../../test/bridge/worker.ts";
import { scratch } from "../../test/harness.ts";
import { fileFence } from "../fence-file.ts";
import { bridges } from "./bridges.ts";
import { isAdmitted } from "./admitted.ts";
import { fetchLibrary } from "./intake.ts";
import { IntakeRefused } from "./intake-commit.ts";
import { limits as standard } from "./limits.ts";
import type { BridgeAccount, PoolOptions } from "./pool.ts";
import type { BridgeCalls, Health } from "./remote.ts";
import { bridgeStops } from "./stops.ts";

const read = (name: string, input: Schema.Json = 1) => ({ operations }: BridgeCalls) => {
  const own = operations?.[name];
  return own?.effect === "read" ? own.run(input) : Effect.die(new Error(`no read ${name}`));
};
const post = (text: string, account = "a") => ({ post: send }: BridgeCalls) => send?.({ id: WriteRequestId.make(text), thread: { platform: "probe", account, id: ThreadId.make("t") }, content: { text } }) ?? Effect.die(new Error("no post"));
const failureOf = <A, E extends { readonly _tag: string }>(call: Effect.Effect<A, E>) => Effect.runPromise(Effect.match(call, { onSuccess: () => "answered", onFailure: ({ _tag }) => _tag }));

describe("the worker of an account", () => {
  test("starts once for two first calls, and stays for the next one", async () => {
    const { use, starts, healthOf } = await pooled();
    const before = await healthOf("a");
    const answers = await Effect.runPromise(Effect.all([use("a", read("echo", 1)), use("a", read("echo", 2))], { concurrency: "unbounded" }));
    expect({ before, answers, later: await Effect.runPromise(use("a", read("echo", 3))), starts: starts("a"), health: await healthOf("a") }).toEqual({ before: { state: "disconnected", isDue: false }, answers: [1, 2], later: 3, starts: 1, health: { state: "ready", isDue: false } });
  }, 30_000);

  test("starts 6 times in all when it ends at each start, and the other account answers meanwhile", async () => {
    const { use, plant, starts, healthOf } = await pooled();
    plant("a", "crash");
    expect(await failureOf(use("a", read("echo")))).toBe("SessionUnavailable");
    const during = { health: await healthOf("a"), other: await Effect.runPromise(use("b", read("echo", 1))) };
    expect(during).toEqual({ health: { state: "disconnected", isDue: true }, other: 1 });
    await settled(() => starts("a") === 6, 20_000);
    await Bun.sleep(1_500);
    expect({ starts: starts("a"), health: await healthOf("a"), next: await failureOf(use("a", read("echo"))), after: starts("a"), other: starts("b") }).toEqual({ starts: 6, health: { state: "disconnected", isDue: false }, next: "SessionUnavailable", after: 6, other: 1 });
  }, 60_000);

  test("comes back after a crash without sending the write again", async () => {
    const { use, starts, notes } = await pooled();
    const sent = await Effect.runPromise(use("a", post("exit")));
    await settled(() => starts("a") === 2);
    const answer = await Effect.runPromise(use("a", read("echo", 1)));
    expect({ sent: sent._tag, answer, notes: notes().filter((note) => note.startsWith("sent")) }).toEqual({ sent: "Unknown", answer: 1, notes: ["sent exit"] });
  }, 30_000);

  test("hands over what its bridge reports before anyone calls it", async () => {
    const taken: string[] = [];
    const { use, plant, healthOf } = await pooled({ takes: ({ account }, { _tag }) => Effect.sync(() => void taken.push(`${account} ${_tag}`)) });
    plant("a", "speaks-first");
    await Effect.runPromise(use("a", () => Effect.void));
    await settled(() => taken.length > 0);
    await Bun.sleep(100);
    expect({ taken, health: await healthOf("a") }).toEqual({ taken: ["a Batch"], health: { state: "rate_limited", isDue: true } });
  });

  test("that is signed out starts no more by itself", async () => {
    const { use, plant, starts, healthOf } = await pooled();
    plant("a", "signed-out");
    expect(await failureOf(use("a", read("echo")))).toBe("SessionUnavailable");
    await Bun.sleep(300);
    expect({ starts: starts("a"), health: await healthOf("a") }).toEqual({ starts: 1, health: { state: "signed_out", isDue: false } });
  }, 30_000);

  test("starts again after a renewal, however often it was signed out before", async () => {
    const { pool, use, plant, starts, healthOf, directoryOf } = await pooled();
    plant("a", "signed-out");
    for (let count = 1; count <= 7; count += 1) await failureOf(use("a", read("echo")));
    const before = { starts: starts("a"), health: (await healthOf("a")).state };
    rmSync(path.join(directoryOf("a"), "signed-out"));
    await Effect.runPromise(pool.renew(["a"]));
    expect({ before, answer: await Effect.runPromise(use("a", read("echo", 1))) }).toEqual({ before: { starts: 6, health: "signed_out" }, answer: 1 });
  }, 30_000);

  test("is busy while its limit of calls waits for the start", async () => {
    const { pool, use } = await pooled();
    const calls = Array.from({ length: 32 }, () => Effect.runPromise(use("a", read("echo", 1))));
    const during = pool.busy("a") !== undefined;
    await Promise.all(calls);
    expect({ during, after: pool.busy("a") }).toEqual({ during: true, after: undefined });
  }, 30_000);

  test("whose settings cannot be read once starts with the next call", async () => {
    let isBroken = true;
    const { use } = await pooled({}, (account) => {
      if (isBroken) throw new Error("disk");
      return account;
    });
    const first = await failureOf(use("a", read("echo")));
    isBroken = false;
    expect({ first, next: await Effect.runPromise(use("a", read("echo", 1))) }).toEqual({ first: "SessionUnavailable", next: 1 });
  }, 30_000);

  test("names when the next start is due", async () => {
    const { use, plant, pool } = await pooled({ restartMillis: 60_000 });
    plant("a", "crash");
    const from = Date.now();
    await failureOf(use("a", read("echo")));
    const { until } = await Effect.runPromise(pool.health("a"));
    const wait = until === undefined ? 0 : DateTime.toEpochMillis(until) - from;
    expect({ isAbout: wait > 55_000 && wait < 90_000, next: await failureOf(use("a", read("echo"))) }).toEqual({ isAbout: true, next: "SessionUnavailable" });
  }, 30_000);
});

describe("a bridge that may not run", () => {
  const cases: readonly (readonly [string, Partial<PoolOptions>, (account: BridgeAccount) => BridgeAccount, Health["state"]])[] = [
    ["outside of the fixed list", { admits: isAdmitted }, (account) => account, "incompatible"],
    ["that the lock lacks", { admits: () => true }, (account) => ({ ...account, bridge: "other" }), "incompatible"],
    ["from a folder without the switch", {}, (account) => ({ ...account, development: "/nowhere" }), "incompatible"],
    ["that is withdrawn", { isStopped: () => true }, (account) => account, "disconnected"],
  ];
  test.each(cases)("%s starts no process", async (_, options, change, state) => {
    const { use, pids, healthOf } = await pooled(options, change);
    expect({ next: await failureOf(use("a", read("echo"))), pids: pids(), health: await healthOf("a") }).toEqual({ next: "SessionUnavailable", pids: [], health: { state, isDue: false } });
  }, 30_000);

  test("whose word on its library differs from the lock starts no more by itself", async () => {
    const { use, starts, pids, healthOf } = await pooled({}, (account) => account, { bridge: "own" });
    expect({ first: await failureOf(use("a", read("echo"))), health: await healthOf("a"), pids: pids().length, connected: starts("a") }).toEqual({ first: "SessionUnavailable", health: { state: "incompatible", isDue: false }, pids: 1, connected: 0 });
  }, 30_000);

  test("is in no list of the engine", () => {
    expect(Object.keys(bridges).filter((id) => !isAdmitted(id))).toEqual([]);
  });

  test("from a folder runs with the switch, also when it names a library", async () => {
    const folder = scratch("folder-bridge");
    writeFileSync(path.join(folder, "bridge.ts"), `import { probeBridge } from ${JSON.stringify(path.join(import.meta.dir, "../../test/bridge/probe-bridge.ts"))};\nconst probe = probeBridge("");\nexport default { ...probe, capabilities: { ...probe.capabilities, library: { name: "app", version: "1.0.0", source: "https://registry.npmjs.org/app" } } };\n`);
    const { use } = await pooled({ isDevelopment: true }, (account) => ({ ...account, development: folder }));
    expect(await Effect.runPromise(use("a", read("echo", 7)))).toBe(7);
  }, 30_000);
});

describe("the library of a running worker", () => {
  test("is checked once for a start and five calls", async () => {
    const { pool, use, place, healthOf } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    const [tree] = await Effect.runPromise(place.worker.library.generations.trees(bridge));
    writeFileSync(path.join(tree?.folder ?? "", "node_modules", "app", "index.js"), "changed");
    const answers = [];
    for (const number of [1, 2, 3, 4, 5]) answers.push(await Effect.runPromise(use("a", read("echo", number))));
    await Effect.runPromise(pool.retire("a"));
    expect({ answers, next: await failureOf(use("a", read("echo"))), health: await healthOf("a") }).toEqual({ answers: [1, 2, 3, 4, 5], next: "SessionUnavailable", health: { state: "incompatible", isDue: false } });
  }, 30_000);

  test("stays when a new tree is published, and the next start takes the new one", async () => {
    const { pool, use, place, starts } = await pooled();
    const { library } = place.worker;
    const held = async () => (await Effect.runPromise(library.generations.trees(bridge))).map(({ state, leases }) => `${state} ${leases}`).toSorted();
    await Effect.runPromise(use("a", read("echo")));
    const { registry, stop } = registryOf(place.release.archives);
    await Effect.runPromise(fetchLibrary({ ...library, registry }, bridge));
    await stop();
    const during = { answer: await Effect.runPromise(use("a", read("echo", 2))), starts: starts("a"), trees: await held() };
    await Effect.runPromise(pool.renew(["a"]));
    expect({ during, next: await Effect.runPromise(use("a", read("echo", 3))), trees: await held() }).toEqual({ during: { answer: 2, starts: 1, trees: ["selected 0", "unselected 1"] }, next: 3, trees: ["selected 1", "unselected 0"] });
  }, 30_000);
});

describe("a private folder that another process holds", () => {
  test("starts no bridge until it is free", async () => {
    const { use, directoryOf, starts, healthOf } = await pooled({ limits: { lockMillis: 100 }, restartMillis: 300 });
    const during = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* fileFence(path.join(directoryOf("a"), "writer.lock"));
          return yield* Effect.promise(async () => ({ next: await failureOf(use("a", read("echo"))), starts: starts("a"), health: await healthOf("a") }));
        }),
      ),
    );
    await settled(() => starts("a") === 1);
    expect({ during, later: await Effect.runPromise(use("a", read("echo", 1))), starts: starts("a") }).toEqual({ during: { next: "SessionUnavailable", starts: 0, health: { state: "disconnected", isDue: true } }, later: 1, starts: 1 });
  }, 30_000);
});

describe("the withdrawal of a running bridge", () => {
  const withdrawable = async () => {
    const stops = bridgeStops([]);
    return { stops, ...(await pooled({ isStopped: stops.isStopped })) };
  };

  test("sends nothing from the moment of the stop, before its worker has ended", async () => {
    const { stops, use, notes, pids } = await withdrawable();
    await Effect.runPromise(use("a", read("echo")));
    stops.set([bridge]);
    expect({ next: await failureOf(use("a", post("late"))), sent: notes().filter((note) => note.startsWith("sent")), alive: pids().filter(isAlive).length }).toEqual({ next: "SessionUnavailable", sent: [], alive: 1 });
  }, 30_000);

  test("answers a call that left before, ends the worker, and runs again once the stop is gone", async () => {
    const { stops, pool, use, notes, pids, starts } = await withdrawable();
    const program = Effect.gen(function* () {
      yield* use("a", read("echo"));
      const slow = yield* Effect.forkChild(use("a", read("slow", 5)), { startImmediately: true });
      yield* Effect.sleep(Duration.millis(100));
      yield* pool.renew(["a"], () => stops.set([bridge]));
      return yield* Fiber.join(slow);
    });
    const before = await Effect.runPromise(program);
    const during = { next: await failureOf(use("a", post("late"))), alive: pids().filter(isAlive), starts: starts("a"), sent: notes().filter((note) => note.startsWith("sent")) };
    stops.set([]);
    expect({ before, during, back: await Effect.runPromise(use("a", read("echo", 6))), starts: starts("a") }).toEqual({ before: 5, during: { next: "SessionUnavailable", alive: [], starts: 1, sent: [] }, back: 6, starts: 2 });
  }, 30_000);
});

describe("the log of a worker", () => {
  const canary = "canary-of-a-message";

  test("names its start and its end, and no message, key, exception or account folder", async () => {
    const { pool, use, starts, logs } = await pooled();
    await Effect.runPromise(use("a", post(canary)));
    await Effect.runPromise(use("a", read("add", { key: canary, add: canary })));
    await Effect.runPromise(use("a", read("flood", { events: 1, bytes: 1 })));
    await failureOf(use("a", read("throws")));
    await failureOf(use("a", read("exit")));
    await settled(() => starts("a") === 2 && logs.length === 5);
    await Effect.runPromise(pool.retire("a"));
    expect(logs).toEqual(["started", "is ready", "ended: exited", "started", "is ready", "ended: ended"].map((fact) => `bridge worker of account a ${fact}`));
  }, 30_000);

  test("names why no process started", async () => {
    const { use, logs, place } = await pooled();
    const [tree] = await Effect.runPromise(place.worker.library.generations.trees(bridge));
    writeFileSync(path.join(tree?.folder ?? "", "node_modules", "app", "index.js"), canary);
    await failureOf(use("a", read("echo")));
    expect(logs).toEqual(["bridge worker of account a did not start: changed file"]);
  }, 30_000);
});

describe("the end of the worker of an account", () => {
  test("by a renewal lets the running call answer, saves until the end, and the next call starts anew", async () => {
    const { pool, use, starts, notes, sessionOf } = await pooled();
    const program = Effect.gen(function* () {
      yield* use("a", read("echo"));
      const slow = yield* Effect.forkChild(use("a", read("slow", 5)), { startImmediately: true });
      yield* Effect.sleep(Duration.millis(100));
      yield* pool.renew(["a"]);
      return yield* Fiber.join(slow);
    });
    const answer = await Effect.runPromise(program);
    const ended = notes().filter((note) => note.startsWith("end"));
    expect({ answer, ended, kept: [...sessionOf("a").keys()], next: await Effect.runPromise(use("a", read("echo", 1))), starts: starts("a") }).toEqual({ answer: 5, ended: ["end Success"], kept: ["end"], next: 1, starts: 2 });
  }, 30_000);

  test.each(["a renewal", "the end of the engine"])("by %s during the start saves a token that is renewed there", async (kind) => {
    const { pool, use, close, plant, notes, sessionOf } = await pooled();
    plant("a", "renews");
    const call = Effect.runFork(Effect.exit(use("a", read("echo"))));
    await settled(() => notes().includes("renewal sent"));
    await (kind === "a renewal" ? Effect.runPromise(pool.renew(["a"])) : close());
    const kept = new TextDecoder().decode(sessionOf("a").get("token"));
    await Effect.runPromise(Fiber.interrupt(call));
    expect(kept).toBe("new");
  }, 30_000);

  test("during the start saves a renewed token after the limit of the start", async () => {
    const { pool, use, plant, notes, logs, sessionOf } = await pooled({ limits: { readyMillis: 3_900, cleanEndMillis: 20_000 } });
    for (const name of ["renews", "slow-renewal"]) plant("a", name);
    const call = Effect.runFork(Effect.exit(use("a", read("echo"))));
    await settled(() => notes().includes("renewal sent"));
    await Effect.runPromise(pool.renew(["a"]));
    const kept = new TextDecoder().decode(sessionOf("a").get("token"));
    await Effect.runPromise(Fiber.interrupt(call));
    expect({ kept, log: logs.slice(0, 2) }).toEqual({ kept: "new", log: ["bridge worker of account a started", "bridge worker of account a ended: ended"] });
  }, 30_000);

  test("by a renewal during the start answers both calls that wait", async () => {
    const { pool, use, plant, starts } = await pooled();
    plant("a", "slow-start");
    const calls = [1, 2].map((input) => Effect.runPromise(use("a", read("echo", input))));
    await settled(() => starts("a") === 1);
    await Effect.runPromise(pool.renew(["a"]));
    expect({ answers: await Promise.all(calls), starts: starts("a") }).toEqual({ answers: [1, 2], starts: 2 });
  }, 30_000);

  test("by a disconnect is soon while its private folder is held", async () => {
    const { pool, use, directoryOf, logs } = await pooled();
    const ms = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* fileFence(path.join(directoryOf("a"), "writer.lock"));
          return yield* Effect.promise(async () => {
            const call = failureOf(use("a", read("echo")));
            await settled(() => logs.length === 1);
            await Bun.sleep(1_500);
            const from = performance.now();
            await Effect.runPromise(pool.retire("a"));
            await call;
            return performance.now() - from;
          });
        }),
      ),
    );
    expect(ms).toBeLessThan(3_000);
  }, 30_000);

  test("answers a call that waits for the start when the engine ends", async () => {
    const { use, close, plant, starts } = await pooled();
    plant("a", "slow-start");
    const call = failureOf(use("a", read("echo")));
    await settled(() => starts("a") === 1);
    await close();
    expect(await call).toBe("SessionUnavailable");
  }, 30_000);

  test("by a renewal leaves no second worker when the first one crashes meanwhile", async () => {
    const { pool, use, pids } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    const holding = Effect.runFork(use("a", (connection) => Effect.andThen(Effect.exit(read("hang")(connection)), Effect.sleep("1 second"))));
    await settled(() => pool.busy("a") === undefined);
    const renewing = Effect.runPromise(pool.renew(["a"]));
    for (const pid of pids()) process.kill(pid, "SIGKILL");
    await renewing;
    await Effect.runPromise(Fiber.await(holding));
    expect({ alive: pids().filter(isAlive).length, started: pids().length, next: await Effect.runPromise(use("a", read("echo", 1))) }).toEqual({ alive: 0, started: 1, next: 1 });
  }, 30_000);

  test("by a disconnect cuts a renewal short, and saves nothing more", async () => {
    const { pool, use, sessionOf } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    const hanging = Effect.runFork(Effect.exit(use("a", read("hang"))));
    await Bun.sleep(100);
    const renewing = Effect.runPromise(pool.renew(["a"], () => {}, Duration.seconds(20)));
    const from = performance.now();
    await Effect.runPromise(pool.retire("a"));
    const isSoon = performance.now() - from < 6_000;
    await renewing;
    await Effect.runPromise(Fiber.await(hanging));
    expect({ isSoon, kept: sessionOf("a").size }).toEqual({ isSoon: true, kept: 0 });
  }, 40_000);

  test("by a disconnect starts nothing for a call that waited", async () => {
    const { pool, use, plant, starts } = await pooled();
    plant("a", "slow-start");
    const call = failureOf(use("a", read("echo")));
    await settled(() => starts("a") === 1);
    await Effect.runPromise(pool.retire("a"));
    expect({ call: await call, starts: starts("a") }).toEqual({ call: "SessionUnavailable", starts: 1 });
  }, 30_000);

  test("by a crash takes its events and saves before the next worker starts", async () => {
    const taken: number[] = [];
    let saves = 0;
    const { use, starts, pids, notes, sessionOf } = await pooled({ takes: ({ generation }) => Effect.andThen(Effect.sleep("100 millis"), Effect.sync(() => void taken.push(generation))) }, (account) => ({
      ...account,
      keeper: { ...account.keeper, save: (change, isCurrent) => Effect.andThen(Effect.sleep((saves += 1) === 1 ? "1500 millis" : "0 millis"), account.keeper.save(change, isCurrent)) },
    }));
    await Effect.runPromise(use("a", read("echo")));
    const calls = [read("add", { key: "token", add: "old" }), read("flood", { events: 20, bytes: 1 })].map((call) => Effect.runFork(Effect.exit(use("a", call))));
    await settled(() => saves === 1 && notes().includes("left 0"));
    for (const pid of pids()) process.kill(pid, "SIGKILL");
    await settled(() => starts("a") === 2);
    const before = taken.length;
    await Effect.runPromise(use("a", read("add", { key: "token", add: "-new" })));
    await Bun.sleep(1_800);
    for (const call of calls) await Effect.runPromise(Fiber.await(call));
    expect({ token: new TextDecoder().decode(sessionOf("a").get("token")), before, late: taken.length - before }).toEqual({ token: "old-new", before: 20, late: 0 });
  }, 30_000);

  test("by a pause right after a crash names no new start", async () => {
    let taken = 0;
    const { pool, use, pids, starts, healthOf } = await pooled({ restartMillis: 300, takes: () => Effect.andThen(Effect.sleep("100 millis"), Effect.sync(() => (taken += 1))) });
    await Effect.runPromise(use("a", read("echo")));
    const call = Effect.runFork(Effect.exit(use("a", read("flood", { events: 20, bytes: 1 }))));
    await settled(() => taken > 0);
    for (const pid of pids()) process.kill(pid, "SIGKILL");
    await Effect.runPromise(Fiber.await(call));
    const before = await healthOf("a");
    const resting = Effect.runPromise(pool.rest("a"));
    const during = await healthOf("a");
    await resting;
    await Bun.sleep(900);
    expect({ before, during, starts: starts("a") }).toEqual({ before: { state: "disconnected", isDue: true }, during: { state: "disconnected", isDue: false }, starts: 1 });
  }, 30_000);

  test("by a crash during a renewal names no new start", async () => {
    const taking = Promise.withResolvers<void>();
    let hasTaken = false;
    const { pool, use, pids, starts, healthOf } = await pooled({ takes: () => Effect.andThen(Effect.sync(() => (hasTaken = true)), Effect.promise(() => taking.promise)) });
    const betweenTwoCalls = Effect.runFork(use("a", () => Effect.never));
    const call = failureOf(use("a", read("flood", { events: 1, bytes: 1 })));
    await settled(() => hasTaken);
    const renewing = Effect.runPromise(pool.renew(["a"], () => {}, Duration.seconds(20)));
    for (const pid of pids()) process.kill(pid, "SIGKILL");
    const failure = await call;
    const isDue: boolean[] = [];
    for (let look = 0; look < 20; look += 1) {
      isDue.push((await healthOf("a")).isDue);
      await Bun.sleep(20);
    }
    taking.resolve();
    await renewing;
    await Effect.runPromise(Fiber.interrupt(betweenTwoCalls));
    expect({ failure, isDue: isDue.includes(true), after: await healthOf("a"), starts: starts("a") }).toEqual({ failure: "ChatError", isDue: false, after: { state: "disconnected", isDue: false }, starts: 1 });
  }, 30_000);

  test.each(["retire", "forget"] as const)("by %s right after a crash saves and takes nothing more", async (how) => {
    let taken = 0;
    let saves = 0;
    const { pool, use, pids, healthOf, sessionOf } = await pooled({ restartMillis: 60_000, takes: () => Effect.andThen(Effect.sleep("100 millis"), Effect.sync(() => (taken += 1))) }, (account) => ({
      ...account,
      keeper: { ...account.keeper, save: (change, isCurrent) => Effect.andThen(Effect.andThen(Effect.sync(() => (saves += 1)), Effect.sleep("1 second")), account.keeper.save(change, isCurrent)) },
    }));
    await Effect.runPromise(use("a", read("echo")));
    const calls = [read("add", { key: "token", add: "old" }), read("flood", { events: 40, bytes: 1 })].map((call) => Effect.runFork(Effect.exit(use("a", call))));
    await settled(() => saves === 1 && taken > 0);
    for (const pid of pids()) process.kill(pid, "SIGKILL");
    for (const call of calls) await Effect.runPromise(Fiber.await(call));
    const health = await healthOf("a");
    const next = await failureOf(use("a", read("echo")));
    await Effect.runPromise(pool[how]("a"));
    const before = taken;
    await Bun.sleep(1_500);
    expect({ health, next, isCut: before < 40, kept: sessionOf("a").size, late: taken - before }).toEqual({ health: { state: "disconnected", isDue: true }, next: "SessionUnavailable", isCut: true, kept: 0, late: 0 });
  }, 30_000);

  test("by a crash keeps a change that the engine is saving", async () => {
    let saves = 0;
    const { use, starts, pids, sessionOf } = await pooled({}, (account) => ({
      ...account,
      keeper: { ...account.keeper, save: (change, isCurrent) => Effect.andThen(Effect.andThen(Effect.sync(() => (saves += 1)), Effect.sleep("500 millis")), account.keeper.save(change, isCurrent)) },
    }));
    await Effect.runPromise(use("a", read("echo")));
    const call = Effect.runFork(Effect.exit(use("a", read("add", { key: "token", add: "new" }))));
    await settled(() => saves === 1);
    for (const pid of pids()) process.kill(pid, "SIGKILL");
    await settled(() => starts("a") === 2);
    await Effect.runPromise(Fiber.await(call));
    expect(new TextDecoder().decode(sessionOf("a").get("token"))).toBe("new");
  }, 30_000);

  test.each([
    ["renew", ["token", "end"]],
    ["rest", ["token", "end"]],
    ["retire", ["token"]],
  ] as const)("by %s is over before the engine has ended", async (how, kept) => {
    const { pool, use, close, notes, pids, sessionOf } = await pooled();
    await Effect.runPromise(use("a", read("add", { key: "token", add: "new" })));
    const leaving = Effect.runPromise(how === "renew" ? pool.renew(["a"]) : pool[how]("a"));
    await Bun.sleep(50);
    await close();
    const seen = { alive: pids().filter(isAlive), ends: notes().filter((note) => note.startsWith("end")).length, kept: [...sessionOf("a").keys()] };
    await leaving;
    expect(seen).toEqual({ alive: [], ends: 1, kept: [...kept] });
  }, 30_000);

  test("by a removal takes the private folder before the engine has ended", async () => {
    const { pool, use, close, directoryOf, pids } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    const forgetting = Effect.runPromise(pool.forget("a"));
    await Bun.sleep(50);
    await close();
    const seen = { folder: existsSync(directoryOf("a")), alive: pids().filter(isAlive) };
    await forgetting;
    expect(seen).toEqual({ folder: false, alive: [] });
  }, 30_000);

  test("by a removal takes the private folder although its caller left", async () => {
    const { pool, use, close, plant, directoryOf, pids } = await pooled();
    plant("a", "slow-end");
    await Effect.runPromise(use("a", read("echo")));
    const forgetting = Effect.runFork(pool.forget("a"));
    await Bun.sleep(100);
    const before = existsSync(directoryOf("a"));
    await Effect.runPromise(Fiber.interrupt(forgetting));
    await close();
    expect({ before, after: existsSync(directoryOf("a")), alive: pids().filter(isAlive) }).toEqual({ before: true, after: false, alive: [] });
  }, 30_000);

  test("by a renewal that waits for a call is soon when the engine ends", async () => {
    const { pool, use, close, pids } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    const hanging = failureOf(use("a", read("hang")));
    await Bun.sleep(100);
    const renewing = Effect.runPromise(pool.renew(["a"], () => {}, Duration.seconds(20)));
    const from = performance.now();
    await close();
    const seen = { isSoon: performance.now() - from < 6_000, alive: pids().filter(isAlive) };
    await renewing;
    expect({ ...seen, call: await hanging }).toEqual({ isSoon: true, alive: [], call: "ChatError" });
  }, 40_000);

  test("answers a first call that arrives as the engine ends", async () => {
    const { use, close } = await pooled();
    const call = failureOf(use("a", read("echo")));
    await close();
    expect(await Promise.race([call, Bun.sleep(5_000).then(() => "no answer")])).toBe("SessionUnavailable");
  }, 30_000);

  test("by a renewal during the start saves a renewed token before the engine has ended", async () => {
    const { pool, use, close, plant, notes, sessionOf } = await pooled();
    plant("a", "renews");
    const call = Effect.runFork(Effect.exit(use("a", read("echo"))));
    await settled(() => notes().includes("renewal sent"));
    const renewing = Effect.runPromise(pool.renew(["a"]));
    await Bun.sleep(50);
    await close();
    const kept = new TextDecoder().decode(sessionOf("a").get("token"));
    await renewing;
    await Effect.runPromise(Fiber.interrupt(call));
    expect(kept).toBe("new");
  }, 30_000);

  test("by the end of the engine sends no write of a caller that has its connection already", async () => {
    const { use, close, plant, notes } = await pooled();
    plant("a", "slow-end");
    let isReady = false;
    let write = () => {};
    const written = new Promise<void>((resolve) => (write = resolve));
    const sending = Effect.runPromise(use("a", (connection) => Effect.andThen(Effect.sync(() => (isReady = true)), Effect.andThen(Effect.promise(() => written), post("late")(connection)))));
    await settled(() => isReady);
    const closing = close();
    await Bun.sleep(200);
    write();
    const { _tag } = await sending;
    await closing;
    expect({ _tag, sent: notes().filter((note) => note.startsWith("sent")) }).toEqual({ _tag: "Rejected", sent: [] });
  }, 30_000);

  test("answers every caller while the engine ends, and sends nothing more", async () => {
    const accounts = ["a", "b", "c"];
    const { pool, use, close, plant, notes, pids } = await pooled();
    for (const account of accounts) plant(account, "slow-end");
    await Effect.runPromise(Effect.forEach(accounts, (account) => use(account, read("echo")), { concurrency: "unbounded" }));
    const closing = close();
    await Bun.sleep(200);
    const during = await failureOf(use("a", post("late")));
    await Effect.runPromise(Effect.all([pool.retire("a"), pool.renew(["b"]), pool.rest("c")], { concurrency: "unbounded" }));
    const alive = pids().filter(isAlive);
    const after = await Promise.all(accounts.map((account) => failureOf(use(account, read("echo")))));
    await Effect.runPromise(Effect.forEach(accounts, pool.retire, { concurrency: "unbounded" }));
    await closing;
    expect({ during, alive, after, sent: notes().filter((note) => note.startsWith("sent")) }).toEqual({ during: "SessionUnavailable", alive: [], after: ["SessionUnavailable", "SessionUnavailable", "SessionUnavailable"], sent: [] });
  }, 30_000);

  test("by a renewal waits no longer than its limit for a call", async () => {
    const { pool, use, healthOf } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    const program = Effect.gen(function* () {
      const hanging = yield* Effect.forkChild(Effect.flip(use("a", read("hang"))), { startImmediately: true });
      yield* pool.renew(["a"], () => {}, Duration.millis(200));
      return yield* Fiber.join(hanging);
    });
    expect({ lost: (await Effect.runPromise(program))._tag, health: await healthOf("a") }).toEqual({ lost: "ChatError", health: { state: "disconnected", isDue: false } });
  }, 30_000);

  test("by a disconnect saves nothing more, and refuses a call meanwhile", async () => {
    const { pool, use, notes, sessionOf, pids, healthOf } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    const retiring = Effect.runPromise(pool.retire("a"));
    const during = await failureOf(use("a", read("echo")));
    await retiring;
    expect({ during, ended: notes().filter((note) => note.startsWith("end")), kept: sessionOf("a").size, alive: pids().filter(isAlive), health: await healthOf("a") }).toEqual({ during: "SessionUnavailable", ended: ["end Failure"], kept: 0, alive: [], health: { state: "disconnected", isDue: false } });
  }, 30_000);

  test("by a pause leaves a worker with a new call alone", async () => {
    const { pool, use, pids } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    const program = Effect.gen(function* () {
      const hanging = yield* Effect.forkChild(use("a", read("hang")), { startImmediately: true });
      yield* Effect.sleep(Duration.millis(50));
      yield* pool.rest("a");
      const during = pids().filter(isAlive).length;
      yield* Fiber.interrupt(hanging);
      yield* pool.rest("a");
      return { during, after: pids().filter(isAlive).length };
    });
    expect(await Effect.runPromise(program)).toEqual({ during: 1, after: 0 });
  }, 30_000);

  test("by a pause leaves a start alone that a call waits for", async () => {
    const { pool, use, plant, starts } = await pooled();
    plant("a", "slow-start");
    const call = Effect.runPromise(use("a", read("echo", 1)));
    await settled(() => starts("a") === 1);
    await Effect.runPromise(pool.rest("a"));
    expect({ answer: await call, starts: starts("a") }).toEqual({ answer: 1, starts: 1 });
  }, 30_000);

  test.each(["retire", "rest"] as const)("by %s ends a new start that is due", async (how) => {
    const { pool, use, plant, starts, healthOf, directoryOf } = await pooled({ restartMillis: 400 });
    plant("a", "crash");
    await failureOf(use("a", read("echo")));
    await Effect.runPromise(pool[how]("a"));
    const health = await healthOf("a");
    rmSync(path.join(directoryOf("a"), "crash"));
    await Bun.sleep(1_500);
    expect({ starts: starts("a"), health }).toEqual({ starts: 1, health: { state: "disconnected", isDue: false } });
  }, 30_000);

  test("by a removal takes the private folder with it", async () => {
    const { pool, use, directoryOf, pids } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    const forgetting = Effect.runPromise(pool.forget("a"));
    const during = await failureOf(use("a", read("echo")));
    await forgetting;
    expect({ during, folder: existsSync(directoryOf("a")), alive: pids().filter(isAlive) }).toEqual({ during: "SessionUnavailable", folder: false, alive: [] });
  }, 30_000);

  test("by the end of the engine runs side by side for 5 accounts", async () => {
    const accounts = ["a", "b", "c", "d", "e"];
    const { use, close, plant, pids, notes } = await pooled();
    for (const account of accounts) plant(account, "slow-end");
    await Effect.runPromise(Effect.forEach(accounts, (account) => use(account, read("echo")), { concurrency: "unbounded" }));
    const from = performance.now();
    await close();
    expect({ alive: pids().filter(isAlive), ended: notes().filter((note) => note === "end Success").length, isSoon: performance.now() - from < 6_000 }).toEqual({ alive: [], ended: 5, isSoon: true });
  }, 60_000);
});

describe("the posts that wait too long", () => {
  const sweeping = (lapses: (account: string, time: number) => Effect.Effect<void, IntakeRefused>, limits: PoolOptions["limits"]) => {
    const times = new Map<string, number>();
    const change = (held: BridgeAccount): BridgeAccount => {
      const account = path.basename(held.folders.directory);
      const counted = Effect.suspend(() => {
        const time = (times.get(account) ?? 0) + 1;
        times.set(account, time);
        return lapses(account, time);
      });
      return { ...held, intake: { ...held.intake, lapses: counted } };
    };
    return Effect.promise(() => pooled({ ...(limits === undefined ? {} : { limits }) }, change)).pipe(Effect.map((held) => ({ ...held, times: (account: string) => times.get(account) ?? 0 })), Effect.runPromise);
  };
  const failing = (time: number) => (time === 1 ? Effect.fail(new IntakeRefused({ reason: "store" })) : time === 2 ? Effect.die("planted") : Effect.void);

  test("are looked at again and again beside a worker, also after a failure, and the worker stays", async () => {
    const { use, times, starts } = await sweeping((_, time) => failing(time), { lapseMillis: 50 });
    await Effect.runPromise(use("a", read("echo")));
    expect({ isRepeated: await settled(() => times("a") > 3), answer: await Effect.runPromise(use("a", read("echo", 2))), starts: starts("a") }).toEqual({ isRepeated: true, answer: 2, starts: 1 });
  }, 30_000);

  test("are looked at again and again without a worker, also after a failure, and an account with a worker is left alone", async () => {
    const { pool, use, times, starts } = await sweeping((_, time) => failing(time), { idleLapseMillis: 50 });
    await Effect.runPromise(use("b", read("echo")));
    const sweep = Effect.runFork(pool.lapsing(Effect.succeed(["a", "b"])));
    const isRepeated = await settled(() => times("a") > 3);
    await Effect.runPromise(Fiber.interrupt(sweep));
    expect({ isRepeated, beside: times("b"), starts: [starts("a"), starts("b")] }).toEqual({ isRepeated: true, beside: 0, starts: [0, 1] });
  }, 30_000);

  test("hold back a worker that is wanted meanwhile until the look is over", async () => {
    const [reached, open] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    const { pool, use, starts, pids } = await sweeping(() => Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(open)), {});
    const sweep = Effect.runFork(pool.lapsing(Effect.succeed(["a"])));
    await Effect.runPromise(Deferred.await(reached));
    const call = Effect.runPromise(use("a", read("echo", 1)));
    const during = await settled(() => pids().length > 0, 2_000);
    await Effect.runPromise(Deferred.succeed(open, undefined));
    const answer = await call;
    await Effect.runPromise(Fiber.interrupt(sweep));
    expect({ during, answer, starts: starts("a") }).toEqual({ during: false, answer: 1, starts: 1 });
  }, 30_000);
});

describe("the work on an account while its worker is away", () => {
  const working = async (waitMillis = standard.readyMillis) => {
    const limits = { readyMillis: waitMillis };
    const place = await pooled({ limits });
    limits.readyMillis = standard.readyMillis;
    await Effect.runPromise(place.use("a", read("echo")));
    const gate = Deferred.makeUnsafe<void>();
    const began = Deferred.makeUnsafe<number>();
    const work = Effect.andThen(Effect.suspend(() => Deferred.succeed(began, place.pids().filter(isAlive).length)), Deferred.await(gate));
    return { ...place, gate, began, work };
  };

  test("starts once the worker is gone, and a call waits for it and gets the next worker", async () => {
    const { pool, use, plant, pids, gate, began, work } = await working();
    plant("a", "slow-end");
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const away = yield* Effect.forkScoped(pool.away("a", Effect.as(work, "done")), { startImmediately: true });
      const call = yield* Effect.forkScoped(use("a", read("echo", 2)), { startImmediately: true });
      const alive = yield* Deferred.await(began);
      yield* Effect.sleep("200 millis");
      const during = { alive, isWaiting: call.pollUnsafe() === undefined, started: pids().length };
      yield* Deferred.succeed(gate, undefined);
      return { during, answers: [yield* Fiber.join(away), yield* Fiber.join(call)], started: pids().length };
    })));
    expect(seen).toEqual({ during: { alive: 0, isWaiting: true, started: 1 }, answers: ["done", 2], started: 2 });
  }, 60_000);

  test("keeps a call no longer than a worker has for its start", async () => {
    const { pool, use, gate, began, work } = await working(500);
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const away = yield* Effect.forkScoped(pool.away("a", work), { startImmediately: true });
      yield* Deferred.await(began);
      const call = yield* Effect.promise(() => failureOf(use("a", read("echo", 2))));
      const isOver = away.pollUnsafe() !== undefined;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(away);
      return { call, isOver, next: yield* use("a", read("echo", 3)) };
    })));
    expect(seen).toEqual({ call: "SessionUnavailable", isOver: false, next: 3 });
  }, 60_000);

  test.each([
    ["fails", Effect.fail("refused")],
    ["dies", Effect.die("refused")],
    ["is interrupted", Effect.interrupt],
  ] as const)("frees the account when it %s", async (_, work) => {
    const { pool, use } = await working();
    const ended = await Effect.runPromise(Effect.exit(pool.away("a", work)));
    expect({ isFailure: Exit.isFailure(ended), next: await Effect.runPromise(use("a", read("echo", 3))) }).toEqual({ isFailure: true, next: 3 });
  }, 60_000);

  test.each(["retire", "forget"] as const)("gives a waiting call no worker after a %s in the meantime", async (how) => {
    const { pool, use, pids, gate, began, work } = await working();
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const away = yield* Effect.forkScoped(pool.away("a", work), { startImmediately: true });
      yield* Deferred.await(began);
      const call = yield* Effect.forkScoped(Effect.promise(() => failureOf(use("a", read("echo", 2)))), { startImmediately: true });
      const ending = yield* Effect.forkScoped(pool[how]("a"), { startImmediately: true });
      yield* Effect.sleep("100 millis");
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(away);
      yield* Fiber.join(ending);
      return { call: yield* Fiber.join(call), started: pids().length };
    })));
    expect(seen).toEqual({ call: "SessionUnavailable", started: 1 });
  }, 60_000);
});

describe("the sign-in of an account that has a worker", () => {
  const signing = async (options: Partial<PoolOptions> = {}) => {
    const place = await pooled(options, undefined, { bridge: "signing" });
    const start = (script: string, account = "a") => place.pool.signIn(account, LoginAttemptId.make(script), { bridge, route: RouteId.make("r"), folders: { directory: place.directoryOf(account), assets: scratch("assets") }, keeper: place.keeperOf(account) });
    const alive = () => place.pids().filter(isAlive).length;
    return { ...place, start, alive };
  };

  test("starts after that worker is gone, and the next worker starts after the sign-in is gone", async () => {
    const { use, start, plant, pids, alive, beside, notes } = await signing();
    plant("a", "slow-end");
    const before = await Effect.runPromise(use("a", read("echo")));
    const during = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { next } = yield* start("shows");
      const { _tag } = yield* next();
      return { _tag, alive: alive(), call: yield* Effect.promise(() => failureOf(use("a", read("echo")))), started: pids().length };
    })));
    const after = { alive: alive(), answer: await Effect.runPromise(use("a", read("echo", 2))) };
    expect({ before, during, after, beside: beside(), notes: notes() }).toEqual({
      before: 1,
      during: { _tag: "Offer", alive: 1, call: "SessionUnavailable", started: 2 },
      after: { alive: 0, answer: 2 },
      beside: [],
      notes: ["start a", "end Success", "signs in shows", "start a"],
    });
  }, 60_000);

  test("keeps the account closed after its end until the one who started it lets go", async () => {
    const { use, start, pids } = await signing();
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { next } = yield* start("unauthenticated");
      const { _tag } = yield* next();
      return { _tag, call: yield* Effect.promise(() => failureOf(use("a", read("echo")))), started: pids().length };
    })));
    expect({ ...seen, next: await Effect.runPromise(use("a", read("echo", 3))) }).toEqual({ _tag: "Unproven", call: "SessionUnavailable", started: 1, next: 3 });
  }, 60_000);

  test("waits for an earlier sign-in of the same account, and leaves another account alone", async () => {
    const { use, start, beside } = await signing();
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const first = yield* Scope.fork(yield* Effect.scope);
      yield* Effect.flatMap(Scope.provide(start("shows"), first), ({ next }) => next());
      const second = yield* Effect.forkScoped(Effect.flatMap(start("shows"), ({ next }) => next()));
      yield* Effect.sleep("500 millis");
      const waits = second.pollUnsafe() === undefined;
      const between = beside().length;
      yield* Scope.close(first, Exit.void);
      return { waits, between, second: (yield* Fiber.join(second))._tag, other: yield* use("b", read("echo", 4)) };
    })));
    expect(seen).toEqual({ waits: true, between: 0, second: "Offer", other: 4 });
  }, 60_000);

  test.each(["retire", "forget"] as const)("ends with the account by %s, and so does a sign-in that waits for it", async (how) => {
    const { pool, start, alive, pids, directoryOf } = await signing();
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const first = yield* Scope.fork(yield* Effect.scope);
      const { next } = yield* Scope.provide(start("shows"), first);
      const shown = yield* next();
      const waiting = yield* Effect.forkScoped(Effect.exit(start("shows")));
      yield* Effect.sleep("100 millis");
      yield* pool[how]("a");
      const ended = { alive: alive(), folder: existsSync(directoryOf("a")), end: (yield* next(shown._tag === "Offer" ? shown : undefined))._tag };
      yield* Scope.close(first, Exit.void);
      return { ...ended, waiting: (yield* Fiber.join(waiting))._tag };
    })));
    expect({ ...seen, started: pids().length }).toEqual({ alive: 0, folder: how === "retire", end: "Stopped", waiting: "Failure", started: 1 });
  }, 60_000);

  test("is let go by its caller only after its process is gone, also while a disconnect ends it", async () => {
    const { pool, start, alive, notes } = await signing({ limits: { cleanEndMillis: 1_000 } });
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const caller = yield* Scope.fork(yield* Effect.scope);
      yield* Effect.flatMap(Scope.provide(start("loops"), caller), ({ next }) => next());
      yield* Effect.promise(() => settled(() => notes().includes("loops")));
      const disconnect = yield* Effect.forkScoped(pool.retire("a"));
      yield* Effect.sleep("100 millis");
      const before = alive();
      yield* Scope.close(caller, Exit.void);
      const after = alive();
      yield* Fiber.join(disconnect);
      return { before, after };
    })));
    expect(seen).toEqual({ before: 1, after: 0 });
  }, 60_000);

  test.each(["cancel", "retire"] as const)("is gone with its process once a deletion beside a running %s is done", async (how) => {
    const { pool, start, alive, notes, directoryOf } = await signing({ limits: { cleanEndMillis: 1_000 } });
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const caller = yield* Scope.fork(yield* Effect.scope);
      yield* Effect.flatMap(Scope.provide(start("loops"), caller), ({ next }) => next());
      yield* Effect.promise(() => settled(() => notes().includes("loops")));
      yield* Effect.forkScoped(how === "cancel" ? Scope.close(caller, Exit.void) : pool.retire("a"));
      yield* Effect.sleep("100 millis");
      const before = alive();
      yield* pool.forget("a");
      return { before, after: alive(), folder: existsSync(directoryOf("a")) };
    })));
    expect(seen).toEqual({ before: 1, after: 0, folder: false });
  }, 60_000);

  test("is refused while the account is deleted", async () => {
    const { pool, use, start, plant, alive, directoryOf } = await signing();
    plant("a", "slow-end");
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* use("a", read("echo"));
      const deleting = yield* Effect.forkScoped(pool.forget("a"));
      yield* Effect.sleep("300 millis");
      const arrived = yield* Effect.exit(start("shows"));
      yield* Fiber.join(deleting);
      return { arrived: arrived._tag, alive: alive(), folder: existsSync(directoryOf("a")) };
    })));
    expect(seen).toEqual({ arrived: "Failure", alive: 0, folder: false });
  }, 60_000);

  test("is refused until the last of two deletions is done", async () => {
    const { pool, start, pids } = await signing();
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const [first, second] = [yield* Effect.forkScoped(pool.forget("a")), yield* Effect.forkScoped(pool.forget("a"))];
      yield* Fiber.join(first);
      const isOver = second.pollUnsafe() !== undefined;
      const between = yield* Effect.exit(start("shows"));
      yield* Fiber.join(second);
      return { isOver, between: between._tag, started: pids().length };
    })));
    expect(seen).toEqual({ isOver: false, between: "Failure", started: 0 });
  }, 60_000);

  test("that the person wants right after a disconnect starts, also while the disconnect runs", async () => {
    const { pool, use, start, plant, alive } = await signing();
    plant("a", "slow-end");
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* use("a", read("echo"));
      const disconnect = yield* Effect.forkScoped(pool.retire("a"), { startImmediately: true });
      const { next } = yield* start("shows");
      const { _tag } = yield* next();
      return { _tag, isDisconnected: disconnect.pollUnsafe() !== undefined, alive: alive() };
    })));
    expect(seen).toEqual({ _tag: "Offer", isDisconnected: true, alive: 1 });
  }, 60_000);

  test.each([["waits", "stop"], ["waits", "close"], ["runs", "stop"], ["runs", "close"]] as const)("that %s ends with a %s of its bridge or of the pool", async (when, how) => {
    let isStopped = false;
    const { pool, use, start, plant, alive, close } = await signing({ isStopped: () => isStopped });
    plant("a", "slow-end");
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      if (when === "waits") yield* use("a", read("echo"));
      const starting = yield* Effect.forkScoped(Effect.exit(Effect.tap(start("shows"), ({ next }) => next())));
      yield* when === "waits" ? Effect.sleep("300 millis") : Fiber.join(starting);
      const before = alive();
      yield* how === "stop" ? pool.renew(["a"], () => void (isStopped = true)) : Effect.promise(close);
      const signIn = yield* Fiber.join(starting);
      return { before, started: signIn._tag, alive: alive() };
    })));
    expect(seen).toEqual({ before: 1, started: when === "waits" ? "Failure" : "Success", alive: 0 });
  }, 60_000);

  test("runs alone, wherever the scheduler interrupts it, beside a second one and beside a call", async () => {
    const { pool, use, start, pids, alive } = await signing();
    const steps = [2, 3, 4, 5, 6, 7, 9, 12];
    const beginnings = steps.flatMap((count) => {
      const often = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.provideService(Effect.exit(Effect.asVoid(work)), References.MaxOpsBeforeYield, count);
      const [two, mixed] = [`two-${count}`, `mixed-${count}`];
      return [often(start("shows", two)), often(start("shows", two)), often(start("shows", mixed)), often(use(mixed, read("echo")))];
    });
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* Effect.forEach(beginnings, (beginning) => Effect.forkScoped(beginning), { discard: true });
      yield* Effect.promise(() => settled(() => pids().length >= 2 * steps.length));
      yield* Effect.sleep("500 millis");
      expect(alive()).toBe(2 * steps.length);
      yield* Effect.forEach(steps, (count) => pool.retire(`two-${count}`), { concurrency: "unbounded", discard: true });
      expect(alive()).toBe(steps.length);
    })));
  }, 60_000);

  test("is refused at once for a call while the worker before it still ends", async () => {
    const { use, start, plant, alive } = await signing();
    plant("a", "slow-end");
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* use("a", read("echo"));
      const starting = yield* Effect.forkScoped(start("shows"), { startImmediately: true });
      const call = yield* Effect.promise(() => failureOf(use("a", read("echo"))));
      return { call, alive: alive(), isStarted: starting.pollUnsafe() !== undefined };
    })));
    expect(seen).toEqual({ call: "SessionUnavailable", alive: 1, isStarted: false });
  }, 60_000);

  test("is alone when it starts after a call has found the account free", async () => {
    const { use, start, pids, alive } = await signing();
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const clock = yield* Clock.Clock;
      const signedIn = yield* Effect.cached(Scope.provide(Effect.flatMap(start("shows"), ({ next }) => next()), scope));
      const overtaken: Clock.Clock = {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeMillis: Effect.andThen(Effect.orDie(signedIn), clock.currentTimeMillis),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration),
      };
      const call = yield* Effect.promise(() => failureOf(Effect.provideService(use("a", read("echo")), Clock.Clock, overtaken)));
      return { call, signIn: (yield* signedIn)._tag, started: pids().length, alive: alive() };
    })));
    expect(seen).toEqual({ call: "SessionUnavailable", signIn: "Offer", started: 1, alive: 1 });
  }, 60_000);

  test("that hangs keeps no other worker alive at the end of the pool", async () => {
    const { use, start, pids, alive, notes, close } = await signing({ limits: { cleanEndMillis: 3_000 } });
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* use("b", read("echo"));
      const other = pids()[0] ?? 0;
      yield* Effect.flatMap(start("loops"), ({ next }) => next());
      yield* Effect.promise(() => settled(() => notes().includes("loops")));
      const closing = yield* Effect.forkScoped(Effect.promise(close));
      yield* Effect.promise(() => settled(() => !isAlive(other)));
      const during = alive();
      yield* Fiber.join(closing);
      return { during, after: alive() };
    })));
    expect(seen).toEqual({ during: 1, after: 0 });
  }, 60_000);

  test("is gone once a disconnect during its start is done", async () => {
    const { pool, start, alive } = await signing();
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const starting = yield* Effect.forkScoped(Effect.exit(start("shows")));
      yield* Effect.yieldNow;
      yield* pool.retire("a");
      const after = alive();
      yield* Fiber.join(starting);
      yield* Effect.sleep("1 second");
      return { after, later: alive() };
    })));
    expect(seen).toEqual({ after: 0, later: 0 });
  }, 60_000);

  test.each(["stop", "close"] as const)("and the check of an address end with a %s of their bridge or of the pool", async (how) => {
    let isStopped = false;
    const { pool, alive, notes, close } = await signing({ isStopped: () => isStopped });
    const slow = Schema.decodeUnknownSync(SiteAddress)("https://slow.invented.example");
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { ask } = yield* pool.checkSites({ bridge, assets: scratch("assets") });
      const asking = yield* Effect.forkScoped(Effect.flip(ask(slow)));
      yield* Effect.promise(() => settled(() => notes().some((note) => note.startsWith("asks"))));
      const before = alive();
      yield* how === "stop" ? pool.renew([], () => void (isStopped = true)) : Effect.promise(close);
      return { before, after: alive(), answer: (yield* Fiber.join(asking))._tag };
    })));
    expect(seen).toEqual({ before: 1, after: 0, answer: "WorkerFailed" });
  }, 60_000);

  test("is refused for a bridge that is not admitted or is stopped, without a process", async () => {
    const outcomes = await Promise.all([{ admits: () => false }, { isStopped: () => true }].map(async (options) => {
      const { pool, start, pids } = await signing(options);
      const signIn = await failureOf(Effect.scoped(start("shows")));
      const check = await failureOf(Effect.scoped(pool.checkSites({ bridge, assets: scratch("assets") })));
      return { signIn, check, started: pids().length };
    }));
    const refused = { signIn: "SessionUnavailable", check: "WorkerFailed", started: 0 };
    expect(outcomes).toEqual([refused, refused]);
  }, 60_000);
});
