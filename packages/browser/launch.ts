import { Cause, Deferred, Duration, Effect, Exit, Fiber, Option, Queue, type Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { privateDisplay } from "./display.ts";
import { PipeEnded, SetupFailed } from "./errors.ts";
import { processTable } from "./processes.ts";
import type { Layout } from "./profile.ts";

export type Launched = {
  readonly pid: number;
  readonly send: (frame: Uint8Array) => Effect.Effect<void, PipeEnded>;
  readonly incoming: Stream.Stream<Uint8Array, PipeEnded>;
  readonly broken: Effect.Effect<PipeEnded>;
  readonly closePipes: Effect.Effect<void>;
  readonly alive: Effect.Effect<boolean>;
  readonly members: Effect.Effect<number>;
  readonly kill: Effect.Effect<void>;
  readonly lastWords: Effect.Effect<string>;
};

export type Place = "userDesktop" | "ownDesktop";

const detail = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const ended = (reason: string) => new PipeEnded({ detail: reason });

const requestPipe = (drain: (frames: Stream.Stream<Uint8Array>) => Effect.Effect<void, unknown>) =>
  Effect.gen(function* () {
    const outgoing = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const broken = yield* Deferred.make<PipeEnded>();
    let writing = true;
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        const written = yield* Effect.exit(drain(Stream.fromQueue(outgoing)));
        writing = false;
        if (Exit.isFailure(written) && !Cause.hasInterruptsOnly(written.cause)) yield* Deferred.succeed(broken, ended(`the request could not be written: ${detail(Cause.squash(written.cause))}`));
      }),
    );
    return {
      send: (frame: Uint8Array) => Effect.suspend(() => (writing && Queue.offerUnsafe(outgoing, frame) ? Effect.void : Effect.fail(ended("the request pipe is closed")))),
      broken: Deferred.await(broken),
      end: Effect.asVoid(Queue.end(outgoing)),
    };
  });

const lastWordsWithin = Duration.seconds(1);

const linesKept = 3;

const wordsIn = (line: string, environment: NodeJS.ProcessEnv) => {
  const text = line.replace(/^\[[^\]]*\] /, "").trim();
  if (!text.startsWith("Missing X server or $DISPLAY")) return text;
  const display = environment["DISPLAY"] ?? "";
  return display === "" ? "no display, DISPLAY is not set" : `no display at ${display}, which DISPLAY names`;
};

const lastWordsOf = (errors: Stream.Stream<Uint8Array, unknown>, environment: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const said: Array<string> = [];
    const listening = yield* Effect.forkScoped(
      Stream.runForEach(Stream.splitLines(Stream.decodeText(errors)), (line) =>
        Effect.sync(() => {
          const words = wordsIn(line, environment);
          if (words !== "") said.splice(0, said.length, ...said.slice(1 - linesKept), words);
        }),
      ),
    );
    return Effect.map(Effect.timeoutOption(Fiber.await(listening), lastWordsWithin), () => said.join(", "));
  });

const nothingToSignal = (error: unknown) => error instanceof Error && "code" in error && (error.code === "ESRCH" || error.code === "EPERM");

const signalled = (target: number, signal: NodeJS.Signals) =>
  Effect.sync(() => {
    try {
      process.kill(target, signal);
    } catch (error) {
      if (!nothingToSignal(error)) throw error;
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
      stderr: "pipe",
      killSignal: "SIGKILL",
      additionalFds: { fd3: { type: "input" }, fd4: { type: "output" } },
    });
    const handle = yield* Effect.mapError(spawner.spawn(command), (cause) => new SetupFailed({ setup: "the Chrome process", detail: detail(cause) }));
    const requests = yield* requestPipe((frames) => Stream.run(frames, handle.getInputFd(3)));
    const lastWords = yield* lastWordsOf(handle.stderr, { ...process.env, ...environment });
    const pid = Number(handle.pid);
    const launched: Launched = {
      pid,
      send: requests.send,
      incoming: Stream.mapError(handle.getOutputFd(4), (cause) => ended(detail(cause))),
      broken: requests.broken,
      closePipes: requests.end,
      alive: Effect.orElseSucceed(handle.isRunning, () => false),
      members: groupMembers(pid),
      kill: signalled(-pid, "SIGKILL"),
      lastWords,
    };
    return launched;
  });

const native = (executable: string, args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>, place: Place) =>
  Effect.gen(function* () {
    const { launchNative } = yield* Effect.promise(() => import("./windows.ts"));
    const merged = Object.fromEntries(Object.entries({ ...process.env, ...environment }).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])));
    const chrome = yield* Effect.acquireRelease(
      Effect.try({ try: () => launchNative(executable, args, merged, place), catch: (cause) => new SetupFailed({ setup: "the Chrome process and its job", detail: detail(cause) }) }),
      (opened) => Effect.sync(opened.dispose),
    );
    const writeOne = (frame: Uint8Array) =>
      Effect.gen(function* () {
        const pending = yield* Effect.try({ try: () => chrome.startWrite(frame), catch: (cause) => ended(detail(cause)) });
        const finished = Effect.try({ try: pending.finished, catch: (cause) => ended(detail(cause)) });
        yield* Effect.onInterrupt(
          Effect.gen(function* () {
            while (!(yield* finished)) yield* Effect.sleep(Duration.millis(5));
          }),
          () => Effect.sync(pending.cancel),
        );
      });
    const requests = yield* requestPipe((frames) => Stream.runForEach(frames, writeOne));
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
      send: requests.send,
      incoming: Stream.unfold(undefined, () => Effect.map(poll, Option.match({ onNone: () => undefined, onSome: (data) => [data, undefined] as const }))),
      broken: requests.broken,
      closePipes: Effect.andThen(requests.end, Effect.sync(chrome.closePipes)),
      alive: Effect.sync(chrome.alive),
      members: Effect.sync(chrome.active),
      kill: Effect.sync(chrome.terminate),
      lastWords: Effect.succeed(""),
    };
    return launched;
  });

const onPrivateDisplay = (executable: string, layout: Layout, args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>) =>
  Effect.flatMap(privateDisplay(layout), (display) => posix(executable, [...args, "--ozone-platform=x11"], { ...environment, ...display }));

export const launch = (executable: string, layout: Layout, args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>, place: Place): Effect.Effect<Launched, SetupFailed, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> => {
  if (process.platform === "win32") return native(executable, args, environment, place);
  return process.platform === "linux" && place === "ownDesktop" ? onPrivateDisplay(executable, layout, args, environment) : posix(executable, args, environment);
};
