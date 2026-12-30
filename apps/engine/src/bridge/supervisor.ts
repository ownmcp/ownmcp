import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { Binding } from "@ownmcp.dev/bridge-sdk/identity";
import type { StateMigration } from "@ownmcp.dev/bridge-sdk/state-format";
import { Data, Deferred, Duration, Effect, Exit, Queue, Result, Scope } from "effect";
import { codeOf, onDisk, removedOnceFree } from "./generation.ts";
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
  readonly steps?: ReadonlyArray<StateMigration>;
  readonly hears?: (health: Health) => void;
  readonly takes?: (news: BridgeNews) => Effect.Effect<void>;
  readonly program?: { readonly executable: string; readonly args: readonly string[] };
  readonly limits?: Partial<WorkerLimits>;
};

export type RunningWorker = { readonly pid: number; readonly end: Effect.Effect<WorkerEnd>; readonly ready: Effect.Effect<BridgeCalls, WorkerFailed>; readonly isFull: () => boolean; readonly retire: Effect.Effect<void> };

const sourceEntry = path.join(import.meta.dir, "../main.ts");

const ownProgram = () => ({ executable: process.execPath, args: existsSync(sourceEntry) ? ["--no-install", sourceEntry, workerMode] : [workerMode] });

const failed = (reason: WorkerEnd) => new WorkerFailed({ reason });

const inUse = new Set<string>();

const cleared = (folder: string) => Effect.catch(removedOnceFree(folder), ({ cause }) => Effect.logWarning(`the working folder of an ended bridge worker stays: ${codeOf(cause)}`));

