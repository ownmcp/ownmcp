import { describe, expect, test } from "bun:test";
import { Clock, Duration, Effect, Exit, Fiber, Layer, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { socketIn } from "./endpoint.ts";
import { EndpointForeign, EndpointUnavailable, type EngineError, PipeBusy } from "./errors.ts";
import { DesktopApp, desktopApp } from "./launch.ts";
import type { Duplex } from "./session.ts";
import { knownProfile, reach, start } from "./shim.ts";
import { Transport } from "./transport.ts";

const target = socketIn("/nonexistent/ownmcp-start-test");

const duplex: Duplex = { readable: new ReadableStream(), write: async () => undefined, destroy: () => undefined };

type Answer = (now: number) => Effect.Effect<Duplex | "absent", EngineError | PipeBusy>;

const started = (answer: Answer, run: Effect.Effect<unknown, EngineError, Transport | DesktopApp> = Effect.scoped(reach(Effect.succeed(target)))) =>
  Effect.gen(function* () {
    const attempts: number[] = [];
    let launches = 0;
    const services = Layer.mergeAll(
      Layer.succeed(Transport)({
        attempt: () => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.andThen(Effect.sync(() => attempts.push(now)), answer(now))),
        listen: () => Effect.die(new Error("The start opens no listener.")),
      }),
      Layer.succeed(DesktopApp)({ start: Effect.sync(() => void (launches += 1)) }),
    );
    const fiber = yield* Effect.forkChild(
      run.pipe(
        Effect.exit,
        Effect.flatMap((exit) => Effect.map(Clock.currentTimeMillis, (at) => ({ exit, at }))),
        Effect.provide(services),
      ),
    );
    for (let step = 0; step < 2_000 && fiber.pollUnsafe() === undefined; step += 1) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 millis");
    }
    const { exit, at } = yield* Fiber.join(fiber);
    const outcome = Exit.isSuccess(exit) ? "connected" : Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail" ? exit.cause.reasons[0].error._tag : "other";
    return { outcome, at, attempts, launches };
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

const gaps = (times: readonly number[]) => [...new Set(times.slice(1).map((time, index) => time - (times[index] ?? 0)))];

describe("the start of the stdio shim", () => {
  test("starts the desktop app beside the engine with --background when no endpoint answers", async () => {
    const spawned: { readonly command: string; readonly args: readonly unknown[] }[] = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.andThen(
        Effect.sync(() => {
          if (ChildProcess.isStandardCommand(command)) spawned.push({ command: command.command, args: command.args });
        }),
        Effect.die(new Error("The test starts no process.")),
      ),
    );
    const services = Layer.mergeAll(
      Layer.succeed(Transport)({ attempt: () => Effect.succeed("absent"), listen: () => Effect.die(new Error("The start opens no listener.")) }),
      DesktopApp.layer.pipe(Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(spawner))),
    );
    await Effect.runPromise(Effect.exit(Effect.scoped(reach(Effect.succeed(target)))).pipe(Effect.provide(services)));
    expect(spawned).toEqual([{ command: desktopApp(process.execPath), args: ["--background"] }]);
  });

  test("connects to an endpoint that appears 9.9 s after its start, trying every 100 ms after it started the desktop app", async () => {
    const seen = await started((now) => Effect.succeed(now >= 9_900 ? duplex : "absent"));
    expect({ outcome: seen.outcome, at: seen.at, launches: seen.launches, gaps: gaps(seen.attempts.slice(1)) }).toEqual({ outcome: "connected", at: 9_900, launches: 1, gaps: [100] });
  });

  test("counts a discovery of 3 s against its 10 s and returns DesktopAppNotRunning at 10 s while no endpoint appears", async () => {
    const seen = await started(() => Effect.succeed("absent"), Effect.scoped(reach(Effect.delay(Effect.succeed(target), "3 seconds"))));
    expect({ outcome: seen.outcome, at: seen.at, first: seen.attempts[0], last: seen.attempts.at(-1), launches: seen.launches }).toEqual({
      outcome: "DesktopAppNotRunning",
      at: 10_000,
      first: 3_000,
      last: 9_900,
      launches: 1,
    });
  });

  test("ends with the failure of the discovery before any attempt and starts no desktop app", async () => {
    const seen = await started(() => Effect.succeed("absent"), Effect.scoped(reach(Effect.fail(new EndpointUnavailable({ endpoint: "the runtime directory of user 1000", reason: "the system bus is unavailable" })))));
    expect(seen).toEqual({ outcome: "EndpointUnavailable", at: 0, attempts: [], launches: 0 });
  });

  test("returns DesktopAppNotRunning at 10 s while no endpoint appears", async () => {
    const seen = await started(() => Effect.succeed("absent"));
    expect({ outcome: seen.outcome, at: seen.at, launches: seen.launches, last: seen.attempts.at(-1) }).toEqual({ outcome: "DesktopAppNotRunning", at: 10_000, launches: 1, last: 9_900 });
  });

  test("ends at the first attempt with EndpointForeign on an endpoint of another user", async () => {
    const seen = await started(() => Effect.fail(new EndpointForeign({ endpoint: target.path })));
    expect(seen).toEqual({ outcome: "EndpointForeign", at: 0, attempts: [0], launches: 0 });
  });

  test("ends at the first attempt with EndpointForeign on an endpoint of another user that appears after the desktop app started", async () => {
    const seen = await started((now) => (now >= 300 ? Effect.fail(new EndpointForeign({ endpoint: target.path })) : Effect.succeed("absent")));
    expect({ outcome: seen.outcome, at: seen.at, foreign: seen.attempts.filter((time) => time >= 300) }).toEqual({ outcome: "EndpointForeign", at: 300, foreign: [300] });
  });

  test("ends the retries of a pipe that turns busy at 9.9 s with DesktopAppNotRunning at 10 s", async () => {
    const seen = await started((now) => (now >= 9_900 ? Effect.fail(new PipeBusy({ endpoint: target.path, reason: "CreateFileW failed with error 231" })) : Effect.succeed("absent")));
    const busy = seen.attempts.filter((time) => time >= 9_900);
    expect({ outcome: seen.outcome, at: seen.at, gaps: gaps(busy), first: busy[0], last: busy.at(-1) }).toEqual({ outcome: "DesktopAppNotRunning", at: 10_000, gaps: [20], first: 9_900, last: 9_980 });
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

describe("the profile check of an explicit stdio launch", () => {
  test("starts no desktop app and passes on after one attempt while no engine listens", async () => {
    let attempts = 0;
    let launches = 0;
    const exit = await Effect.runPromise(
      Effect.exit(knownProfile("work")(target)).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(Transport)({ attempt: () =>
              Effect.sync(() => {
                attempts += 1;
                return "absent" as const;
              }), listen: () => Effect.die(new Error("The check opens no listener.")) }),
            Layer.succeed(DesktopApp)({ start: Effect.sync(() => void (launches += 1)) }),
          ),
        ),
      ),
    );
    expect({ passed: Exit.isSuccess(exit), attempts, launches }).toEqual({ passed: true, attempts: 1, launches: 0 });
  });

  test("ends a continuously busy pipe at 2 s with EndpointUnavailable and starts no desktop app", async () => {
    const seen = await started(() => Effect.fail(new PipeBusy({ endpoint: target.path, reason: "CreateFileW failed with error 231" })), knownProfile("work")(target));
    expect({ outcome: seen.outcome, at: seen.at, launches: seen.launches }).toEqual({ outcome: "EndpointUnavailable", at: 2_000, launches: 0 });
  });

  test("ends at the first attempt with EndpointForeign on an endpoint of another user", async () => {
    const seen = await started(() => Effect.fail(new EndpointForeign({ endpoint: target.path })), knownProfile("work")(target));
    expect(seen).toEqual({ outcome: "EndpointForeign", at: 0, attempts: [0], launches: 0 });
  });
});

