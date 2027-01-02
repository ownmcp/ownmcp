import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duration, Effect, Exit, Option, PubSub, Result, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { catalogErrorOf, SetupFailed } from "./errors.ts";
import { processTable } from "./processes.ts";
import { type Layout, writeRecord } from "./profile.ts";
import type { Launched } from "./launch.ts";
import type { SignInPage } from "./paused.ts";
import { generation, type Generation, type Stopped, stopBrowser } from "./supervisor.ts";
import { alive, hangingListing, holders, longRunning, run, standInExecutable, withData, withEnvironment } from "./test/support.ts";

const stopsOf = (executable: string, layout: Layout) =>
  run(
    Effect.gen(function* () {
      const started = yield* Effect.scoped(Effect.map(generation({ executable, layout, admission: Effect.void }), (opened) => opened));
      return yield* started.stopped;
    }),
  );

const posixOnly = test.skipIf(process.platform === "win32");

const held = (directory: string) => {
  writeFileSync(path.join(directory, "held"), "");
  if (process.platform !== "win32") {
    chmodSync(directory, 0o500);
    return async () => {
      if (existsSync(directory)) chmodSync(directory, 0o700);
    };
  }
  const holder = Bun.spawn([process.execPath, path.join(import.meta.dir, "test/idle.ts")], { cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  return async () => {
    holder.kill();
    await holder.exited;
  };
};

const shape = (stopped: Stopped) => ({ step: stopped.step, helpersKilled: stopped.helpersKilled, zero: stopped.zeroMs !== undefined });

const scripted = (alive: () => boolean, members: () => number): Launched => ({
  pid: 0,
  send: () => Effect.void,
  incoming: Stream.empty,
  broken: Effect.never,
  closePipes: Effect.void,
  alive: Effect.sync(alive),
  members: Effect.sync(members),
  kill: Effect.void,
  lastWords: Effect.succeed(""),
});

const shortSteps = { close: Duration.millis(500), terminate: Duration.millis(500), settle: Duration.millis(2000) };

describe("the stop of a browser", () => {
  test("a zero that the check observes after the first deadline counts as late, and the stop kills the helpers", async () => {
    let checks = 0;
    const released = Effect.suspend(() => (checks++ === 0 ? Effect.as(Effect.sleep(Duration.millis(800)), true) : Effect.succeed(true)));
    const stopped = await Effect.runPromise(stopBrowser(scripted(() => false, () => 0), released, shortSteps));
    expect({ step: stopped.step, helpersKilled: stopped.helpersKilled, observedAfterCheck: (stopped.zeroMs ?? 0) >= 800, resolved: stopped.resolved }).toEqual({
      step: 1,
      helpersKilled: true,
      observedAfterCheck: true,
      resolved: true,
    });
  });

  test("a leader that outlives the forced kill ends the stop unresolved without a further wait for helpers", async () => {
    let counted = 0;
    const stopped = await Effect.runPromise(
      stopBrowser(
        scripted(
          () => true,
          () => {
            counted++;
            return 0;
          },
        ),
        Effect.succeed(true),
        shortSteps,
      ),
    );
    expect({ ...stopped, counted }).toEqual({ step: 3, leaderMs: undefined, zeroMs: undefined, helpersKilled: false, resolved: false, counted: 0 });
  });
});

describe.skipIf(process.platform !== "darwin")("a process listing that never ends", () => {
  test("fails the start of a browser after 5 s, leaves no process, and the next start succeeds", async () => {
    await withData(async (data, layout) => {
      const executable = standInExecutable(data, "obedient");
      const start = () => run(Effect.scoped(Effect.match(generation({ executable, layout, admission: Effect.void }), { onFailure: (failure) => failure, onSuccess: () => "started" })));
      const { first, left, second } = await withEnvironment(hangingListing(data, 2), async () => ({ first: await start(), left: await holders(layout), second: await start() }));
      expect({ first, left, second }).toEqual({ first: new SetupFailed({ setup: "the process table", detail: "no listing within 5 s" }), left: [], second: "started" });
    });
  }, 30_000);

  test("delays the stop of a browser by 5 s and the stop resolves with the next listing", async () => {
    await withData(async (data, layout) => {
      const executable = standInExecutable(data, "obedient");
      const scope = Scope.makeUnsafe();
      const started = await run(Scope.provide(generation({ executable, layout, admission: Effect.void }), scope));
      const stopped = await withEnvironment(hangingListing(data, 1), () => run(Effect.andThen(Scope.close(scope, Exit.void), started.stopped)));
      expect({ step: stopped.step, resolved: stopped.resolved, delayed: (stopped.zeroMs ?? 0) >= 5_000, record: existsSync(layout.record) }).toEqual({ step: 1, resolved: true, delayed: true, record: false });
    });
  }, 30_000);
});

describe("ChromeSupervisor with a stand-in browser", () => {
  posixOnly("a browser that answers Browser.close ends at step 1 with no process of the profile left", async () => {
    await withData(async (data, layout) => {
      const stopped = await stopsOf(standInExecutable(data, "obedient"), layout);
      expect({ ...shape(stopped), within: (stopped.leaderMs ?? Infinity) < 5000, left: await holders(layout) }).toEqual({ step: 1, helpersKilled: false, zero: true, within: true, left: [] });
    });
  }, 40_000);

  test("a browser that ignores Browser.close and the closed pipe gets no signal before step 3 ends it after 10 s together with its helper", async () => {
    await withData(async (data, layout) => {
      const stopped = await stopsOf(standInExecutable(data, "ignores-close"), layout);
      expect({ ...shape(stopped), afterBothWaits: (stopped.leaderMs ?? 0) >= 10_000, left: await holders(layout) }).toEqual({ step: 3, helpersKilled: false, zero: true, afterBothWaits: true, left: [] });
    });
  }, 60_000);

  posixOnly("a browser that exits inside the first 5 s without a reply gets no step 2, and its helper is ended", async () => {
    await withData(async (data, layout) => {
      const stopped = await stopsOf(standInExecutable(data, "exits-without-reply"), layout);
      expect({ ...shape(stopped), within: (stopped.leaderMs ?? Infinity) < 5000, left: await holders(layout) }).toEqual({ step: 1, helpersKilled: true, zero: true, within: true, left: [] });
    });
  }, 40_000);

  posixOnly("a helper outside the process group that holds the profile for 2 s after the browser exits keeps the stop open until it is gone", async () => {
    await withData(async (data, layout) => {
      const stopped = await stopsOf(standInExecutable(data, "lingering"), layout);
      expect({ step: stopped.step, zero: stopped.zeroMs !== undefined, left: await holders(layout) }).toEqual({ step: 1, zero: true, left: [] });
    });
  }, 40_000);

  posixOnly("the stop ends when only a zombie is left in the process group and a helper outside it holds the profile for 15 s after the browser exits", async () => {
    await withData(async (data, layout) => {
      const stopped = await stopsOf(standInExecutable(data, "leaves-zombie"), layout);
      expect({ helpersKilled: stopped.helpersKilled, resolved: stopped.resolved, left: await holders(layout) }).toEqual({ helpersKilled: true, resolved: true, left: [] });
    });
  }, 60_000);

  posixOnly("a frame over the budget with an unknown beginning fails the generation before it ends, and no process of the profile remains", async () => {
    await withData(async (data, layout) => {
      const exit = await run(Effect.exit(Effect.scoped(generation({ executable: standInExecutable(data, "oversized"), layout, admission: Effect.void, budget: 1024 * 1024 }))));
      expect({ failure: Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "none", left: await holders(layout) }).toEqual({ failure: expect.stringContaining("FrameTooLarge"), left: [] });
    });
  }, 40_000);

  const mebibyte = 1024 * 1024;

  const session = "0123456789ABCDEF".repeat(2);

  const posing = `$filler","sessionId":"${"A".repeat(32)}"}`;

  const speaking = <A, E>(data: string, layout: Layout, use: (opened: Generation, says: (frames: ReadonlyArray<object>) => ReturnType<Generation["call"]>) => Effect.Effect<A, E, Scope.Scope>, signIn?: SignInPage) =>
    run(
      Effect.scoped(
        Effect.flatMap(generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.void, budget: mebibyte, ...(signIn === undefined ? {} : { signIn }) }), (opened) =>
          use(opened, (frames) => opened.call("Stand.says", { frames: frames.map((frame) => JSON.stringify(frame)), filler: 2 * mebibyte }, undefined, Duration.seconds(10))),
        ),
      ),
    );

  test("an answer over the budget fails its own call as one that was sent, and an open call and a later one get their answers", async () => {
    await withData(async (data, layout) => {
      const observed = await speaking(data, layout, (opened, says) =>
        Effect.gen(function* () {
          const [first, second] = yield* Effect.all([Effect.result(says([])), Effect.result(says([{ id: 3, result: { value: posing }, sessionId: session }, { id: 2, result: "the first" }]))], { concurrency: 2 });
          const after = yield* Effect.result(opened.call("Browser.getVersion"));
          const told = (result: typeof after, answered: unknown) => (Result.isSuccess(result) ? answered : result.failure._tag);
          return { first: told(first, first), second: told(second, "answered"), after: told(after, "answered") };
        }),
      );
      expect(observed).toEqual({ first: Result.succeed("the first"), second: "AnswerTooLarge", after: "answered" });
    });
  }, 40_000);

  test.each(["Network.requestWillBeSent", "Page.frameNavigated"])("a %s over the budget reaches its listeners as a mark with its method and session, in front of the event behind it", async (method) => {
    await withData(async (data, layout) => {
      const [answered, seen] = await speaking(data, layout, (opened, says) =>
        Effect.gen(function* () {
          const events = yield* opened.events;
          const said = yield* says([{ method, params: { value: posing }, sessionId: session }, { method: "Network.loadingFinished", params: { requestId: "r" }, sessionId: session }, { id: 2, result: "said" }]);
          return [said, yield* PubSub.takeUpTo(events, 10)] as const;
        }),
      );
      expect([answered, seen]).toEqual(["said", [{ method, sessionId: session, skipped: true }, { method: "Network.loadingFinished", params: { requestId: "r" }, sessionId: session }]]);
    });
  }, 40_000);

  test("a held request reaches its listeners whole, and without its address while a person signs in", async () => {
    await withData(async (data, layout) => {
      const held = { method: "Fetch.requestPaused", params: { requestId: "held", frameId: "frame", request: { url: "https://school.example/login?code=invented", method: "GET", headers: {} }, resourceType: "Document" } };
      const heard = (signIn?: SignInPage) =>
        speaking(
          data,
          layout,
          (opened, says) =>
            Effect.gen(function* () {
              const events = yield* opened.events;
              yield* says([held, { id: 2, result: "said" }]);
              return yield* PubSub.takeUpTo(events, 10);
            }),
          signIn,
        );
      const [whole, signingIn] = [await heard(), await heard({ site: "https://school.example", address: "https://school.example/launch", scheme: "site" })];
      expect(whole).toEqual([held]);
      expect([signingIn.length, JSON.stringify(signingIn).includes("invented")]).toEqual([1, false]);
    });
  }, 40_000);

  test.each(["Target.targetDestroyed", "Inspector.targetCrashed"])("a %s over the budget fails the generation and its open calls", async (method) => {
    await withData(async (data, layout) => {
      const observed = await speaking(data, layout, (opened, says) =>
        Effect.gen(function* () {
          const call = yield* Effect.flip(says([{ method, params: { value: posing }, sessionId: session }]));
          return [call._tag, (yield* opened.ended)._tag];
        }),
      );
      expect([observed, await holders(layout)]).toEqual([["FrameTooLarge", "FrameTooLarge"], []]);
    });
  }, 40_000);

  posixOnly("a browser that closes its request pipe and keeps its reply pipe open fails the pending call with PipeEnded", async () => {
    await withData(async (data, layout) => {
      const failure = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* generation({ executable: standInExecutable(data, "closes-requests"), layout, admission: Effect.void });
            yield* Effect.sleep(Duration.millis(500));
            return yield* Effect.flip(opened.call("Target.getTargets", undefined, undefined, Duration.seconds(5)));
          }),
        ),
      );
      expect(failure._tag).toBe("PipeEnded");
    });
  }, 40_000);

  test("an unanswered call stays pending for 14999 ms and fails with NoAnswer at 15000 ms by default", async () => {
    await withData(async (data, layout) => {
      const observed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* generation({ executable: standInExecutable(data, "holds-requests"), layout, admission: Effect.void });
            return yield* Effect.gen(function* () {
              yield* TestClock.setTime(0);
              const call = yield* Effect.forkChild(Effect.result(opened.call("Target.createTarget", { url: "about:blank", background: true })));
              const outcome = () => {
                const exit = call.pollUnsafe();
                if (!exit) return "pending";
                if (Exit.isFailure(exit)) return "fiber failed";
                if (Result.isSuccess(exit.value)) return "answered";
                const failure = exit.value.failure;
                return failure._tag === "NoAnswer" ? { _tag: failure._tag, method: failure.method } : failure._tag;
              };
              yield* TestClock.adjust(14_999);
              const at14999 = outcome();
              yield* TestClock.adjust(1);
              return { at14999, at15000: outcome() };
            }).pipe(Effect.provide(TestClock.layer()));
          }),
        ),
      );
      expect(observed).toEqual({ at14999: "pending", at15000: { _tag: "NoAnswer", method: "Target.createTarget" } });
    });
  }, 40_000);

  test("a browser that stops reading its requests fails a call over the pipe buffer within the call deadline, and the stop ends the browser on time", async () => {
    await withData(async (data, layout) => {
      const observed = await run(
        Effect.gen(function* () {
          const held = yield* Effect.scoped(
            Effect.gen(function* () {
              const opened = yield* generation({ executable: standInExecutable(data, "holds-requests"), layout, admission: Effect.void });
              yield* Effect.sleep(Duration.millis(500));
              const started = Date.now();
              const failure = yield* Effect.flip(opened.call("Runtime.evaluate", { expression: "x".repeat(512 * 1024) }, undefined, Duration.seconds(3)));
              return { opened, failure: failure._tag, callMs: Date.now() - started };
            }),
          );
          const stopped = yield* held.opened.stopped;
          return { failure: held.failure, withinCall: held.callMs < 4000, step: stopped.step, leaderOnTime: (stopped.leaderMs ?? Infinity) < 15_000, resolved: stopped.resolved };
        }),
      );
      expect(observed).toEqual({ failure: "NoAnswer", withinCall: true, step: 3, leaderOnTime: true, resolved: true });
    });
  }, 60_000);

  test("a request over the frame budget fails with FrameTooLarge before it is sent, and the generation keeps answering", async () => {
    await withData(async (data, layout) => {
      const observed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.void, budget: 1024 * 1024 });
            const failure = yield* Effect.flip(opened.call("Runtime.evaluate", { expression: "x".repeat(2 * 1024 * 1024) }));
            const after = (yield* opened.call("Browser.getVersion")) as { readonly product: string };
            return { failure: failure._tag, after: after.product };
          }),
        ),
      );
      expect(observed).toEqual({ failure: "FrameTooLarge", after: "Chrome/158.0.0.0" });
    });
  }, 40_000);

  test("a generation left by an earlier start is removed before the browser starts", async () => {
    await withData(async (data, layout) => {
      const leftover = path.join(layout.generations, "earlier", "crash-dumps");
      mkdirSync(leftover, { recursive: true });
      writeFileSync(path.join(leftover, "earlier.dmp"), "earlier");
      const observed = await run(
        Effect.scoped(
          Effect.map(generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.void }), (opened) => ({
            leftover: existsSync(path.join(layout.generations, "earlier")),
            current: existsSync(opened.crashDumps),
          })),
        ),
      );
      expect(observed).toEqual({ leftover: false, current: true });
    });
  }, 40_000);

  test("a generation directory that cannot be removed fails neither the stop nor the next start, and a start after its release removes it", async () => {
    await withData(async (data, layout) => {
      const executable = standInExecutable(data, "obedient");
      const start = <A>(use: (crashDumps: string) => A) => run(Effect.scoped(Effect.map(generation({ executable, layout, admission: Effect.void }), (opened) => use(opened.crashDumps))));
      const names = () => readdirSync(layout.generations);
      let release = async () => {};
      try {
        const directory = await start((crashDumps) => {
          release = held(path.dirname(crashDumps));
          return path.dirname(crashDumps);
        });
        const keptAfterStop = existsSync(directory);
        const startedBesideIt = await start((crashDumps) => existsSync(crashDumps) && existsSync(directory));
        await release();
        const afterRelease = await start(() => names().length);
        expect({ keptAfterStop, startedBesideIt, afterRelease, left: names() }).toEqual({ keptAfterStop: true, startedBesideIt: true, afterRelease: 1, left: [] });
      } finally {
        await release();
      }
    });
  }, 60_000);

  test("a process record that cannot be removed does not fail the stop, and a start after its release records the new browser", async () => {
    await withData(async (data, layout) => {
      const executable = standInExecutable(data, "obedient");
      const start = <A>(use: (pid: number) => A) => run(Effect.scoped(Effect.map(generation({ executable, layout, admission: Effect.void }), (opened) => use(opened.pid))));
      await start(() => {
        rmSync(layout.record);
        mkdirSync(layout.record);
      });
      const keptAfterStop = existsSync(layout.record);
      rmdirSync(layout.record);
      const recorded = await start((pid) => JSON.parse(readFileSync(layout.record, "utf8")).pid === pid);
      expect({ keptAfterStop, recorded, left: existsSync(layout.record) }).toEqual({ keptAfterStop: true, recorded: true, left: false });
    });
  }, 60_000);

  test.skipIf(process.platform !== "win32")("a dump written into the generation's crash directory is removed while the generation runs, and the crash settings stay", async () => {
    await withData(async (data, layout) => {
      const observed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.void });
            const reports = path.join(opened.crashDumps, "reports");
            mkdirSync(reports, { recursive: true });
            writeFileSync(path.join(reports, "written.dmp"), "payload");
            writeFileSync(path.join(opened.crashDumps, "settings.dat"), "settings");
            yield* Effect.sleep(Duration.seconds(2));
            return { dump: existsSync(path.join(reports, "written.dmp")), settings: existsSync(path.join(opened.crashDumps, "settings.dat")) };
          }),
        ),
      );
      expect(observed).toEqual({ dump: false, settings: true });
    });
  }, 40_000);

  posixOnly("a request on a closed pipe fails with a catalog error, and the engine keeps its process id", async () => {
    await withData(async (data, layout) => {
      const engine = process.pid;
      const failure = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.void });
            yield* Effect.ignore(opened.call("Browser.close"));
            yield* opened.ended;
            return yield* Effect.flip(opened.call("Browser.getVersion"));
          }),
        ),
      );
      expect({ failure: failure._tag, catalog: catalogErrorOf(failure), engine: process.pid }).toEqual({ failure: "PipeEnded", catalog: { _tag: "SessionUnavailable" }, engine });
    });
  }, 40_000);
});

