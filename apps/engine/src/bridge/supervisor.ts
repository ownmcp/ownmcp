import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { SiteAnswer } from "@ownmcp.dev/bridge-sdk";
import type { LoginAttemptId } from "@ownmcp.dev/bridge-sdk/attempt";
import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { Binding } from "@ownmcp.dev/bridge-sdk/identity";
import type { StateMigration } from "@ownmcp.dev/bridge-sdk/state-format";
import { Data, Deferred, Duration, Effect, Exit, Queue, Result, Scope, Semaphore } from "effect";
import type { RunningSignIn, SourceEnd } from "../sign-in-steps.ts";
import { codeOf, onDisk, removedOnceFree } from "./generation.ts";
import { type Intake, IntakeRefused } from "./intake-commit.ts";
import { limits as standard, type WorkerLimits } from "./limits.ts";
import { type BridgeOptions, type Incompatible, type Library, loadLibrary } from "./loader.ts";
import { placementsOf } from "./lock.ts";
import { type BridgeCalls, type Health, makeRemote, type Parcel, type Remote, type Sent } from "./remote.ts";
import { memoryKeeper, type SessionKeeper } from "./session.ts";
import { makeOffers } from "./signing.ts";
import { engineFrame, type Folders, type FromEngine, FromWorker, makeDecoder, type Purpose, type ServiceFailure, type WorkerFault, workerMode } from "./wire.ts";
import { startProcess, type WorkerProcess } from "./worker-process.ts";

export type WorkerEnd = "ended" | "not started" | "too late" | "exited" | "intake" | WorkerFault;

export class WorkerFailed extends Data.TaggedError("WorkerFailed")<{ readonly reason: WorkerEnd }> {}

export type ProcessOptions = {
  readonly library: BridgeOptions;
  readonly id: string;
  readonly development?: string;
  readonly workingFolders: string;
  readonly program?: { readonly executable: string; readonly args: readonly string[] };
  readonly limits?: Partial<WorkerLimits>;
};

type AccountOptions = ProcessOptions & { readonly binding: Binding; readonly folders: Folders; readonly site?: SiteAddress; readonly keeper: SessionKeeper; readonly steps?: ReadonlyArray<StateMigration> };

export type WorkerOptions = AccountOptions & { readonly intake: Intake; readonly hears?: (health: Health) => void };

export type SignInOptions = AccountOptions & { readonly attempt: LoginAttemptId };

export type SiteCheckOptions = ProcessOptions & { readonly assets: string };

export class SiteUnchecked extends Data.TaggedError("SiteUnchecked")<ServiceFailure> {}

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

const startFrames = function* ({ library: { lock, target }, id, development }: ProcessOptions, purpose: Purpose, { root, wasm }: Library) {
  yield engineFrame({
    _tag: "Start",
    id,
    root,
    placements: development === undefined ? (placementsOf(lock, id, target) ?? []).map((placement) => placement.path) : [],
    purpose,
    ...(development === undefined ? {} : { isDevelopment: true as const }),
    wasm: wasm.map(({ placement, member, bytes }) => ({ placement, member, size: bytes.length })),
  });
  const { pieceBytes } = standard;
  for (const { bytes } of wasm) for (let from = 0; from < bytes.length; from += pieceBytes) yield engineFrame({ _tag: "Piece", bytes: bytes.subarray(from, from + pieceBytes) });
};

type Heard = Exclude<FromWorker, Sent | { readonly _tag: "Ended" | "Failed" }>;

type Talk = { readonly hear: (frame: Heard) => Effect.Effect<WorkerEnd | undefined>; readonly isSettled: () => boolean };

const heardTags: ReadonlySet<FromWorker["_tag"]> = new Set<Heard["_tag"]>(["Ready", "Offer", "Withdrawn", "Proven", "Unproven", "Site"]);

const isSent = (frame: Sent | Heard): frame is Sent => !heardTags.has(frame._tag);

const noIntake = Effect.fail(new IntakeRefused({ reason: "replaced" }));

const nothingTaken: Intake = { begins: noIntake, takes: () => noIntake, asks: () => noIntake, answers: () => noIntake, shows: () => noIntake, neverConnected: Effect.void, posts: () => noIntake, found: () => noIntake, settles: () => noIntake, lapses: noIntake };

const unreadEnds: ReadonlySet<WorkerEnd> = new Set<WorkerEnd>(["broken frame", "session"]);

const endOf = (worker: WorkerProcess, isEnding: () => boolean, { hear, isSettled }: Talk, receive: (frame: Sent) => Effect.Effect<void>): Effect.Effect<WorkerEnd> =>
  Effect.gen(function* () {
    const { push, end } = makeDecoder(FromWorker);
    for (;;) {
      const chunk = yield* worker.read;
      const frames = chunk === undefined ? Result.map(end(), () => []) : push(chunk);
      if (Result.isFailure(frames)) return "broken frame";
      for (const frame of frames.success) {
        if (frame._tag === "Failed") return frame.reason;
        if (frame._tag === "Ended") return isSettled() || isEnding() ? "ended" : "broken frame";
        if (isSent(frame)) yield* receive(frame);
        else {
          const last = yield* hear(frame);
          if (last !== undefined) return last;
        }
      }
      if (chunk === undefined) return "exited";
    }
  });

