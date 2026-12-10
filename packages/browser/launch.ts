import { Cause, Deferred, Duration, Effect, Exit, Option, Queue, type Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PipeEnded, SetupFailed } from "./errors.ts";
import { processTable } from "./processes.ts";

export type Launched = {
  readonly pid: number;
  readonly send: (frame: Uint8Array) => Effect.Effect<void, PipeEnded>;
  readonly incoming: Stream.Stream<Uint8Array, PipeEnded>;
  readonly broken: Effect.Effect<PipeEnded>;
  readonly closePipes: Effect.Effect<void>;
  readonly alive: Effect.Effect<boolean>;
  readonly members: Effect.Effect<number>;
  readonly terminate: Effect.Effect<void>;
  readonly kill: Effect.Effect<void>;
};

const detail = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const signalGroup = (pid: number, signal: NodeJS.Signals) =>
  Effect.sync(() => {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  });

const groupMembers = (pid: number) =>
  Effect.map(
    Effect.orElseSucceed(processTable(), () => []),
    (rows) => rows.filter((row) => row.group === pid && !row.zombie).length,
  );

const posix = (executable: string, args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const command = ChildProcess.make(executable, [...args], {
      detached: true,
      env: environment,
      extendEnv: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      killSignal: "SIGKILL",
      additionalFds: { fd3: { type: "input" }, fd4: { type: "output" } },
    });
    const handle = yield* Effect.mapError(spawner.spawn(command), (cause) => new SetupFailed({ setup: "the Chrome process", detail: detail(cause) }));
    const ended = (reason: string) => new PipeEnded({ detail: reason });
    const outgoing = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const broken = yield* Deferred.make<PipeEnded>();
    let writing = true;
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        const written = yield* Effect.exit(Stream.run(Stream.fromQueue(outgoing), handle.getInputFd(3)));
        writing = false;
        if (Exit.isFailure(written) && !Cause.hasInterruptsOnly(written.cause)) yield* Deferred.succeed(broken, ended(`the request could not be written: ${detail(Cause.squash(written.cause))}`));
      }),
    );
    const pid = Number(handle.pid);
    const launched: Launched = {
      pid,
      send: (frame) => Effect.suspend(() => (writing && Queue.offerUnsafe(outgoing, frame) ? Effect.void : Effect.fail(ended("the request pipe is closed")))),
      incoming: Stream.mapError(handle.getOutputFd(4), (cause) => ended(detail(cause))),
      broken: Deferred.await(broken),
      closePipes: Effect.asVoid(Queue.end(outgoing)),
      alive: Effect.orElseSucceed(handle.isRunning, () => false),
      members: groupMembers(pid),
      terminate: signalGroup(pid, "SIGTERM"),
      kill: signalGroup(pid, "SIGKILL"),
    };
    return launched;
  });

const native = (executable: string, args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const { launchNative } = yield* Effect.promise(() => import("./windows.ts"));
    const merged = Object.fromEntries(Object.entries({ ...process.env, ...environment }).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])));
    const chrome = yield* Effect.acquireRelease(
      Effect.try({ try: () => launchNative(executable, args, merged), catch: (cause) => new SetupFailed({ setup: "the Chrome process and its job", detail: detail(cause) }) }),
      (opened) => Effect.sync(opened.dispose),
    );
    const ended = (reason: string) => new PipeEnded({ detail: reason });
    const poll = Effect.gen(function* () {
      for (;;) {
        const data = yield* Effect.try({ try: chrome.read, catch: (cause) => ended(detail(cause)) });
        if (data === null) return Option.none<Uint8Array>();
        if (data !== undefined) return Option.some(data);
        yield* Effect.sleep(Duration.millis(5));
      }
    });
    const launched: Launched = {
      pid: chrome.pid,
      send: (frame) => Effect.try({ try: () => chrome.write(frame), catch: (cause) => ended(detail(cause)) }),
      incoming: Stream.unfold(undefined, () => Effect.map(poll, Option.match({ onNone: () => undefined, onSome: (data) => [data, undefined] as const }))),
      broken: Effect.never,
      closePipes: Effect.sync(chrome.closePipes),
      alive: Effect.sync(chrome.alive),
      members: Effect.sync(chrome.active),
      terminate: Effect.sync(chrome.terminate),
      kill: Effect.sync(chrome.terminate),
    };
    return launched;
  });

export const launch = (executable: string, args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>): Effect.Effect<Launched, SetupFailed, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> =>
  process.platform === "win32" ? native(executable, args, environment) : posix(executable, args, environment);