describe.skipIf(process.platform === "win32")("leftovers of a killed engine", () => {
  test("the browser of a killed engine is ended before the next start, which starts exactly one browser", async () => {
    await withData(async (data, layout) => {
      const executable = standInExecutable(data, "ignores-close");
      const engine = Bun.spawn([process.execPath, path.join(import.meta.dir, "test", "engine-child.ts"), executable, data], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
      const reader = engine.stdout.getReader();
      const first = JSON.parse(new TextDecoder().decode((await reader.read()).value)) as { readonly pid: number };
      engine.kill("SIGKILL");
      await engine.exited;
      const leftBehind = { alive: alive(first.pid), holders: (await holders(layout)).length };
      const next = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.void });
            const current = yield* Effect.promise(() => holders(layout));
            return { pid: opened.pid, oldAlive: alive(first.pid), current: current.length, includesNew: current.includes(opened.pid) };
          }),
        ),
      );
      expect({ leftBehind, next: { oldAlive: next.oldAlive, current: next.current, includesNew: next.includesNew }, left: await holders(layout) }).toEqual({
        leftBehind: { alive: true, holders: 2 },
        next: { oldAlive: false, current: 2, includesNew: true },
        left: [],
      });
    });
  }, 60_000);

  test("the browser of an engine killed before it recorded the creation time is ended before the next start, which starts a browser that holds the profile", async () => {
    await withData(async (data, layout) => {
      const engine = Bun.spawn([process.execPath, path.join(import.meta.dir, "test", "engine-child.ts"), standInExecutable(data, "ignores-close"), data, "hold-once-recorded"], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
      let left: ReadonlyArray<number> = [];
      try {
        await engine.stdout.getReader().read();
        while ((left = await holders(layout)).length < 2 && engine.exitCode === null) await Bun.sleep(100);
        engine.kill("SIGKILL");
        await engine.exited;
        left = await holders(layout);
        const recorded = existsSync(layout.record) ? (JSON.parse(readFileSync(layout.record, "utf8")) as { readonly pid: number }) : undefined;
        const leftBehind = { fields: Object.keys(recorded ?? {}).toSorted(), recordsLeader: recorded !== undefined && left.includes(recorded.pid) };
        const next = await run(
          Effect.exit(
            Effect.scoped(
              Effect.gen(function* () {
                const opened = yield* generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.void });
                const current = yield* Effect.promise(() => holders(layout));
                return { oldAlive: left.some(alive), includesNew: current.includes(opened.pid) };
              }),
            ),
          ),
        );
        expect({ leftBehind, next: Exit.isSuccess(next) ? next.value : Exit.findErrorOption(next).pipe(Option.map((error) => error._tag), Option.getOrUndefined), left: await holders(layout) }).toEqual({
          leftBehind: { fields: ["pid", "profile"], recordsLeader: true },
          next: { oldAlive: false, includesNew: true },
          left: [],
        });
      } finally {
        engine.kill("SIGKILL");
        for (const pid of left) if (alive(pid)) process.kill(pid, "SIGKILL");
      }
    });
  }, 60_000);

  test("a recorded id that now names another process and a browser on another profile that names this profile in another argument keep running", async () => {
    await withData(async (data, layout) => {
      const reused = longRunning([]);
      const other = longRunning([`--user-data-dir=${path.join(data, "other")}`, `--load-extension=${layout.profile}`]);
      try {
        await Effect.runPromise(writeRecord(layout, { pid: reused.pid, created: "0", profile: layout.profile }));
        const stopped = await stopsOf(standInExecutable(data, "obedient"), layout);
        expect({ step: stopped.step, reused: alive(reused.pid), other: alive(other.pid) }).toEqual({ step: 1, reused: true, other: true });
      } finally {
        reused.kill("SIGKILL");
        other.kill("SIGKILL");
      }
    });
  }, 40_000);

  test.skipIf(process.platform !== "linux")("a record with the start ticks of a running holder but another boot id authorizes no kill", async () => {
    await withData(async (data, layout) => {
      const holder = longRunning([`--user-data-dir=${layout.profile}`]);
      try {
        await Bun.sleep(300);
        const identity = (await Effect.runPromise(processTable())).find((row) => row.pid === holder.pid)?.created ?? "";
        await Effect.runPromise(writeRecord(layout, { pid: holder.pid, created: identity.replace(/^[^:]*:/, "00000000-0000-0000-0000-000000000000:"), profile: layout.profile }));
        const failure = await run(Effect.flip(Effect.scoped(generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.void }))));
        expect({ failure, alive: alive(holder.pid) }).toEqual({ failure: expect.objectContaining({ _tag: "ProfileHeld", reason: "foreign" }), alive: true });
      } finally {
        holder.kill("SIGKILL");
      }
    });
  }, 40_000);

  test("a refused admission fails the generation with its error and starts no process on the profile", async () => {
    await withData(async (data, layout) => {
      const refusal = { _tag: "KeyringLocked" } as const;
      const failure = await run(Effect.flip(Effect.scoped(generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.fail(refusal) }))));
      expect({ failure, started: await holders(layout), recorded: existsSync(layout.record) }).toEqual({ failure: refusal, started: [], recorded: false });
    });
  }, 40_000);

  test("a process on the profile that the record does not name stops the start, ends nothing, and the error names the profile", async () => {
    await withData(async (data, layout) => {
      const foreign = longRunning([`--user-data-dir=${layout.profile}`]);
      try {
        await Bun.sleep(300);
        const failure = await run(Effect.flip(Effect.scoped(generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.void }))));
        expect({ failure, foreign: alive(foreign.pid), started: (await holders(layout)).filter((pid) => pid !== foreign.pid) }).toEqual({
          failure: expect.objectContaining({ _tag: "ProfileHeld", profile: layout.profile, reason: "foreign" }),
          foreign: true,
          started: [],
        });
      } finally {
        foreign.kill("SIGKILL");
      }
    });
  }, 40_000);
});

