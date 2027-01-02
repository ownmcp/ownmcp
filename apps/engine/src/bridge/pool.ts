import type { LoginAttemptId } from "@ownmcp.dev/bridge-sdk/attempt";
import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { Binding, RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { type Cooldown, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Clock, DateTime, Deferred, Duration, Effect, Exit, Fiber, Latch, Option, Result, Scope, Semaphore } from "effect";
import { HeldRetry } from "../account-data.ts";
import { FolderKept } from "../dispatch.ts";
import { leaveWithin } from "../running-calls.ts";
import type { RunningSignIn } from "../sign-in-steps.ts";
import { isAdmitted } from "./admitted.ts";
import { removedOnceFree } from "./generation.ts";
import type { Intake } from "./intake-commit.ts";
import { limits as standard } from "./limits.ts";
import type { BridgeCalls, Health } from "./remote.ts";
import type { SessionKeeper } from "./session.ts";
import { type RunningSiteCheck, type RunningWorker, startSignIn, startSiteCheck, startWorker, type WorkerEnd, WorkerFailed, type WorkerOptions } from "./supervisor.ts";
import type { Folders } from "./wire.ts";

export type BridgeAccount = { readonly bridge: string; readonly route: RouteId; readonly folders: Folders; readonly keeper: SessionKeeper; readonly intake: Intake; readonly isStanding?: boolean; readonly isPaused?: boolean; readonly site?: SiteAddress; readonly development?: string };

export type PoolOptions = Pick<WorkerOptions, "library" | "workingFolders" | "program" | "limits"> & {
  readonly accountOf: (account: string) => Effect.Effect<BridgeAccount | undefined>;
  readonly admits?: (bridge: string) => boolean;
  readonly isStopped?: (bridge: string) => boolean;
  readonly isDevelopment?: boolean;
  readonly restartMillis?: number;
};

type Slot = {
  readonly scope: Scope.Closeable;
  readonly ready: Deferred.Deferred<BridgeCalls, SessionUnavailable>;
  readonly quiet: Latch.Latch;
  readonly over: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
  bridge: string | undefined;
  waiting: number;
  calls: number;
  worker: RunningWorker | undefined;
  life: Fiber.Fiber<void> | undefined;
  isReplaced: boolean;
  restsLater: boolean;
};

type Leaving = { readonly over: Latch.Latch; readonly slot: Slot | undefined; isFinal: boolean };

type Visit = { readonly mayRun: () => boolean; readonly over: Latch.Latch; readonly turn: Semaphore.Semaphore; readonly scope: Scope.Closeable };

type Held = { generation: number; starts: ReadonlyArray<number>; health: Health; slot: Slot | undefined; leaving: Leaving | undefined; signIn: Visit | undefined; retirements: number; deletions: number; restart: Fiber.Fiber<void> | undefined; looksAgain: boolean; lapse: Latch.Latch | undefined };

type Reason = Pick<Health, "state" | "symptom">;

type Verdict = "restart" | "paused" | Health["state"] | Reason;

const verdictOf = (end: WorkerEnd): Verdict => {
  if (end === "signed out") return "signed_out";
  if (end === "session format") return { state: "incompatible", symptom: "session_format_change_failed" };
  return end === "unknown bridge" || end === "other library" ? "incompatible" : "restart";
};

const isLocked = (verdict: Verdict) => typeof verdict === "object" && verdict.state === "locked";

const stateOf = (found: Health["state"] | Reason, until?: number): Health => ({ _tag: "Health", ...(typeof found === "string" ? { state: found } : found), ...(until === undefined ? {} : { until: DateTime.makeUnsafe(until) }) });

export const makePool = ({ accountOf, admits = isAdmitted, isStopped = () => false, isDevelopment = false, restartMillis = standard.restartMillis, ...options }: PoolOptions) =>
  Effect.gen(function* () {
    const accounts = new Map<string, Held>();
    const underWay = new Set<Fiber.Fiber<unknown, unknown>>();
    const finished = <A, E>(work: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.flatMap(Effect.forkDetach(work, { startImmediately: true }), (fiber) => {
        underWay.add(fiber);
        fiber.addObserver(() => void underWay.delete(fiber));
        return Fiber.join(fiber);
      });
    const allFinished: Effect.Effect<void> = Effect.suspend(() => (underWay.size === 0 ? Effect.void : Effect.andThen(Fiber.awaitAll([...underWay]), allFinished)));
    yield* Effect.addFinalizer(() => allFinished);
    const lifetime = yield* Scope.fork(yield* Effect.scope, "parallel");
    const lookAgain = yield* HeldRetry;
    const siteChecks = new Set<Visit>();
    const leftWithin = Duration.millis(options.limits?.readyMillis ?? standard.readyMillis);
    let isStopping = false;

    const heldOf = (account: string): Held => {
      const held = accounts.get(account) ?? { generation: 0, starts: [], health: stateOf("disconnected"), slot: undefined, leaving: undefined, signIn: undefined, retirements: 0, deletions: 0, restart: undefined, looksAgain: false, lapse: undefined };
      accounts.set(account, held);
      return held;
    };

    const unavailable = (account: string) => new SessionUnavailable({ account });

    const recent = ({ starts }: Held, now: number) => starts.filter((start) => start > now - standard.startsWithinMillis);

    const waitAfter = (held: Held, verdict: Verdict): Effect.Effect<number | undefined> =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        if (isStopping || held.leaving !== undefined) return undefined;
        const count = recent(held, now).length;
        const wait = verdict === "restart" && count < standard.startsAtOnce ? restartMillis * 2 ** Math.max(0, count - 1) : undefined;
        held.health = stateOf(verdict === "restart" || verdict === "paused" ? "disconnected" : verdict, wait === undefined ? undefined : now + wait);
        return wait;
      });

    const ended = (account: string, held: Held, verdict: Verdict): Effect.Effect<void> =>
      Effect.gen(function* () {
        const wait = yield* waitAfter(held, verdict);
        if (held.leaving !== undefined) return;
        held.slot = undefined;
        if (verdict === "paused") yield* standsAgain(account);
        if (isLocked(verdict)) yield* standsOnceUnlocked(account, held);
        if (wait === undefined) return;
        held.restart = yield* Effect.forkIn(
          Effect.andThen(
            Effect.sleep(Duration.millis(wait)),
            Effect.suspend(() => {
              if (held.leaving !== undefined) return Effect.void;
              held.restart = undefined;
              return Effect.ignore(begun(account, held));
            }),
          ),
          lifetime,
        );
      });

    const standsOnceUnlocked = (account: string, held: Held): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (held.looksAgain) return Effect.void;
        held.looksAgain = true;
        const again = Effect.suspend(() => {
          held.looksAgain = false;
          return stand(account);
        });
        return Effect.asVoid(Effect.forkIn(Effect.andThen(Effect.sleep(lookAgain), again), lifetime));
      });

    const isOffered = (bridge: string, development?: string) => (development === undefined ? admits(bridge) : isDevelopment);

    const closed = (slot: Slot) => Effect.uninterruptible(Effect.andThen(Scope.close(slot.scope, Exit.void), Deferred.await(slot.closed)));

    const running = (account: string, held: Held, slot: Slot): Effect.Effect<Verdict> =>
      Effect.gen(function* () {
        const plan = yield* accountOf(account);
        if (plan === undefined) return "disconnected";
        if (plan.isPaused === true) return "paused";
        const { bridge: id, folders, keeper, intake, site, development } = plan;
        slot.bridge = id;
        if (!isOffered(id, development)) return "incompatible";
        if (isStopped(id)) return "disconnected";
        const session = yield* Effect.result(Scope.provide(keeper.opened, slot.scope));
        if (Result.isFailure(session)) return session.failure.health;
        if (held.lapse !== undefined) yield* held.lapse.await;
        const now = yield* Clock.currentTimeMillis;
        held.starts = [...recent(held, now), now];
        held.generation += 1;
        const binding: Binding = { account, route: plan.route, generation: held.generation };
        let hasReported = false;
        const hears = (health: Health) => {
          hasReported = true;
          held.health = health;
        };
        held.health = stateOf("disconnected");
        const start = startWorker({ ...options, id, binding, folders, keeper, intake, steps: session.success, ...(site === undefined ? {} : { site }), ...(development === undefined ? {} : { development }), hears });
        const worker = yield* Effect.result(Scope.provide(start, slot.scope));
        if (Result.isFailure(worker)) return worker.failure instanceof WorkerFailed ? verdictOf(worker.failure.reason) : "incompatible";
        slot.worker = worker.success;
        const connection = yield* Effect.result(worker.success.ready);
        if (Result.isFailure(connection)) return verdictOf(connection.failure.reason);
        if (!hasReported) held.health = stateOf("ready");
        yield* Deferred.succeed(slot.ready, connection.success);
        return verdictOf(yield* worker.success.end);
      });

    const begun = (account: string, held: Held): Effect.Effect<Slot, SessionUnavailable> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (isStopping || held.signIn !== undefined || (held.slot !== undefined && Deferred.isDoneUnsafe(held.slot.over))) return yield* unavailable(account);
        if (held.slot !== undefined) return held.slot;
        if (recent(held, now).length >= standard.startsAtOnce) return yield* unavailable(account);
        const slot: Slot = { scope: Scope.forkUnsafe(lifetime), ready: Deferred.makeUnsafe(), quiet: Latch.makeUnsafe(true), over: Deferred.makeUnsafe(), closed: Deferred.makeUnsafe(), bridge: undefined, waiting: 0, calls: 0, worker: undefined, life: undefined, isReplaced: false, restsLater: false };
        held.slot = slot;
        yield* Scope.addFinalizer(slot.scope, Deferred.succeed(slot.closed, undefined));
        const life = running(account, held, slot).pipe(
          Effect.catchDefect(() => Effect.succeed<Verdict>("disconnected")),
          Effect.tap((verdict) => waitAfter(held, verdict)),
          Effect.ensuring(Deferred.succeed(slot.over, undefined)),
          Effect.tap(() => closed(slot)),
          Effect.flatMap((verdict) => ended(account, held, verdict)),
          Effect.ensuring(Deferred.fail(slot.ready, unavailable(account))),
        );
        slot.life = yield* Effect.forkIn(life, lifetime, { startImmediately: true });
        return slot;
      });

    const stand = (account: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const plan = yield* accountOf(account);
        const held = heldOf(account);
        if (plan?.isStanding !== true || plan.isPaused === true || held.slot !== undefined || held.restart !== undefined || held.leaving !== undefined) return;
        const { ready } = yield* begun(account, held);
        yield* Deferred.await(ready);
      }).pipe(Effect.scoped, Effect.ignore);

    const lapsed = (account: string): Effect.Effect<void> =>
      Effect.flatMap(accountOf(account), (plan) => {
        if (plan === undefined) return Effect.void;
        const held = heldOf(account);
        if (held.slot !== undefined || held.leaving !== undefined) return Effect.void;
        const lapse = Latch.makeUnsafe();
        held.lapse = lapse;
        const over = Effect.sync(() => {
          held.lapse = undefined;
          lapse.openUnsafe();
        });
        return Effect.asVoid(Effect.exit(Effect.ensuring(plan.intake.lapses, over)));
      });

    const standsAgain = (account: string) => Effect.asVoid(Effect.forkIn(stand(account), lifetime, { startImmediately: true }));

    const slotOf = (account: string): Effect.Effect<Slot, SessionUnavailable> =>
      Effect.suspend(() => {
        const held = heldOf(account);
        const { leaving } = held;
        if (leaving === undefined) return held.restart === undefined ? begun(account, held) : Effect.fail(unavailable(account));
        if (held.signIn !== undefined) return Effect.fail(unavailable(account));
        return Effect.flatMap(Effect.timeoutOption(leaving.over.await, leftWithin), (over) => (Option.isNone(over) || leaving.isFinal ? Effect.fail(unavailable(account)) : slotOf(account)));
      });

    const counted = (enter: () => void, leave: () => void) => Effect.acquireRelease(Effect.sync(enter), () => Effect.sync(leave));

    const entered = (account: string): Effect.Effect<BridgeCalls, SessionUnavailable, Scope.Scope> =>
      Effect.gen(function* () {
        const slot = yield* slotOf(account);
        const inUse = (enter: () => void, leave: () => void) => Effect.acquireRelease(Effect.sync(enter), () => Effect.andThen(Effect.sync(leave), restsOnceFree(account, slot)));
        const connection = yield* Effect.scoped(Effect.andThen(inUse(() => (slot.waiting += 1), () => (slot.waiting -= 1)), Effect.exit(Deferred.await(slot.ready))));
        if (slot.isReplaced && !isStopping) return yield* entered(account);
        const calls = yield* connection;
        if (slot.bridge !== undefined && isStopped(slot.bridge)) return yield* unavailable(account);
        yield* inUse(
          () => {
            slot.calls += 1;
            slot.quiet.closeUnsafe();
          },
          () => {
            slot.calls -= 1;
            if (slot.calls === 0) slot.quiet.openUnsafe();
          },
        );
        return calls;
      });

    const left = <E = never>(account: string, isFinal: boolean, within?: Duration.Duration, last: Effect.Effect<void, E> = Effect.void): Effect.Effect<void, E> =>
      Effect.suspend(() => {
        const held = heldOf(account);
        const { slot, restart } = held;
        if (held.leaving !== undefined) return Effect.andThen(held.leaving.over.await, left(account, isFinal, within, last));
        const leaving: Leaving = { over: Latch.makeUnsafe(), slot, isFinal };
        held.leaving = leaving;
        if (held.health.state === "disconnected") held.health = stateOf("disconnected");
        const steps = Effect.gen(function* () {
          if (restart !== undefined) yield* Fiber.interrupt(restart);
          held.restart = undefined;
          if (slot !== undefined) {
            if (within !== undefined) yield* Effect.timeoutOption(Effect.raceFirst(slot.quiet.await, Deferred.await(slot.over)), within);
            slot.isReplaced = !leaving.isFinal;
            if (slot.life !== undefined) yield* Fiber.interrupt(slot.life);
            yield* closed(slot);
            held.slot = undefined;
          }
          yield* last;
        });
        const done = Effect.sync(() => {
          held.starts = [];
          held.health = stateOf("disconnected");
          held.leaving = undefined;
          leaving.over.openUnsafe();
        }).pipe(Effect.andThen(Effect.suspend(() => (leaving.isFinal ? Effect.void : standsAgain(account)))));
        return finished(Effect.ensuring(steps, done));
      });

    const isInUse = ({ waiting, calls }: Slot) => waiting + calls > 0;

    const rest = (account: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        const { slot, leaving, restart, starts } = heldOf(account);
        if (leaving !== undefined) return leaving.over.await;
        if (slot === undefined) return restart === undefined && starts.length === 0 ? Effect.void : left(account, false);
        slot.restsLater = isInUse(slot);
        return slot.restsLater ? Effect.void : left(account, false);
      });

    const restsOnceFree = (account: string, slot: Slot): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (!slot.restsLater || isInUse(slot)) return Effect.void;
        slot.restsLater = false;
        return Effect.asVoid(Effect.forkIn(Effect.flatMap(accountOf(account), (plan) => (plan?.isPaused === true ? rest(account) : Effect.void)), lifetime));
      });

    const retired = (slot: Slot | undefined) => (slot === undefined ? Effect.void : Effect.andThen(slot.worker?.retire ?? Effect.void, Deferred.succeed(slot.over, undefined)));

    const retire = (account: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        const held = heldOf(account);
        const { leaving, signIn: signingIn } = held;
        held.retirements += 1;
        const noSignIn = signingIn === undefined ? Effect.void : visitEnded(signingIn);
        if (leaving === undefined) return retired(held.slot).pipe(Effect.andThen(noSignIn), Effect.andThen(left(account, true)));
        leaving.isFinal = true;
        return retired(leaving.slot).pipe(Effect.andThen(noSignIn), Effect.andThen(leaving.over.await));
      });

    const renewed = (account: string, within: Duration.Duration): Effect.Effect<void> => Effect.suspend(() => heldOf(account).leaving?.over.await ?? left(account, false, within));

    const away = <A, E>(account: string, work: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.suspend(() => {
        const answer = Deferred.makeUnsafe<A, E>();
        return Effect.andThen(left(account, false, leaveWithin, Effect.asVoid(Deferred.into(work, answer))), Deferred.await(answer));
      });

    const visitEnded = ({ turn, scope }: Visit) => turn.withPermit(Scope.close(scope, Exit.void));

    const visitOf = (scope: Scope.Scope, mayRun: () => boolean): Visit => ({ mayRun, over: Latch.makeUnsafe(), turn: Semaphore.makeUnsafe(1), scope: Scope.forkUnsafe(scope) });

    const signInOf = (account: string, mayRun: () => boolean): Effect.Effect<Visit, SessionUnavailable, Scope.Scope> =>
      Effect.suspend(() => {
        const held = heldOf(account);
        if (!mayRun()) return Effect.fail(unavailable(account));
        const taken = Effect.map(Effect.scope, (scope) => {
          if (held.signIn !== undefined) return { earlier: held.signIn };
          held.signIn = visitOf(scope, mayRun);
          return { mine: held.signIn };
        });
        const released = ({ mine }: { readonly mine?: Visit }) =>
          mine === undefined
            ? Effect.void
            : Effect.andThen(
                visitEnded(mine),
                Effect.sync(() => {
                  held.signIn = undefined;
                  mine.over.openUnsafe();
                }),
              ).pipe(Effect.andThen(standsAgain(account)));
        return Effect.flatMap(Effect.acquireRelease(taken, released), ({ mine, earlier }) => (mine === undefined ? Effect.andThen(earlier.over.await, signInOf(account, mayRun)) : Effect.as(left(account, false), mine)));
      });

    const signIn = (account: string, attempt: LoginAttemptId, { bridge: id, route, folders, keeper, site, development }: Omit<BridgeAccount, "intake">): Effect.Effect<RunningSignIn, SessionUnavailable, Scope.Scope> =>
      Effect.gen(function* () {
        const held = heldOf(account);
        const { retirements } = held;
        const mayRun = () => !isStopping && held.deletions === 0 && held.retirements === retirements && isOffered(id, development) && !isStopped(id);
        const { turn, scope } = yield* signInOf(account, mayRun);
        const starting = Effect.suspend((): Effect.Effect<RunningSignIn, SessionUnavailable, Scope.Scope> => {
          if (!mayRun()) return Effect.fail(unavailable(account));
          return Effect.flatMap(Effect.mapError(keeper.opened, () => unavailable(account)), (steps) => {
            held.generation += 1;
            const binding: Binding = { account, route, generation: held.generation };
            return startSignIn({ ...options, id, attempt, binding, folders, keeper, steps, ...(site === undefined ? {} : { site }), ...(development === undefined ? {} : { development }) });
          });
        });
        return yield* turn.withPermit(Scope.provide(starting, scope));
      });

    const checkSites = ({ bridge: id, assets, development }: { readonly bridge: string; readonly assets: string; readonly development?: string }): Effect.Effect<RunningSiteCheck, WorkerFailed, Scope.Scope> =>
      Effect.gen(function* () {
        const mayRun = () => !isStopping && isOffered(id, development) && !isStopped(id);
        const taken = Effect.map(Effect.scope, (scope) => {
          const mine = visitOf(scope, mayRun);
          siteChecks.add(mine);
          return mine;
        });
        const { turn, scope } = yield* Effect.acquireRelease(taken, (mine) => Effect.andThen(visitEnded(mine), Effect.sync(() => siteChecks.delete(mine))));
        const notStarted = () => new WorkerFailed({ reason: "not started" });
        const starting = Effect.suspend((): Effect.Effect<RunningSiteCheck, WorkerFailed, Scope.Scope> => {
          if (!mayRun()) return Effect.fail(notStarted());
          return Effect.catchTag(startSiteCheck({ ...options, id, assets, ...(development === undefined ? {} : { development }) }), "Incompatible", () => Effect.fail(notStarted()));
        });
        return yield* turn.withPermit(Scope.provide(starting, scope));
      });

    const stoppedEnded = Effect.suspend(() => {
      const visits = [...siteChecks, ...[...accounts.values()].flatMap(({ signIn: one }) => (one === undefined ? [] : [one]))];
      return Effect.forEach(visits.filter(({ mayRun }) => !mayRun()), visitEnded, { concurrency: "unbounded", discard: true });
    });

    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        isStopping = true;
        return Effect.all([stoppedEnded, Scope.close(lifetime, Exit.void)], { concurrency: "unbounded", discard: true });
      }),
    );

    return {
      connection: entered,
      health: (account: string) => Effect.sync(() => heldOf(account).health),
      busy: (account: string): Cooldown | undefined => {
        const slot = accounts.get(account)?.slot;
        const isFull = slot !== undefined && (slot.waiting + slot.calls >= standard.callsAtOnce || slot.worker?.isFull() === true);
        return isFull ? { until: Date.now() + standard.busyMillis, untilOrigin: "core" } : undefined;
      },
      signIn,
      checkSites,
      away,
      stand,
      lapsing: (accountsNow: Effect.Effect<ReadonlyArray<string>>): Effect.Effect<never> =>
        Effect.forever(Effect.andThen(Effect.flatMap(accountsNow, (all) => Effect.forEach(all, lapsed, { discard: true })), Effect.sleep(Duration.millis(options.limits?.idleLapseMillis ?? standard.idleLapseMillis)))),
      retire,
      rest,
      renew: (accountsToRenew: ReadonlyArray<string>, change: () => void = () => {}, within: Duration.Duration = leaveWithin) =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            change();
            return Effect.all([stoppedEnded, Effect.forEach(accountsToRenew, (account) => renewed(account, within), { discard: true, concurrency: "unbounded" })], { concurrency: "unbounded", discard: true });
          }),
        ),
      forget: (account: string) =>
        finished(
          Effect.gen(function* () {
            const plan = yield* accountOf(account);
            if (plan === undefined) return yield* unavailable(account);
            const { directory } = plan.folders;
            const held = heldOf(account);
            yield* counted(() => void (held.deletions += 1), () => void (held.deletions -= 1));
            yield* retire(account);
            yield* left(account, true, undefined, Effect.mapError(removedOnceFree(directory), () => new FolderKept({ account })));
          }).pipe(Effect.scoped),
        ),
    };
  });

export type BridgePool = Effect.Success<ReturnType<typeof makePool>>;
