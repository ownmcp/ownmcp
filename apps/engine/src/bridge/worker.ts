import fs from "node:fs";
import path from "node:path";
import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import type { Capabilities } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { Connection } from "@ownmcp.dev/bridge-sdk/connect";
import type { Binding } from "@ownmcp.dev/bridge-sdk/identity";
import { Cause, Data, Deferred, Duration, Effect, Option, Queue, Result, type Scope } from "effect";
import { ChatError } from "effect/chat";
import { fileFence } from "../fence-file.ts";
import type { CheckedWasm } from "./loader.ts";
import { folderBridge } from "./folder-bridge.ts";
import { networkOf, type Reach } from "./network.ts";
import { resolveInside } from "./resolution.ts";
import { makeServing, type Serving } from "./serving.ts";
import { BrokenFrame, type Folders, FromEngine, type FromWorker, makeDecoder, type WorkerFault, workerFrame } from "./wire.ts";

const writerLock = "writer.lock";

export type WorkerStart = { readonly root: string; readonly folders: Folders; readonly wasm: readonly CheckedWasm[] };
export type WorkerBridge = (start: WorkerStart) => Effect.Effect<Bridge, unknown, Scope.Scope>;
export type WorkerBridges = Readonly<Record<string, WorkerBridge>>;

type Input = Queue.Queue<FromEngine, BrokenFrame>;

class Fault extends Data.TaggedError("Fault")<{ readonly reason: WorkerFault }> {}

const endProcess = () => {
  try {
    if (process.platform !== "win32") process.kill(-process.pid, "SIGKILL");
  } finally {
    process.kill(process.pid, "SIGKILL");
  }
};

const write = (frame: Uint8Array) => {
  for (let written = 0; written < frame.length; ) {
    try {
      written += fs.writeSync(1, frame, written);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EAGAIN")) return void endProcess();
      Bun.sleepSync(1);
    }
  }
};

const endWith = (last: FromWorker) => {
  write(workerFrame(last));
  endProcess();
};

const readInput = ({ readSync }: Pick<typeof fs, "readSync">, end: () => void) => {
  const buffer = Buffer.alloc(65_536);
  const read = (): void => {
    for (;;) {
      let size = 0;
      try {
        size = readSync(0, buffer);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EAGAIN") return void setTimeout(read, 5);
      }
      if (size === 0) return end();
      postMessage(buffer.slice(0, size));
    }
  };
  read();
};

const inputFrames = (): Input => {
  const input: Input = Effect.runSync(Queue.unbounded<FromEngine, BrokenFrame>());
  const { push } = makeDecoder(FromEngine);
  const thread = new Worker(URL.createObjectURL(new Blob([`(${readInput})(require("node:fs"), ${endProcess});`])));
  thread.onerror = endProcess;
  thread.onmessage = ({ data }: MessageEvent<Uint8Array>) => {
    const read = push(data);
    if (Result.isSuccess(read)) for (const frame of read.success) Queue.offerUnsafe(input, frame);
    else Queue.failCauseUnsafe(input, Cause.fail(read.failure));
  };
  return input;
};

const swallow = (...given: readonly unknown[]) => {
  const written = given.at(-1);
  if (typeof written === "function") queueMicrotask(() => written());
  return true;
};

const silenceOutput = () => {
  for (const [name, member] of Object.entries(console)) if (typeof member === "function" && name !== "Console") Reflect.set(console, name, () => undefined);
  Reflect.set(process.stdout, "write", swallow);
};

const unexpected = Effect.fail(new BrokenFrame({ reason: "unexpected" }));

const failWith = (reason: WorkerFault) => Effect.sync(() => endWith({ _tag: "Failed", reason }));

const startFrames = (input: Input) =>
  Effect.gen(function* () {
    const start = yield* Queue.take(input);
    if (start._tag !== "Start") return yield* unexpected;
    const wasm = yield* Effect.forEach(start.wasm, ({ placement, member, size }) =>
      Effect.gen(function* () {
        const bytes = new Uint8Array(size);
        for (let filled = 0; filled < size; ) {
          const piece = yield* Queue.take(input);
          if (piece._tag !== "Piece" || filled + piece.bytes.length > size) return yield* unexpected;
          bytes.set(piece.bytes, filled);
          filled += piece.bytes.length;
        }
        return { placement, member, bytes };
      }),
    );
    return { start, wasm };
  });