const exitOf = ({ exited, kill }: WorkerProcess): Effect.Effect<WorkerEnd> => exited.pipe(Effect.andThen(kill), Effect.andThen(Effect.sleep(Duration.millis(standard.drainMillis))), Effect.as("exited"));

const notStarted = (name: string, reason: string) => Effect.logInfo(`${name} did not start: ${reason}`);

type Line = { readonly post: (parcel: Parcel) => void; readonly remote: Remote; readonly told: (fact: string) => Effect.Effect<void> };

type Work = Pick<WorkerOptions, "keeper" | "steps" | "hears" | "intake"> & { readonly name: string; readonly purpose: Purpose; readonly settlesWithin: number };

const started = <T extends Talk>(options: ProcessOptions, limits: WorkerLimits, { name, purpose, settlesWithin, keeper, steps = [], hears = () => undefined, intake }: Work, talkOver: (line: Line) => T) =>
  Effect.gen(function* () {
    const told = (fact: string) => Effect.logInfo(`${name} ${fact}`);
    let hasStarted = false;
    let isReceiving = false;
    const ended = yield* Effect.acquireRelease(Deferred.make<WorkerEnd>(), (end) =>
      Effect.gen(function* () {
        if (!isReceiving) yield* intake.neverConnected;
        yield* Deferred.succeed(end, "exited");
        if (hasStarted) yield* told(`ended: ${yield* Deferred.await(end)}`);
      }),
    );
    const { library, worker } = yield* Effect.gen(function* () {
      const locked = options.development === undefined ? yield* loadLibrary(options.library, options.id) : { root: options.development, wasm: [] };
      const directory = yield* emptyFolder(options.workingFolders);
      const library: Library = locked ?? { root: directory, wasm: [] };
      const worker = yield* Effect.mapError(startProcess({ ...(options.program ?? ownProgram()), directory, hardEndMillis: limits.hardEndMillis }), () => failed("not started"));
      return { library, worker };
    }).pipe(Effect.tapError(({ reason }) => notStarted(name, reason)));
    hasStarted = true;
    yield* told("started");
    const outbox = yield* Queue.unbounded<Parcel>();
    const post = (parcel: Parcel) => void Queue.offerUnsafe(outbox, parcel);
    let isEnding = false;
    const broken = yield* Deferred.make<WorkerEnd>();
    const remote = yield* makeRemote({ platform: options.id, keeper, steps, hears, intake }, post, Effect.asVoid(Deferred.succeed(broken, "session")), Effect.asVoid(Deferred.succeed(broken, "intake")));
    const talk = talkOver({ post, remote, told });
    let hasConnected = true;
    const receiving = Effect.tap(endOf(worker, () => isEnding, talk, remote.receive), (end) => Effect.sync(() => void (hasConnected = talk.isSettled() || unreadEnds.has(end))));
    const tooLate = Effect.sleep(Duration.millis(settlesWithin)).pipe(Effect.andThen(Effect.suspend(() => (isEnding || talk.isSettled() ? Effect.never : Effect.succeed<WorkerEnd>("too late")))));
    isReceiving = true;
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        const end = yield* Effect.raceAllFirst([receiving, exitOf(worker), Deferred.await(broken), tooLate]);
        yield* worker.kill;
        yield* worker.exited;
        yield* remote.lose;
        if (!hasConnected) yield* intake.neverConnected;
        yield* Deferred.succeed(ended, end);
      }),
    );
    const writing = Effect.gen(function* () {
      yield* Effect.forEach(startFrames(options, purpose, library), worker.write, { discard: true });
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
    return { pid: worker.pid, end: Deferred.await(ended), isOver: () => Deferred.isDoneUnsafe(ended), stop: (end: WorkerEnd) => Effect.asVoid(Deferred.succeed(broken, end)), remote, talk };
  });

const inOwnScope = <A, E, R>(starting: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    return yield* Effect.onError(Scope.provide(starting, scope), (cause) => Scope.close(scope, Exit.failCause(cause)));
  });

const limitsOf = (options: ProcessOptions): WorkerLimits => ({ ...standard, ...options.limits });

const serves = ({ binding, folders, site, steps = [] }: AccountOptions, { lockMillis }: WorkerLimits) => ({ binding, folders, ...(site === undefined ? {} : { site }), steps, lockMillis });

