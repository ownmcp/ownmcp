import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { DateTime, Duration, Effect, Fiber } from "effect";
import { pooled } from "../../test/bridge/pooled.ts";
import { isAlive, settled } from "../../test/bridge/worker.ts";
import { scratch } from "../../test/harness.ts";
import type { BridgeAccount, PoolOptions } from "./pool.ts";
import type { BridgeCalls, Health } from "./remote.ts";

const read = (name: string, input: string | number = 1) => ({ operations }: BridgeCalls) => {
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

  test("that is signed out starts no more by itself", async () => {
    const { use, plant, starts, healthOf } = await pooled();
    plant("a", "signed-out");
    expect(await failureOf(use("a", read("echo")))).toBe("SessionUnavailable");
    await Bun.sleep(300);
    expect({ starts: starts("a"), health: await healthOf("a") }).toEqual({ starts: 1, health: { state: "signed_out", isDue: false } });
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
    ["outside of the admitted ones", { admits: () => false }, (account) => account, "incompatible"],
    ["with a changed library", {}, (account) => ({ ...account, bridge: "other" }), "incompatible"],
    ["from a folder without the switch", {}, (account) => ({ ...account, development: "/nowhere" }), "incompatible"],
    ["that is withdrawn", { isStopped: () => true }, (account) => account, "disconnected"],
  ];
  test.each(cases)("%s starts no process", async (_, options, change, state) => {
    const { use, pids, healthOf } = await pooled(options, change);
    expect({ next: await failureOf(use("a", read("echo"))), pids: pids(), health: await healthOf("a") }).toEqual({ next: "SessionUnavailable", pids: [], health: { state, isDue: false } });
  }, 30_000);

  test("from a folder runs with the switch", async () => {
    const folder = scratch("folder-bridge");
    writeFileSync(path.join(folder, "bridge.ts"), `import { probeBridge } from ${JSON.stringify(path.join(import.meta.dir, "../../test/bridge/probe-bridge.ts"))};\nexport default probeBridge("");\n`);
    const { use } = await pooled({ isDevelopment: true }, (account) => ({ ...account, development: folder }));
    expect(await Effect.runPromise(use("a", read("echo", 7)))).toBe(7);
  }, 30_000);
});

describe("the end of the worker of an account", () => {
  test("by a renewal lets the running call answer, saves until the end, and the next call starts anew", async () => {
    const { pool, use, starts, notes, sessionOf } = await pooled();
    const program = Effect.gen(function* () {
      const flooding = yield* Effect.forkChild(use("a", ({ operations }) => {
        const own = operations?.["flood"];
        return own?.effect === "read" ? own.run({ events: 1, bytes: 1 }) : Effect.die(new Error("no flood"));
      }));
      yield* Effect.promise(() => settled(() => starts("a") === 1));
      yield* Effect.sleep(Duration.millis(200));
      yield* pool.renew(["a"]);
      return yield* Fiber.join(flooding);
    });
    const answer = await Effect.runPromise(program);
    const ended = notes().filter((note) => note.startsWith("end"));
    expect({ answer, ended, kept: [...sessionOf("a").keys()], next: await Effect.runPromise(use("a", read("echo", 1))), starts: starts("a") }).toEqual({ answer: 1, ended: ["end Success"], kept: ["end"], next: 1, starts: 2 });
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

  test("by a disconnect saves nothing more", async () => {
    const { pool, use, notes, sessionOf, pids, healthOf } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    await Effect.runPromise(pool.retire("a"));
    expect({ ended: notes().filter((note) => note.startsWith("end")), kept: sessionOf("a").size, alive: pids().filter(isAlive), health: await healthOf("a") }).toEqual({ ended: ["end Failure"], kept: 0, alive: [], health: { state: "disconnected", isDue: false } });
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

  test("ends a new start that is due", async () => {
    const { pool, use, plant, starts, healthOf, directoryOf } = await pooled({ restartMillis: 400 });
    plant("a", "crash");
    await failureOf(use("a", read("echo")));
    await Effect.runPromise(pool.retire("a"));
    rmSync(path.join(directoryOf("a"), "crash"));
    await Bun.sleep(900);
    expect({ starts: starts("a"), health: await healthOf("a") }).toEqual({ starts: 1, health: { state: "disconnected", isDue: false } });
  }, 30_000);

  test("by a removal takes the private folder with it", async () => {
    const { pool, use, directoryOf, pids } = await pooled();
    await Effect.runPromise(use("a", read("echo")));
    await Effect.runPromise(pool.forget("a"));
    expect({ folder: existsSync(directoryOf("a")), alive: pids().filter(isAlive) }).toEqual({ folder: false, alive: [] });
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
