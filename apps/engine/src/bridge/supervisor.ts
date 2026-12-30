import fs from "node:fs/promises";
import path from "node:path";
import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { Binding } from "@ownmcp.dev/bridge-sdk/identity";
import { Data, Deferred, Duration, Effect, Exit, Queue, Result, Scope } from "effect";
import { limits as standard, type WorkerLimits } from "./limits.ts";
import { type BridgeOptions, type Incompatible, type Library, loadLibrary } from "./loader.ts";
import { placementsOf } from "./lock.ts";
import { type BridgeCalls, type BridgeNews, type Health, makeRemote, type Parcel, type Sent } from "./remote.ts";
import type { SessionKeeper } from "./session.ts";
import { engineFrame, type Folders, FromWorker, makeDecoder, type WorkerFault, workerMode } from "./wire.ts";
import { startProcess, type WorkerProcess } from "./worker-process.ts";

export type WorkerEnd = "ended" | "not started" | "too late" | "exited" | WorkerFault;

export class WorkerFailed extends Data.TaggedError("WorkerFailed")<{ readonly reason: WorkerEnd }> {}

export type WorkerOptions = {
  readonly library: BridgeOptions;
  readonly id: string;
  readonly binding: Binding;
  readonly folders: Folders;
  readonly site?: SiteAddress;
  readonly development?: string;
  readonly workingFolders: string;
  readonly keeper: SessionKeeper;
  readonly hears?: (health: Health) => void;
  readonly takes?: (news: BridgeNews) => Effect.Effect<void>;
  readonly program?: { readonly executable: string; readonly args: readonly string[] };
  readonly limits?: Partial<WorkerLimits>;
};

export type RunningWorker = { readonly pid: number; readonly end: Effect.Effect<WorkerEnd>; readonly connection: BridgeCalls; readonly isFull: () => boolean; readonly retire: Effect.Effect<void> };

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

const startFrames = function* ({ library: { lock, target }, id, binding, folders, site, development }: WorkerOptions, { root, wasm }: Library, { lockMillis }: WorkerLimits) {
  yield engineFrame({
    _tag: "Start",
    id,
    root,
    placements: development === undefined ? placementsOf(lock, id, target).map((placement) => placement.path) : [],
    binding,
    folders,
    ...(site === undefined ? {} : { site }),
    ...(development === undefined ? {} : { isDevelopment: true as const }),
    lockMillis,
    wasm: wasm.map(({ placement, member, bytes }) => ({ placement, member, size: bytes.length })),
  });
  const { pieceBytes } = standard;
  for (const { bytes } of wasm) for (let from = 0; from < bytes.length; from += pieceBytes) yield engineFrame({ _tag: "Piece", bytes: bytes.subarray(from, from + pieceBytes) });
};

const endOf = (worker: WorkerProcess, ready: (frame: Extract<FromWorker, { readonly _tag: "Ready" }>) => Effect.Effect<void>, receive: (frame: Sent) => Effect.Effect<void>): Effect.Effect<WorkerEnd> =>
  Effect.gen(function* () {
    const { push, end } = makeDecoder(FromWorker);
    for (let isReady = false; ; ) {
      const chunk = yield* worker.read;
      const frames = chunk === undefined ? Result.map(end(), () => []) : push(chunk);
      if (Result.isFailure(frames)) return "broken frame";
      for (const frame of frames.success) {
        if (frame._tag === "Failed") return frame.reason;
        if (frame._tag === "Ended") return isReady ? "ended" : "broken frame";
        if (frame._tag === "Ready" && isReady) return "broken frame";
        if (frame._tag === "Ready") {
          isReady = true;
          yield* ready(frame);
        } else yield* receive(frame);
      }
      if (chunk === undefined) return "exited";
    }
  });

const exitOf = ({ exited, kill }: WorkerProcess): Effect.Effect<WorkerEnd> => exited.pipe(Effect.andThen(kill), Effect.andThen(Effect.sleep(Duration.millis(standard.drainMillis))), Effect.as("exited"));

const started = (options: WorkerOptions) =>
  Effect.gen(function* () {
    const limits: WorkerLimits = { ...standard, ...options.limits };
    const { keeper, hears = () => undefined, takes = () => Effect.void } = options;
    const ended = yield* Effect.acquireRelease(Deferred.make<WorkerEnd>(), (end) => Deferred.succeed(end, "exited"));
    const library: Library = options.development === undefined ? yield* loadLibrary(options.library, options.id) : { root: options.development, wasm: [] };
    const directory = yield* emptyFolder(options.workingFolders);
    const worker = yield* Effect.mapError(startProcess({ ...(options.program ?? engineBinary), directory, hardEndMillis: limits.hardEndMillis }), () => failed("not started"));
    const outbox = yield* Queue.unbounded<Parcel>();
    const post = (parcel: Parcel) => void Queue.offerUnsafe(outbox, parcel);
    const sessionLost = yield* Deferred.make<WorkerEnd>();
    const remote = yield* makeRemote({ platform: options.id, keeper, hears, takes }, post, Effect.asVoid(Deferred.succeed(sessionLost, "session")));
    const ready = yield* Deferred.make<BridgeCalls, WorkerFailed>();
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        const receiving = endOf(worker, ({ offers }) => Effect.asVoid(Deferred.succeed(ready, remote.connectionOf(offers))), remote.receive);
        const end = yield* Effect.raceFirst(Effect.raceFirst(receiving, exitOf(worker)), Deferred.await(sessionLost));
        yield* worker.kill;
        yield* worker.exited;
        yield* remote.lose;
        yield* Deferred.fail(ready, failed(end));
        yield* Deferred.succeed(ended, end);
      }),
    );
    const writing = Effect.gen(function* () {
      yield* Effect.forEach(startFrames(options, library, limits), worker.write, { discard: true });
      for (;;) {
        const bytes = (yield* Queue.take(outbox))();
        if (bytes !== undefined) yield* worker.write(bytes);
      }
    });
    yield* Effect.forkScoped(Effect.ignore(writing));
    const connection = yield* Effect.timeoutOrElse(Deferred.await(ready), { duration: Duration.millis(limits.readyMillis), orElse: () => Effect.fail(failed("too late")) });
    const cleanEnd = Effect.andThen(Effect.sync(() => post(() => engineFrame({ _tag: "End" }))), Deferred.await(ended));
    yield* Effect.addFinalizer(() => cleanEnd.pipe(Effect.interruptible, Effect.timeoutOption(Duration.millis(limits.cleanEndMillis)), Effect.andThen(remote.retire), Effect.andThen(remote.lose)));
    return { pid: worker.pid, end: Deferred.await(ended), connection, isFull: remote.isFull, retire: remote.retire };
  });

export const startWorker = (options: WorkerOptions): Effect.Effect<RunningWorker, Incompatible | WorkerFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    return yield* Effect.onError(Scope.provide(started(options), scope), (cause) => Scope.close(scope, Exit.failCause(cause)));
  });