const received = (input: Input, { receive }: Serving, ending: Deferred.Deferred<void>) =>
  Effect.gen(function* () {
    for (;;) {
      const frame = yield* Queue.take(input);
      if (frame._tag === "End") yield* Deferred.succeed(ending, undefined);
      else if (frame._tag === "Start" || frame._tag === "Piece") return yield* unexpected;
      else yield* receive(frame);
    }
  }).pipe(Effect.catch(() => failWith("broken frame")));

const lockedFor = (directory: string, within: Duration.Duration) =>
  Effect.flatMap(fileFence(path.join(directory, writerLock), within), ({ _tag }) => (_tag === "Taken" ? Effect.void : Effect.fail(new Fault({ reason: _tag === "Held" ? "lock held" : "lock unknown" }))));

const sessionFailed = (): never => {
  endWith({ _tag: "Failed", reason: "session" });
  throw new Fault({ reason: "session" });
};

const faultOf = (cause: Cause.Cause<unknown>): Fault => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (error instanceof Fault) return error;
  if (!ChatError.isChatError(error)) return new Fault({ reason: "library" });
  return new Fault({ reason: error.reason._tag === "Unauthenticated" ? "signed out" : "not connected" });
};

const asFault = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.catchCause(effect, (cause) => Effect.fail(faultOf(cause)));

const writableOn = (route: Binding["route"], { messaging }: Capabilities, connection: Connection): Connection => {
  if (messaging.some((held) => held.route === route && held.capability === "messaging.send")) return connection;
  const { post: _, edit: __, delete: ___, ...readable } = connection;
  return readable;
};

const served = (bridges: WorkerBridges, input: Input, reach: Reach | undefined) =>
  Effect.gen(function* () {
    const { start: { id, root, placements, binding, folders, site, isDevelopment = false, steps, lockMillis }, wasm } = yield* startFrames(input);
    const open = isDevelopment ? folderBridge : Object.hasOwn(bridges, id) ? bridges[id] : undefined;
    if (open === undefined) return yield* new Fault({ reason: "unknown bridge" });
    const serving = yield* makeServing(id, { write, sessionFailed });
    const ending = yield* Deferred.make<void>();
    yield* Effect.forkScoped(received(input, serving, ending));
    const connected = Effect.gen(function* () {
      if (!isDevelopment) yield* Effect.sync(() => resolveInside(root, placements));
      const { capabilities, connect, state } = yield* open({ root, folders, wasm });
      if (steps.length > 0) {
        const isConverted = yield* Effect.mapError(serving.convert(state, steps), () => new Fault({ reason: "session" }));
        if (!isConverted) return yield* new Fault({ reason: "session format" });
      }
      const connection = yield* connect({ binding, store: serving.store, ...folders, ...networkOf(capabilities, site, reach), ...(site === undefined ? {} : { site }) }, []);
      yield* serving.serve(writableOn(binding.route, capabilities, connection));
      return yield* Effect.never;
    });
    const untilEnding = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.raceFirst(Effect.as(effect, true), Effect.as(Deferred.await(ending), false));
    const isLocked = yield* untilEnding(lockedFor(folders.directory, Duration.millis(lockMillis)));
    if (isLocked) yield* asFault(Effect.scoped(untilEnding(connected)));
    yield* serving.lastAnswers;
    endWith({ _tag: "Ended" });
  });

export const runWorker = async (bridges: WorkerBridges, reach?: Reach): Promise<void> => {
  const input = inputFrames();
  silenceOutput();
  for (const event of ["uncaughtException", "unhandledRejection"] as const) process.on(event, () => endWith({ _tag: "Failed", reason: "library" }));
  await Effect.runPromise(Effect.scoped(served(bridges, input, reach).pipe(Effect.catchTags({ BrokenFrame: () => failWith("broken frame"), Fault: ({ reason }) => failWith(reason) }))));
};
