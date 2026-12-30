import fs from "node:fs/promises";
import path from "node:path";
import { Data, Deferred, Duration, Effect, Exit, Result, Scope } from "effect";
import { limits as standard, type WorkerLimits } from "./limits.ts";
import { type BridgeOptions, type Incompatible, type Library, loadLibrary } from "./loader.ts";
import { placementsOf } from "./lock.ts";
import { type Binding, encodeFrame, type Folders, FromWorker, makeDecoder, type WorkerFault, workerMode } from "./wire.ts";
import { startProcess, type WorkerProcess } from "./worker-process.ts";

export type WorkerEnd = "ended" | "not started" | "too late" | "exited" | WorkerFault;

export class WorkerFailed extends Data.TaggedError("WorkerFailed")<{ readonly reason: WorkerEnd }> {}

export type WorkerOptions = {
  readonly library: BridgeOptions;
  readonly id: string;
  readonly binding: Binding;
  readonly folders: Folders;
  readonly workingFolders: string;
  readonly program?: { readonly executable: string; readonly args: readonly string[] };
  readonly limits?: Partial<WorkerLimits>;
};

export type RunningWorker = { readonly pid: number; readonly end: Effect.Effect<WorkerEnd> };

const engineBinary = { executable: process.execPath, args: [workerMode] };

const failed = (reason: WorkerEnd) => new WorkerFailed({ reason });

const ownFolders = `${process.pid}-`;

const emptyFolder = (parent: string) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        await fs.mkdir(parent, { recursive: true, mode: 0o700 });
        const left = (await fs.readdir(parent)).filter((name) => !name.startsWith(ownFolders));
        await Promise.allSettled(left.map((name) => fs.rm(path.join(parent, name), { recursive: true, force: true })));
        return fs.mkdtemp(path.join(parent, ownFolders));
      },
      catch: () => failed("not started"),
    }),
    (folder) => Effect.ignore(Effect.tryPromise(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 10 }))),
  );

const startFrames = function* ({ library: { lock, target }, id, binding, folders }: WorkerOptions, { root, wasm }: Library, { lockMillis }: WorkerLimits) {
  yield encodeFrame({
    _tag: "Start",
    id,
    root,
    placements: placementsOf(lock, id, target).map((placement) => placement.path),
    binding,
    folders,
    lockMillis,
    wasm: wasm.map(({ placement, member, bytes }) => ({ placement, member, size: bytes.length })),
  });
  const { pieceBytes } = standard;
  for (const { bytes } of wasm) for (let from = 0; from < bytes.length; from += pieceBytes) yield encodeFrame({ _tag: "Piece", bytes: bytes.subarray(from, from + pieceBytes) });
};

const endOf = (worker: WorkerProcess, ready: Deferred.Deferred<void, WorkerFailed>): Effect.Effect<WorkerEnd> =>
  Effect.gen(function* () {
    const { push, end } = makeDecoder(FromWorker);
    for (let isReady = false; ; ) {
      const chunk = yield* worker.read;
      const frames = chunk === undefined ? Result.map(end(), () => []) : push(chunk);
      if (Result.isFailure(frames)) return "broken frame";
      for (const frame of frames.success) {
        if (frame._tag === "Failed") return frame.reason;
        if ((frame._tag === "Ended") !== isReady) return "broken frame";
        if (frame._tag === "Ended") return "ended";
        isReady = true;
        yield* Deferred.succeed(ready, undefined);
      }
      if (chunk === undefined) return "exited";
    }
  });

const exitOf = ({ exited, kill }: WorkerProcess): Effect.Effect<WorkerEnd> => exited.pipe(Effect.andThen(kill), Effect.andThen(Effect.sleep(Duration.millis(standard.drainMillis))), Effect.as("exited"));

const started = (options: WorkerOptions) =>
  Effect.gen(function* () {
    const limits: WorkerLimits = { ...standard, ...options.limits };
    const ended = yield* Effect.acquireRelease(Deferred.make<WorkerEnd>(), (end) => Deferred.succeed(end, "exited"));
    const library = yield* loadLibrary(options.library, options.id);
    const directory = yield* emptyFolder(options.workingFolders);
    const worker = yield* Effect.mapError(startProcess({ ...(options.program ?? engineBinary), directory, hardEndMillis: limits.hardEndMillis }), () => failed("not started"));
    const ready = yield* Deferred.make<void, WorkerFailed>();
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        const end = yield* Effect.raceFirst(endOf(worker, ready), exitOf(worker));
        yield* worker.kill;
        yield* worker.exited;
        yield* Deferred.fail(ready, failed(end));
        yield* Deferred.succeed(ended, end);
      }),
    );
    yield* Effect.forkScoped(Effect.ignore(Effect.forEach(startFrames(options, library, limits), worker.write, { discard: true })));
    yield* Effect.timeoutOrElse(Deferred.await(ready), { duration: Duration.millis(limits.readyMillis), orElse: () => Effect.fail(failed("too late")) });
    yield* Effect.addFinalizer(() =>
      worker.write(encodeFrame({ _tag: "End" })).pipe(Effect.ignore, Effect.andThen(Deferred.await(ended)), Effect.interruptible, Effect.timeoutOption(Duration.millis(limits.cleanEndMillis))),
    );
    return { pid: worker.pid, end: Deferred.await(ended) };
  });

export const startWorker = (options: WorkerOptions): Effect.Effect<RunningWorker, Incompatible | WorkerFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    return yield* Effect.onError(Scope.provide(started(options), scope), (cause) => Scope.close(scope, Exit.failCause(cause)));
  });
