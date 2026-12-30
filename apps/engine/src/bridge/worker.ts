import fs from "node:fs";
import path from "node:path";
import { Cause, Data, Duration, Effect, Queue, Result, type Scope } from "effect";
import { fileFence } from "../fence-file.ts";
import type { CheckedWasm } from "./loader.ts";
import { resolveInside } from "./resolution.ts";
import { type Binding, BrokenFrame, encodeFrame, type Folders, FromEngine, type FromWorker, makeDecoder, type WorkerFault } from "./wire.ts";

const writerLock = "writer.lock";

export type WorkerStart = { readonly root: string; readonly binding: Binding; readonly folders: Folders; readonly wasm: readonly CheckedWasm[] };
export type WorkerBridge = (start: WorkerStart) => Effect.Effect<void, unknown, Scope.Scope>;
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

const send = (message: FromWorker) => {
  const frame = encodeFrame(message);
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
  send(last);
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

const endFrame = (input: Input) =>
  Effect.flatMap(Queue.take(input), ({ _tag }) => (_tag === "End" ? Effect.void : unexpected)).pipe(Effect.catch(() => failWith("broken frame")));

const lockedFor = (directory: string, within: Duration.Duration) =>
  Effect.flatMap(fileFence(path.join(directory, writerLock), within), ({ _tag }) => (_tag === "Taken" ? Effect.void : Effect.fail(new Fault({ reason: _tag === "Held" ? "lock held" : "lock unknown" }))));

const served = (bridges: WorkerBridges, input: Input) =>
  Effect.gen(function* () {
    const { start: { id, root, placements, binding, folders, lockMillis }, wasm } = yield* startFrames(input);
    const bridge = Object.hasOwn(bridges, id) ? bridges[id] : undefined;
    if (bridge === undefined) return yield* new Fault({ reason: "unknown bridge" });
    yield* lockedFor(folders.directory, Duration.millis(lockMillis));
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.sync(() => resolveInside(root, placements));
        yield* bridge({ root, binding, folders, wasm });
        send({ _tag: "Ready" });
        yield* endFrame(input);
      }),
    ).pipe(Effect.catchCause(() => Effect.fail(new Fault({ reason: "library" }))));
    endWith({ _tag: "Ended" });
  });

export const runWorker = async (bridges: WorkerBridges): Promise<void> => {
  const input = inputFrames();
  silenceOutput();
  for (const event of ["uncaughtException", "unhandledRejection"] as const) process.on(event, () => endWith({ _tag: "Failed", reason: "library" }));
  await Effect.runPromise(Effect.scoped(served(bridges, input).pipe(Effect.catchTags({ BrokenFrame: () => failWith("broken frame"), Fault: ({ reason }) => failWith(reason) }))));
};
