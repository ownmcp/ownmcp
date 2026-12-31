import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { actions } from "@ownmcp.dev/actions/registry";
import { Clock, Console, Duration, Effect, Exit, Fiber, Layer, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { callEngine } from "./cli.ts";
import { socketIn } from "./endpoint.ts";
import { EndpointForeign, EndpointUnavailable, type EngineError, InputEnded, PipeBusy } from "./errors.ts";
import { DesktopApp, desktopApp } from "./launch.ts";
import type { Duplex } from "./session.ts";
import { reach } from "./shim.ts";
import { Transport } from "./transport.ts";
import { inBound, windowTrace } from "../test/window.ts";

const target = socketIn("/nonexistent/ownmcp-start-test");

const duplex: Duplex = { readable: new ReadableStream(), write: async () => undefined, destroy: () => undefined };

type Answer = (now: number) => Effect.Effect<Duplex | "absent", EngineError | PipeBusy>;

const started = (answer: Answer, run: Effect.Effect<unknown, { readonly _tag: string }, Transport | DesktopApp> = Effect.scoped(reach(Effect.succeed(target)))) =>
  Effect.gen(function* () {
    const attempts: number[] = [];
    let launches = 0;
    const services = Layer.mergeAll(
      Layer.succeed(Transport)({
        attempt: () => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.andThen(Effect.sync(() => attempts.push(now)), answer(now))),
        listen: () => Effect.die(new Error("The start opens no listener.")),
      }),
      Layer.succeed(DesktopApp)({ start: () => Effect.sync(() => void (launches += 1)) }),
    );
    const fiber = yield* Effect.forkChild(
      run.pipe(
        Effect.exit,
        Effect.flatMap((exit) => Effect.map(Clock.currentTimeMillis, (at) => ({ exit, at }))),
        Effect.provide(services),
      ),
    );
    for (let step = 0; step < 4_000 && fiber.pollUnsafe() === undefined; step += 1) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 millis");
    }
    const { exit, at } = yield* Fiber.join(fiber);
    const outcome = Exit.isSuccess(exit) ? "connected" : Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail" ? exit.cause.reasons[0].error._tag : "other";
    return { outcome, at, attempts, launches };
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

const gaps = (times: readonly number[]) => [...new Set(times.slice(1).map((time, index) => time - (times[index] ?? 0)))];

describe("the start of the stdio shim", () => {
  test.skipIf(process.platform === "win32")("starts the desktop app beside the engine with --background and --by-assistant, outside the folder of its caller, when no endpoint answers", async () => {
    const spawned: { readonly command: string; readonly args: readonly unknown[]; readonly cwd: string | undefined }[] = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.andThen(
        Effect.sync(() => {
          if (ChildProcess.isStandardCommand(command)) spawned.push({ command: command.command, args: command.args, cwd: command.options.cwd });
        }),
        Effect.die(new Error("The test starts no process.")),
      ),
    );
    const services = Layer.mergeAll(
      Layer.succeed(Transport)({ attempt: () => Effect.succeed("absent"), listen: () => Effect.die(new Error("The start opens no listener.")) }),
      DesktopApp.layer.pipe(Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(spawner))),
    );
    await Effect.runPromise(Effect.exit(Effect.scoped(reach(Effect.succeed(target)))).pipe(Effect.provide(services)));
    expect(spawned).toEqual([{ command: desktopApp(process.execPath), args: ["--background", "--by-assistant"], cwd: homedir() }]);
  });

  test("connects to an endpoint that appears 24.9 s after its start, trying every 100 ms after it started the desktop app", async () => {
    const seen = await started((now) => Effect.succeed(now >= 24_900 ? duplex : "absent"));
    expect({ outcome: seen.outcome, at: seen.at, launches: seen.launches, gaps: gaps(seen.attempts.slice(1)) }).toEqual({ outcome: "connected", at: 24_900, launches: 1, gaps: [100] });
  });

  test("starts its 25 s after a discovery of 5 s and returns DesktopAppNotRunning at 30 s while no endpoint appears", async () => {
    const seen = await started(() => Effect.succeed("absent"), Effect.scoped(reach(Effect.delay(Effect.succeed(target), "5 seconds"))));
    expect({ outcome: seen.outcome, at: seen.at, first: seen.attempts[0], last: seen.attempts.at(-1), launches: seen.launches }).toEqual({
      outcome: "DesktopAppNotRunning",
      at: 30_000,
      first: 5_000,
      last: 29_900,
      launches: 1,
    });
  });

  test("ends with the failure of the discovery before any attempt and starts no desktop app", async () => {
    const seen = await started(() => Effect.succeed("absent"), Effect.scoped(reach(Effect.fail(new EndpointUnavailable({ endpoint: "the runtime directory of user 1000", reason: "the system bus is unavailable" })))));
    expect(seen).toEqual({ outcome: "EndpointUnavailable", at: 0, attempts: [], launches: 0 });
  });

  test("returns DesktopAppNotRunning at 25 s while no endpoint appears", async () => {
    const seen = await started(() => Effect.succeed("absent"));
    expect({ outcome: seen.outcome, at: seen.at, launches: seen.launches, last: seen.attempts.at(-1) }).toEqual({ outcome: "DesktopAppNotRunning", at: 25_000, launches: 1, last: 24_900 });
  });

  test("gives up before the 30 s after which Claude Code and Codex end a server that has not answered", async () => {
    expect((await started(() => Effect.succeed("absent"))).at).toBeLessThan(30_000);
  });

  const leftAfter = (duration: Duration.Input) => Effect.scoped(Effect.acquireRelease(reach(Effect.succeed(target), undefined, Effect.andThen(Effect.sleep(duration), Effect.fail(new InputEnded()))), () => Effect.void));

  test("ends its wait at 3 s when its caller leaves at 3 s", async () => {
    const seen = await started(() => Effect.succeed("absent"), leftAfter("3 seconds"));
    expect({ outcome: seen.outcome, at: seen.at, launches: seen.launches }).toEqual({ outcome: "InputEnded", at: 3_000, launches: 1 });
  });

  test("starts the desktop app also when its caller has already left", async () => {
    const seen = await started(() => Effect.succeed("absent"), leftAfter(0));
    expect({ outcome: seen.outcome, launches: seen.launches }).toEqual({ outcome: "InputEnded", launches: 1 });
  });

  test("ends at the first attempt with EndpointForeign on an endpoint of another user", async () => {
    const seen = await started(() => Effect.fail(new EndpointForeign({ endpoint: target.path })));
    expect(seen).toEqual({ outcome: "EndpointForeign", at: 0, attempts: [0], launches: 0 });
  });

  test("ends at the first attempt with EndpointForeign on an endpoint of another user that appears after the desktop app started", async () => {
    const seen = await started((now) => (now >= 300 ? Effect.fail(new EndpointForeign({ endpoint: target.path })) : Effect.succeed("absent")));
    expect({ outcome: seen.outcome, at: seen.at, foreign: seen.attempts.filter((time) => time >= 300) }).toEqual({ outcome: "EndpointForeign", at: 300, foreign: [300] });
  });

  test("ends the retries of a pipe that turns busy at 24.9 s with DesktopAppNotRunning at 25 s", async () => {
    const seen = await started((now) => (now >= 24_900 ? Effect.fail(new PipeBusy({ endpoint: target.path, reason: "CreateFileW failed with error 231" })) : Effect.succeed("absent")));
    const busy = seen.attempts.filter((time) => time >= 24_900);
    expect({ outcome: seen.outcome, at: seen.at, gaps: gaps(busy), first: busy[0], last: busy.at(-1) }).toEqual({ outcome: "DesktopAppNotRunning", at: 25_000, gaps: [20], first: 24_900, last: 24_980 });
  });

  test("tries a busy pipe again every 20 ms until 2 s have passed, and reports it unavailable at 2 s", async () => {
    const seen = await started(() => Effect.fail(new PipeBusy({ endpoint: target.path, reason: "CreateFileW failed with error 231" })));
    expect({ outcome: seen.outcome, at: seen.at, gaps: gaps(seen.attempts), first: seen.attempts[0], last: seen.attempts.at(-1), launches: seen.launches }).toEqual({
      outcome: "EndpointUnavailable",
      at: 2_000,
      gaps: [20],
      first: 0,
      last: 2_000,
      launches: 0,
    });
  });

  test("counts the 2 s of a busy pipe from the start of a first attempt that takes 500 ms", async () => {
    const busy = Effect.fail(new PipeBusy({ endpoint: target.path, reason: "CreateFileW failed with error 231" }));
    const seen = await started((now) => (now === 0 ? Effect.andThen(Effect.sleep("500 millis"), busy) : busy));
    expect({ outcome: seen.outcome, second: seen.attempts[1], last: seen.attempts.at(-1) }).toEqual({ outcome: "EndpointUnavailable", second: 520, last: 2_000 });
  });
});

