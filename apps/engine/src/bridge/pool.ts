import fs from "node:fs/promises";
import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { Binding, RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { type Cooldown, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Clock, DateTime, Deferred, Duration, Effect, Exit, Fiber, Latch, Result, Scope } from "effect";
import { FolderKept } from "../dispatch.ts";
import { leaveWithin } from "../running-calls.ts";
import { isAdmitted } from "./admitted.ts";
import { limits as standard } from "./limits.ts";
import type { BridgeCalls, BridgeNews, Health } from "./remote.ts";
import type { SessionKeeper } from "./session.ts";
import { type RunningWorker, startWorker, type WorkerEnd, WorkerFailed, type WorkerOptions } from "./supervisor.ts";
import type { Folders } from "./wire.ts";

export type BridgeAccount = { readonly bridge: string; readonly route: RouteId; readonly folders: Folders; readonly keeper: SessionKeeper; readonly site?: SiteAddress; readonly development?: string };

export type PoolOptions = Pick<WorkerOptions, "library" | "workingFolders" | "program" | "limits"> & {
  readonly accountOf: (account: string) => Effect.Effect<BridgeAccount | undefined>;
  readonly admits?: (bridge: string) => boolean;
  readonly isStopped?: (bridge: string) => boolean;
  readonly isDevelopment?: boolean;
  readonly takes?: (binding: Binding, news: BridgeNews) => Effect.Effect<void>;
  readonly restartMillis?: number;
};

type Slot = { bridge: string | undefined; readonly scope: Scope.Closeable; readonly ready: Deferred.Deferred<RunningWorker, SessionUnavailable>; readonly quiet: Latch.Latch; calls: number; worker: RunningWorker | undefined; life: Fiber.Fiber<void> | undefined; isEnding: boolean };

type Held = { generation: number; starts: ReadonlyArray<number>; health: Health; slot: Slot | undefined; leaving: Latch.Latch | undefined; restart: Fiber.Fiber<void> | undefined };

type Verdict = "restart" | Health["state"];

const verdictOf = (end: WorkerEnd): Verdict => {
  if (end === "signed out") return "signed_out";
  return end === "unknown bridge" ? "incompatible" : "restart";
};

const stateOf = (state: Health["state"], until?: number): Health => ({ _tag: "Health", state, ...(until === undefined ? {} : { until: DateTime.makeUnsafe(until) }) });

export const makePool = ({ accountOf, admits = isAdmitted, isStopped = () => false, isDevelopment = false, takes = () => Effect.void, restartMillis = standard.restartMillis, ...options }: PoolOptions) =>
  Effect.gen(function* () {
    const lifetime = yield* Scope.fork(yield* Effect.scope, "parallel");
    const accounts = new Map<string, Held>();
    let isStopping = false;

    const heldOf = (account: string): Held => {
      const held = accounts.get(account) ?? { generation: 0, starts: [], health: stateOf("disconnected"), slot: undefined, leaving: undefined, restart: undefined };
      accounts.set(account, held);
      return held;
    };

    const unavailable = (account: string) => new SessionUnavailable({ account });

    const recent = ({ starts }: Held, now: number) => starts.filter((start) => start > now - standard.startsWithinMillis);

    const ended = (account: string, held: Held, slot: Slot, verdict: Verdict): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (slot.isEnding || held.slot !== slot) return;
        held.slot = undefined;
        yield* Deferred.fail(slot.ready, unavailable(account));
        if (verdict !== "restart") {
          held.health = stateOf(verdict);
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        const count = recent(held, now).length;
        if (count >= standard.startsAtOnce) {
          held.health = stateOf("disconnected");
          return;
        }
        const wait = restartMillis * 2 ** (count - 1);
        held.health = stateOf("disconnected", now + wait);
        held.restart = yield* Effect.forkIn(
          Effect.andThen(
            Effect.sleep(Duration.millis(wait)),
            Effect.suspend(() => {
              held.restart = undefined;
              return Effect.ignore(begun(account, held));
            }),
          ),
          lifetime,
        );
      });

    const running = (account: string, held: Held, slot: Slot): Effect.Effect<Verdict> =>
      Effect.gen(function* () {
        const plan = yield* accountOf(account);
        if (plan === undefined) return "disconnected";
        const { bridge: id, folders, keeper, site, development } = plan;
        slot.bridge = id;
        if (development === undefined ? !admits(id) : !isDevelopment) return "incompatible";
        if (isStopped(id)) return "disconnected";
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
        const start = startWorker({ ...options, id, binding, folders, keeper, ...(site === undefined ? {} : { site }), ...(development === undefined ? {} : { development }), hears, takes: (news) => takes(binding, news) });
        const worker = yield* Effect.result(Scope.provide(start, slot.scope));
        if (Result.isFailure(worker)) return worker.failure instanceof WorkerFailed ? verdictOf(worker.failure.reason) : "incompatible";
        slot.worker = worker.success;
        if (!hasReported) held.health = stateOf("ready");
        yield* Deferred.succeed(slot.ready, worker.success);
        return verdictOf(yield* worker.success.end);
      });

    const begun = (account: string, held: Held): Effect.Effect<Slot, SessionUnavailable> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (held.slot !== undefined) return held.slot;
        if (isStopping || recent(held, now).length >= standard.startsAtOnce) return yield* unavailable(account);
        const slot: Slot = { bridge: undefined, scope: Scope.forkUnsafe(lifetime), ready: Deferred.makeUnsafe(), quiet: Latch.makeUnsafe(true), calls: 0, worker: undefined, life: undefined, isEnding: false };
        held.slot = slot;
        slot.life = yield* Effect.forkIn(Effect.flatMap(running(account, held, slot), (verdict) => Effect.andThen(ended(account, held, slot, verdict), Scope.close(slot.scope, Exit.void))), lifetime);
        return slot;
      });

    const slotOf = (account: string): Effect.Effect<Slot, SessionUnavailable> =>
      Effect.suspend(() => {
        const held = heldOf(account);
        if (held.leaving !== undefined) return Effect.andThen(held.leaving.await, slotOf(account));
        return held.restart === undefined ? begun(account, held) : Effect.fail(unavailable(account));
      });

    const entered = (account: string): Effect.Effect<BridgeCalls, SessionUnavailable, Scope.Scope> =>
      Effect.gen(function* () {
        const slot = yield* slotOf(account);
        const worker = yield* Effect.exit(Deferred.await(slot.ready));
        if (slot.isEnding && !isStopping) return yield* entered(account);
        const { connection } = yield* worker;
        if (slot.bridge !== undefined && isStopped(slot.bridge)) return yield* unavailable(account);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            slot.calls += 1;
            slot.quiet.closeUnsafe();
          }),
          () =>
            Effect.sync(() => {
              slot.calls -= 1;
              if (slot.calls === 0) slot.quiet.openUnsafe();
            }),
        );
        return connection;
      });

    const left = (account: string, first: (slot: Slot) => Effect.Effect<unknown>): Effect.Effect<void> =>
      Effect.suspend(() => {
        const held = accounts.get(account);
        if (held === undefined) return Effect.void;
        if (held.leaving !== undefined) return held.leaving.await;
        const { slot, restart } = held;
        const over = Latch.makeUnsafe();
        held.leaving = over;
        const leaving = Effect.gen(function* () {
          if (restart !== undefined) yield* Fiber.interrupt(restart);
          held.restart = undefined;
          if (slot === undefined) return;
          yield* first(slot);
          slot.isEnding = true;
          if (slot.life !== undefined) yield* Fiber.interrupt(slot.life);
          yield* Scope.close(slot.scope, Exit.void);
          yield* Deferred.fail(slot.ready, unavailable(account));
          held.slot = undefined;
          held.starts = [];
        });
        const done = Effect.sync(() => {
          if (slot !== undefined || restart !== undefined) held.health = stateOf("disconnected");
          held.leaving = undefined;
          over.openUnsafe();
        });
        return Effect.flatMap(Effect.forkIn(Effect.ensuring(leaving, done), lifetime), Fiber.join);
      });

    const retire = (account: string) => left(account, (slot) => slot.worker?.retire ?? Effect.void);

    yield* Effect.addFinalizer(() => Effect.sync(() => (isStopping = true)));

    return {
      connection: entered,
      health: (account: string) => Effect.sync(() => heldOf(account).health),
      busy: (account: string): Cooldown | undefined => (accounts.get(account)?.slot?.worker?.isFull() === true ? { until: Date.now() + standard.busyMillis, untilOrigin: "core" } : undefined),
      retire,
      rest: (account: string) => Effect.suspend(() => ((accounts.get(account)?.slot?.calls ?? 0) > 0 ? Effect.void : left(account, () => Effect.void))),
      renew: (renewed: ReadonlyArray<string>, change: () => void = () => {}, within: Duration.Duration = leaveWithin) =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            change();
            return Effect.forEach(renewed, (account) => left(account, (slot) => Effect.timeoutOption(slot.quiet.await, within)), { concurrency: "unbounded", discard: true });
          }),
        ),
      forget: (account: string) =>
        Effect.gen(function* () {
          const plan = yield* accountOf(account);
          if (plan === undefined) return yield* unavailable(account);
          yield* retire(account);
          yield* Effect.tryPromise({ try: () => fs.rm(plan.folders.directory, { recursive: true, force: true, maxRetries: 10 }), catch: () => new FolderKept({ account }) });
        }),
    };
  });

export type BridgePool = Effect.Success<ReturnType<typeof makePool>>;