describe.skipIf(process.platform === "win32")("a browser that ends before its first answer", () => {
  const saying = (data: string, ...lines: ReadonlyArray<string>) => {
    const executable = path.join(data, "chrome-that-ends");
    writeFileSync(executable, `#!/bin/sh\nexec 3<&- 4>&-\nsleep 0.2\ncat >&2 <<'LINES'\n${lines.join("\n")}\nLINES\nexit 1\n`);
    chmodSync(executable, 0o755);
    return executable;
  };
  const failureOf = (...lines: ReadonlyArray<string>) => withData((data, layout) => run(Effect.flip(Effect.scoped(generation({ executable: saying(data, ...lines), layout, admission: Effect.void })))));
  const answerless = (detail: string) => new SetupFailed({ setup: "the first answer of Chrome", detail });
  const noDisplay = "[7:7:0102/030405.060708:ERROR:ui/ozone/platform/x11/ozone_platform_x11.cc:259] Missing X server or $DISPLAY";

  test("fails with its last three lines, without the place in the source of Chrome", async () => {
    expect(await failureOf("one", "two", "[7:7:0102/030405.060708:ERROR:content/a.cc:1] three", "", "four")).toEqual(answerless("PipeEnded: two, three, four"));
  });

  test("fails without words if it says nothing", async () => {
    expect(await failureOf()).toEqual(answerless("PipeEnded"));
  });

  test.each([
    ["", "no display, DISPLAY is not set"],
    [":77", "no display at :77, which DISPLAY names"],
  ])("names the missing display if DISPLAY is %p", async (display, words) => {
    expect(await withEnvironment({ DISPLAY: display }, () => failureOf(noDisplay))).toEqual(answerless(`PipeEnded: ${words}`));
  });
});