describe("the start of the command line", () => {
  test("tries the endpoint until 29.9 s after it started the desktop app and returns DesktopAppNotRunning at 30 s", async () => {
    const seen = await started(() => Effect.succeed("absent"), callEngine(actions)("status show", {}));
    expect({ outcome: seen.outcome, at: seen.at, launches: seen.launches, last: seen.attempts.at(-1) }).toEqual({ outcome: "DesktopAppNotRunning", at: 30_000, launches: 1, last: 29_900 });
  });

  const saidOnError = (answersAt: number) =>
    Effect.gen(function* () {
      const said: string[] = [];
      let second = 0;
      const console: Console.Console = { ...globalThis.console, error: (line: string) => void said.push(`${second} s: ${line}`) };
      const services = Layer.mergeAll(
        Layer.succeed(Transport)({
          attempt: () => Effect.map(Clock.currentTimeMillis, (now) => (now >= answersAt ? duplex : "absent")),
          listen: () => Effect.die(new Error("The start opens no listener.")),
        }),
        Layer.succeed(DesktopApp)({ start: () => Console.error("Starting OwnMCP.") }),
        Layer.succeed(Console.Console)(console),
      );
      const fiber = yield* Effect.forkChild(callEngine(actions)("status show", {}).pipe(Effect.exit, Effect.provide(services)));
      yield* TestClock.adjust("1 millis");
      for (second = 1; second <= 30; second += 1) {
        for (let step = 0; step < 10; step += 1) {
          yield* TestClock.adjust("100 millis");
          yield* Effect.yieldNow;
        }
      }
      yield* Fiber.interrupt(fiber);
      return said;
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  test("says once, 10 s after its start, that it still waits for OwnMCP while no endpoint appears", async () => {
    expect(await saidOnError(Number.POSITIVE_INFINITY)).toEqual(["0 s: Starting OwnMCP.", "10 s: Still waiting for OwnMCP."]);
  });

  test("says nothing more once the engine has answered, also when the call takes longer than 10 s", async () => {
    expect(await saidOnError(5_000)).toEqual(["0 s: Starting OwnMCP."]);
  });
});

const liveServices = (first: () => Duplex | "absent", seen: { attempts: number; launches: number }) =>
  Layer.mergeAll(
    Layer.succeed(Transport)({
      attempt: () => Effect.sync(() => (seen.attempts++ === 0 ? first() : "absent")),
      listen: () => Effect.die(new Error("The start opens no listener.")),
    }),
    Layer.succeed(DesktopApp)({ start: () => Effect.sync(() => void (seen.launches += 1)) }),
  );

const bound = Duration.millis(600);

const trace = windowTrace(bound);

const timed = async (run: Effect.Effect<unknown, { readonly _tag: string }, Transport | DesktopApp | Scope.Scope>, first: () => Duplex | "absent" = () => "absent") => {
  const seen = { attempts: 0, launches: 0 };
  const exit = await Effect.runPromiseExit(trace.run(Effect.scoped(run).pipe(Effect.provide(liveServices(first, seen)))));
  return { failed: Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail" ? exit.cause.reasons[0].error._tag : "other", order: trace.order(), ...seen };
};

describe("the start window on the live clock", () => {
  test("starts no desktop app after a first attempt that outlasts it", async () => {
    const outlasting = () => {
      trace.hold(700);
      return "absent" as const;
    };
    const seen = await timed(reach(Effect.succeed(target), bound), outlasting);
    expect({ failed: seen.failed, attempts: seen.attempts, launches: seen.launches }).toEqual({ failed: "DesktopAppNotRunning", attempts: 1, launches: 0 });
  });

  test("ends at its bound when the first attempt holds the thread for a third of it", async () => {
    const held = () => {
      trace.hold(200);
      return "absent" as const;
    };
    const seen = await timed(reach(Effect.succeed(target), bound), held);
    expect({ failed: seen.failed, order: seen.order, launches: seen.launches }).toEqual({ failed: "DesktopAppNotRunning", order: inBound, launches: 1 });
  });
});