export const startWorker = (options: WorkerOptions): Effect.Effect<RunningWorker, Incompatible | WorkerFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const limits = limitsOf(options);
    const ready = Deferred.makeUnsafe<BridgeCalls>();
    const { intake } = options;
    const name = `bridge worker of account ${options.binding.account}`;
    const checkpoints = yield* Effect.mapError(intake.begins, () => failed("intake")).pipe(Effect.tapError(({ reason }) => notStarted(name, reason)));
    const work = { ...options, name, purpose: { _tag: "Connect" as const, ...serves(options, limits), checkpoints }, settlesWithin: limits.readyMillis };
    const { pid, end, remote } = yield* inOwnScope(
      started(options, limits, work, ({ remote: { connectionOf }, told }) => ({
        isSettled: () => Deferred.isDoneUnsafe(ready),
        hear: (frame) => {
          if (frame._tag !== "Ready" || Deferred.isDoneUnsafe(ready)) return Effect.succeed("broken frame");
          return told("is ready").pipe(Effect.andThen(Deferred.succeed(ready, connectionOf(frame.offers))), Effect.as(undefined));
        },
      })),
    );
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(Duration.millis(limits.lapseMillis)), Effect.exit(intake.lapses))));
    return { pid, end, ready: Effect.raceFirst(Deferred.await(ready), Effect.flatMap(end, (reason) => Effect.fail(failed(reason)))), isFull: remote.isFull, retire: remote.retire };
  });

const stopped: SourceEnd = { _tag: "Stopped" };

export const startSignIn = (options: SignInOptions): Effect.Effect<RunningSignIn, never, Scope.Scope> =>
  Effect.gen(function* () {
    const limits = limitsOf(options);
    const offers = makeOffers();
    let proof: SourceEnd | undefined;
    const work = { intake: nothingTaken, keeper: options.keeper, steps: options.steps ?? [], name: `sign-in worker of account ${options.binding.account}`, purpose: { _tag: "SignIn" as const, ...serves(options, limits), attempt: options.attempt }, settlesWithin: limits.readyMillis + standard.cleanEndMillis };
    const { end, isOver, remote, talk } = yield* inOwnScope(
      started(options, limits, work, ({ post }) => ({
        post,
        isSettled: offers.hasOffered,
        hear: (frame) => Effect.sync(() => {
          if (frame._tag === "Offer" || frame._tag === "Withdrawn") return offers.hear(frame) ? undefined : "broken frame";
          if (frame._tag === "Proven") proof = { _tag: "Proven", identity: frame.identity };
          else if (frame._tag === "Unproven") proof = frame.failure;
          else return "broken frame";
          return "ended";
        }),
      })),
    );
    const over = Effect.map(Effect.andThen(end, remote.drained), () => proof ?? stopped);
    const sent = (offer: number, message: FromEngine) =>
      Effect.suspend(() => {
        if (isOver() || !offers.isOpen(offer)) return Effect.void;
        const written = Deferred.makeUnsafe<void>();
        talk.post(() => engineFrame(message));
        talk.post(() => void Deferred.doneUnsafe(written, Effect.void));
        return Effect.raceFirst(Deferred.await(written), Effect.asVoid(end));
      });
    return {
      next: (handled) => Effect.suspend(() => (isOver() ? over : Effect.raceFirst(over, offers.after(handled)))),
      answer: (offer, answer) => sent(offer, { _tag: "Answered", offer, answer }),
      over: (offer, cause) => sent(offer, { _tag: "WaitOver", offer, cause }),
    } satisfies RunningSignIn;
  }).pipe(Effect.catch(() => Effect.succeed<RunningSignIn>({ next: () => Effect.succeed(stopped), answer: () => Effect.void, over: () => Effect.void })));

export type RunningSiteCheck = { readonly ask: (site: SiteAddress) => Effect.Effect<SiteAnswer, SiteUnchecked | WorkerFailed> };

export const startSiteCheck = (options: SiteCheckOptions): Effect.Effect<RunningSiteCheck, Incompatible | WorkerFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const limits = limitsOf(options);
    let waiting: Deferred.Deferred<SiteAnswer, SiteUnchecked> | undefined;
    let hasAnswered = false;
    const oneAtATime = yield* Semaphore.make(1);
    const work = { intake: nothingTaken, keeper: memoryKeeper().keeper, name: `site check of ${options.id}`, purpose: { _tag: "CheckSites" as const, assets: options.assets }, settlesWithin: limits.siteMillis };
    const { end, stop, talk } = yield* inOwnScope(
      started(options, limits, work, ({ post }) => ({
        post,
        isSettled: () => hasAnswered,
        hear: (frame) => Effect.sync(() => {
          if (frame._tag !== "Site" || waiting === undefined) return "broken frame";
          const { outcome } = frame;
          const asked = waiting;
          waiting = undefined;
          hasAnswered = true;
          Deferred.doneUnsafe(asked, outcome._tag === "Unanswered" ? Effect.fail(new SiteUnchecked(outcome)) : Effect.succeed(outcome));
          return undefined;
        }),
      })),
    );
    const over = Effect.flatMap(end, (reason) => Effect.fail(failed(reason)));
    return {
      ask: (site) =>
        Effect.suspend(() => {
          const answer = (waiting = Deferred.makeUnsafe<SiteAnswer, SiteUnchecked>());
          talk.post(() => engineFrame({ _tag: "CheckSite", site }));
          const tooLate = Effect.andThen(Effect.sleep(Duration.millis(limits.siteMillis)), Effect.andThen(stop("too late"), over));
          return Effect.onInterrupt(Effect.raceAllFirst([over, Deferred.await(answer), tooLate]), () => stop("ended"));
        }).pipe(oneAtATime.withPermit),
    };
  });