describe("the start of a browser that keeps a sign-in", () => {
  const tabsIn = (folder: string) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "Tabs_1"), "old tabs");
    return folder;
  };

  const namesIn = (folder: string) => (existsSync(folder) ? readdirSync(folder) : "gone");

  const linked = (target: string, link: string) => symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

  const startOn = (data: string, layout: Layout, whileItRuns: () => object = () => ({}), keepsSignIn = true) =>
    run(Effect.scoped(Effect.map(generation({ executable: standInExecutable(data, "obedient"), layout, admission: Effect.void, keepsSignIn }), (): object => ({ outcome: "started", ...whileItRuns() }))).pipe(Effect.catch((failure) => Effect.succeed({ outcome: failure._tag }))));

  test("the old tabs of every profile folder are gone, and the other files of the profiles stay", async () => {
    await withData(async (data, layout) => {
      for (const profile of ["Default", "Profile 1"]) for (const folder of ["Sessions", "Sessions_Encrypted", "Network"]) tabsIn(path.join(layout.profile, profile, folder));
      expect(await startOn(data, layout, () => ({ first: readdirSync(path.join(layout.profile, "Default")).toSorted(), second: readdirSync(path.join(layout.profile, "Profile 1")) }))).toEqual({ outcome: "started", first: ["Network", "Preferences"], second: ["Network"] });
    });
  }, 40_000);

  test("a folder outside that a link beside the profile folders names keeps its content", async () => {
    await withData(async (data, layout) => {
      const outside = path.join(data, "outside");
      const kept = tabsIn(path.join(outside, "Sessions"));
      tabsIn(path.join(layout.profile, "Default", "Sessions"));
      linked(outside, path.join(layout.profile, "Profile 1"));
      expect(await startOn(data, layout, () => ({ kept: namesIn(kept), old: readdirSync(path.join(layout.profile, "Default")) }))).toEqual({ outcome: "started", kept: ["Tabs_1"], old: ["Preferences"] });
    });
  }, 40_000);

  test("a sessions folder that is a link is gone, and the folder outside keeps its content", async () => {
    await withData(async (data, layout) => {
      const outside = tabsIn(path.join(data, "outside"));
      mkdirSync(path.join(layout.profile, "Default"), { recursive: true });
      linked(outside, path.join(layout.profile, "Default", "Sessions"));
      expect(await startOn(data, layout, () => ({ kept: namesIn(outside), old: readdirSync(path.join(layout.profile, "Default")) }))).toEqual({ outcome: "started", kept: ["Tabs_1"], old: ["Preferences"] });
    });
  }, 40_000);

  test("the old tabs are gone from a user data directory that is a link", async () => {
    await withData(async (data, layout) => {
      const target = path.join(data, "elsewhere");
      tabsIn(path.join(target, "Default", "Sessions"));
      linked(target, layout.profile);
      expect(await startOn(data, layout, () => ({ old: readdirSync(path.join(target, "Default")) }))).toEqual({ outcome: "started", old: ["Preferences"] });
    });
  }, 40_000);

  test.each([["the first start", false], ["a later start", true]])("the tabs of %s, with what was typed into them, are gone once the browser has stopped", async (_, keepsSignIn) => {
    await withData(async (data, layout) => {
      const profile = path.join(layout.profile, "Default");
      const seen = await startOn(data, layout, () => ({ open: namesIn(tabsIn(path.join(profile, "Sessions"))) }), keepsSignIn);
      expect({ seen, left: readdirSync(profile) }).toEqual({ seen: { outcome: "started", open: ["Tabs_1"] }, left: ["Preferences"] });
    });
  }, 40_000);

  posixOnly("a profile folder that cannot be listed stops the start, and the next start after its release removes the old tabs", async () => {
    await withData(async (data, layout) => {
      const profile = path.join(layout.profile, "Default");
      tabsIn(path.join(profile, "Sessions"));
      chmodSync(profile, 0o300);
      const refused = await startOn(data, layout);
      const started = await holders(layout);
      chmodSync(profile, 0o700);
      expect({ refused, started, next: await startOn(data, layout, () => ({ old: readdirSync(profile) })) }).toEqual({ refused: { outcome: "SetupFailed" }, started: [], next: { outcome: "started", old: ["Preferences"] } });
    });
  }, 40_000);
});