const emptyFolder = (parent: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      yield* onDisk(() => fs.mkdir(parent, { recursive: true, mode: 0o700 }));
      const found = (yield* onDisk(() => fs.readdir(parent))).map((name) => path.join(parent, name));
      yield* Effect.forEach(found.filter((folder) => !inUse.has(folder)), cleared, { concurrency: "unbounded", discard: true });
      const folder = path.join(parent, `${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
      inUse.add(folder);
      yield* Effect.onError(onDisk(() => fs.mkdir(folder, { mode: 0o700 })), () => Effect.sync(() => inUse.delete(folder)));
      return folder;
    }).pipe(Effect.mapError(() => failed("not started"))),
    (folder) => Effect.andThen(cleared(folder), Effect.sync(() => inUse.delete(folder))),
  );

const startFrames = function* ({ library: { lock, target }, id, binding, folders, site, development, steps = [] }: WorkerOptions, { root, wasm }: Library, { lockMillis }: WorkerLimits) {
  yield engineFrame({
    _tag: "Start",
    id,
    root,
    placements: development === undefined ? placementsOf(lock, id, target).map((placement) => placement.path) : [],
    binding,
    folders,
    ...(site === undefined ? {} : { site }),
    ...(development === undefined ? {} : { isDevelopment: true as const }),
    steps,
    lockMillis,
    wasm: wasm.map(({ placement, member, bytes }) => ({ placement, member, size: bytes.length })),
  });
  const { pieceBytes } = standard;
  for (const { bytes } of wasm) for (let from = 0; from < bytes.length; from += pieceBytes) yield engineFrame({ _tag: "Piece", bytes: bytes.subarray(from, from + pieceBytes) });
};

const endOf = (worker: WorkerProcess, isEnding: () => boolean, ready: (frame: Extract<FromWorker, { readonly _tag: "Ready" }>) => Effect.Effect<void>, receive: (frame: Sent) => Effect.Effect<void>): Effect.Effect<WorkerEnd> =>
  Effect.gen(function* () {
    const { push, end } = makeDecoder(FromWorker);
    for (let isReady = false; ; ) {
      const chunk = yield* worker.read;
      const frames = chunk === undefined ? Result.map(end(), () => []) : push(chunk);
      if (Result.isFailure(frames)) return "broken frame";
      for (const frame of frames.success) {
        if (frame._tag === "Failed") return frame.reason;
        if (frame._tag === "Ended") return isReady || isEnding() ? "ended" : "broken frame";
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
    const { keeper, steps = [], hears = () => undefined, takes = () => Effect.void } = options;
    const told = (fact: string) => Effect.logInfo(`bridge worker of account ${options.binding.account} ${fact}`);
    let hasStarted = false;
    const ready = yield* Deferred.make<BridgeCalls, WorkerFailed>();
    const ended = yield* Effect.acquireRelease(Deferred.make<WorkerEnd>(), (end) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(end, "exited");
        yield* Deferred.fail(ready, failed("exited"));
        if (hasStarted) yield* told(`ended: ${yield* Deferred.await(end)}`);
      }),
    );
    const { library, worker } = yield* Effect.gen(function* () {
      const library: Library = options.development === undefined ? yield* loadLibrary(options.library, options.id) : { root: options.development, wasm: [] };
      const directory = yield* emptyFolder(options.workingFolders);
      const worker = yield* Effect.mapError(startProcess({ ...(options.program ?? ownProgram()), directory, hardEndMillis: limits.hardEndMillis }), () => failed("not started"));
      return { library, worker };
    }).pipe(Effect.tapError(({ reason }) => told(`did not start: ${reason}`)));
    hasStarted = true;
    yield* told("started");
    const outbox = yield* Queue.unbounded<Parcel>();
    const post = (parcel: Parcel) => void Queue.offerUnsafe(outbox, parcel);
    let isEnding = false;
    const broken = yield* Deferred.make<WorkerEnd>();
    const remote = yield* makeRemote({ platform: options.id, keeper, steps, hears, takes }, post, Effect.asVoid(Deferred.succeed(broken, "session")));
    const receiving = endOf(worker, () => isEnding, ({ offers }) => Effect.andThen(told("is ready"), Effect.asVoid(Deferred.succeed(ready, remote.connectionOf(offers)))), remote.receive);
    const tooLate = Effect.sleep(Duration.millis(limits.readyMillis)).pipe(Effect.andThen(Effect.suspend(() => (isEnding || Deferred.isDoneUnsafe(ready) ? Effect.never : Effect.succeed<WorkerEnd>("too late")))));
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        const end = yield* Effect.raceAllFirst([receiving, exitOf(worker), Deferred.await(broken), tooLate]);
        yield* worker.kill;
        yield* worker.exited;
        yield* remote.lose;
        yield* Deferred.succeed(ended, end);
        yield* Deferred.fail(ready, failed(end));
      }),
    );
    const writing = Effect.gen(function* () {
      yield* Effect.forEach(startFrames(options, library, limits), worker.write, { discard: true });
      for (;;) {
        const bytes = (yield* Queue.take(outbox))();
        if (bytes !== undefined) yield* worker.write(bytes);
      }
    });
    yield* Effect.forkScoped(Effect.catchDefect(Effect.ignore(writing), () => Deferred.succeed(broken, "broken frame")));
    const cleanEnd = Effect.sync(() => {
      isEnding = true;
      post(() => engineFrame({ _tag: "End" }));
    }).pipe(Effect.andThen(remote.refuse), Effect.andThen(Deferred.await(ended)), Effect.andThen(remote.drained));
    yield* Effect.addFinalizer(() => cleanEnd.pipe(Effect.interruptible, Effect.timeoutOption(Duration.millis(limits.cleanEndMillis)), Effect.andThen(remote.retire), Effect.andThen(remote.lose)));
    return { pid: worker.pid, end: Deferred.await(ended), ready: Deferred.await(ready), isFull: remote.isFull, retire: remote.retire };
  });

export const startWorker = (options: WorkerOptions): Effect.Effect<RunningWorker, Incompatible | WorkerFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    return yield* Effect.onError(Scope.provide(started(options), scope), (cause) => Scope.close(scope, Exit.failCause(cause)));
  });