const liveServices = (first: () => Duplex | "absent", seen: { attempts: number; launches: number }) =>
  Layer.mergeAll(
    Layer.succeed(Transport)({
      attempt: () => Effect.sync(() => (seen.attempts++ === 0 ? first() : "absent")),
      listen: () => Effect.die(new Error("The start opens no listener.")),
    }),
    Layer.succeed(DesktopApp)({ start: Effect.sync(() => void (seen.launches += 1)) }),
  );

const bound = Duration.millis(600);

const trace: string[] = [];

const hold = (millis: number) => {
  trace.push("thread held");
  Bun.sleepSync(millis);
};

const tracing = (live: Clock.Clock): Clock.Clock => ({
  currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
  currentTimeMillis: live.currentTimeMillis,
  currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
  currentTimeNanos: live.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: live.monotonicTimeNanos,
  sleep: (duration) =>
    Duration.equals(duration, bound)
      ? Effect.andThen(
          Effect.sync(() => trace.push("window armed")),
          Effect.andThen(live.sleep(duration), Effect.sync(() => trace.push("window ended"))),
        )
      : live.sleep(duration),
});

const timed = async (run: Effect.Effect<unknown, { readonly _tag: string }, Transport | DesktopApp | Scope.Scope>, first: () => Duplex | "absent" = () => "absent") => {
  const seen = { attempts: 0, launches: 0 };
  trace.length = 0;
  const exit = await Effect.runPromiseExit(Clock.clockWith((live) => Effect.scoped(run).pipe(Effect.provide(liveServices(first, seen)), Effect.provideService(Clock.Clock, tracing(live)))));
  return { failed: Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail" ? exit.cause.reasons[0].error._tag : "other", order: [...trace], ...seen };
};

const blocking = Effect.sync(() => {
  hold(200);
  return target;
});

const inBound = ["window armed", "thread held", "window ended"];

describe("the start window on the live clock", () => {
  test("ends at its bound when a discovery holds the thread for a third of it", async () => {
    const seen = await timed(reach(blocking, bound));
    expect({ failed: seen.failed, order: seen.order, launches: seen.launches }).toEqual({ failed: "DesktopAppNotRunning", order: inBound, launches: 1 });
  });

  test("tries no endpoint and starts no desktop app after a discovery that outlasts it", async () => {
    const outlasting = Effect.sync(() => {
      hold(700);
      return target;
    });
    const seen = await timed(reach(outlasting, bound));
    expect({ failed: seen.failed, attempts: seen.attempts, launches: seen.launches }).toEqual({ failed: "DesktopAppNotRunning", attempts: 0, launches: 0 });
  });

  test("starts no desktop app after a check of a selected client profile that outlasts it", async () => {
    const outlasting = () => {
      hold(700);
      return "absent" as const;
    };
    const seen = await timed(start(Effect.succeed(target), "work", bound), outlasting);
    expect({ failed: seen.failed, attempts: seen.attempts, launches: seen.launches }).toEqual({ failed: "DesktopAppNotRunning", attempts: 1, launches: 0 });
  });

  test("ends at its bound when the check of a selected client profile holds the thread for a third of it", async () => {
    const held = () => {
      hold(200);
      return "absent" as const;
    };
    const seen = await timed(start(Effect.succeed(target), "work", bound), held);
    expect({ failed: seen.failed, order: seen.order, launches: seen.launches }).toEqual({ failed: "DesktopAppNotRunning", order: inBound, launches: 1 });
  });

  test("ends at its bound when a discovery holds the thread for a third of it and the engine never answers the check of a selected client profile", async () => {
    expect(await timed(start(blocking, "work", bound), () => duplex)).toEqual({ failed: "DesktopAppNotRunning", order: inBound, attempts: 1, launches: 0 });
  });
});