describe("the first start of a browser", () => {
  const localStateOf = (layout: Layout) => path.join(layout.profile, "Local State");
  const beforeLaunch = (data: string, layout: Layout) => run(Effect.scoped(Effect.exit(generation({ executable: path.join(data, "no-browser"), layout, admission: Effect.void }))));

  test("only Windows gets a local state that spares the Windows account a sign-in with a blank password", async () => {
    await withData(async (data, layout) => {
      const from = Date.now();
      const exit = await beforeLaunch(data, layout);
      const saved = existsSync(localStateOf(layout)) ? JSON.parse(readFileSync(localStateOf(layout), "utf8")) : undefined;
      const checked = Number(saved?.password_manager.os_password_last_changed) / 1000 + Date.UTC(1601, 0);
      expect({ started: Exit.isSuccess(exit), saved, now: checked >= from - 1 && checked <= Date.now() + 1 }).toEqual(
        process.platform === "win32"
          ? { started: false, saved: { password_manager: { os_password_blank: false, os_password_last_changed: expect.stringMatching(/^\d{17}$/) } }, now: true }
          : { started: false, saved: undefined, now: false },
      );
    });
  });

  test.each(["Local State", "Local State0f8fad5b-d9cb-469f-a165-70867728950e.tmp"])("a profile that holds only %s keeps it as it is", async (name) => {
    await withData(async (data, layout) => {
      const own = '{ "os_crypt": { "encrypted_key": "a2V5" } }\n';
      mkdirSync(layout.profile, { recursive: true });
      writeFileSync(path.join(layout.profile, name), own);
      await beforeLaunch(data, layout);
      expect({ files: readdirSync(layout.profile).toSorted(), kept: readFileSync(path.join(layout.profile, name), "utf8") }).toEqual({ files: ["Default", name], kept: own });
    });
  });
});
