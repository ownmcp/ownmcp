import { Deferred, Effect, Exit, Fiber, FiberSet, RcMap, Schema, Scope, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import { Credentials, keyFor, type Purpose, type StoreOpening, type StoreState, storeStateOf } from "./credential.ts";
import type { Fence } from "./fence.ts";
import { StoreLocked } from "./gate.ts";
import { type FenceCheck, makeMirror, type Mirror, mirrorMigrations, pauseAfter } from "./mirror.ts";
import type { Growth } from "./storage-authority.ts";
import { diagnosed } from "./storage-limit.ts";
import { type Migrations, mirrorStore, openWithThread, proverOf, readOpened } from "./store.ts";

export const Retirement = Schema.Literals(["Disconnected", "Locked", "Shutdown"]);
export type Retirement = typeof Retirement.Type;

export class StoreRetired extends Schema.TaggedError<StoreRetired>()("StoreRetired", { account: Schema.String, reason: Retirement }) {}

export class StoreErased extends Schema.TaggedError<StoreErased>()("StoreErased", { account: Schema.String, generation: Schema.String }) {}

export interface Lifetime {
  readonly sql: SqlClient.SqlClient;
  readonly read: SqlClient.SqlClient;
  readonly mirror: Mirror;
}

export interface HandleKey {
  readonly account: string;
  readonly generation: string;
  readonly epoch: number;
}

export const keyText = ({ account, generation, epoch }: HandleKey) => `${account}/${generation}/${epoch}`;

export interface Holder<E> {
  readonly get: (key: HandleKey) => Effect.Effect<Lifetime, E, Scope.Scope>;
  readonly release: (key: HandleKey) => Effect.Effect<void>;
}

export type HolderOf = <E, R>(acquire: (key: HandleKey) => Effect.Effect<Lifetime, E, R | Scope.Scope>) => Effect.Effect<Holder<E>, never, R | Scope.Scope>;

export const idleTimeToLive = "60 seconds";

export const rcmapHolder: HolderOf = (acquire) =>
  Effect.gen(function* () {
    const known = new Map<string, HandleKey>();
    const map = yield* RcMap.make({
      lookup: (text: string) =>
        Effect.suspend(() => {
          const key = known.get(text);
          return key === undefined ? Effect.die(new Error(`no handle key ${text}`)) : acquire(key);
        }),
      idleTimeToLive,
    });
    return {
      get: (key) =>
        Effect.suspend(() => {
          known.set(keyText(key), key);
          return RcMap.get(map, keyText(key));
        }),
      release: (key) => RcMap.invalidate(map, keyText(key)),
    };
  });

export type LifetimeEvent = "retiring" | "fence" | "interrupt" | "published" | "admitted" | "borrow-end";

export interface HandlesOptions<E, R> {
  readonly fence: Fence;
  readonly accounts: ReadonlyArray<readonly [account: string, generation: string]>;
  readonly acquire: (key: HandleKey) => Effect.Effect<Lifetime, E, R | Scope.Scope>;
  readonly purpose?: Purpose;
  readonly holder?: HolderOf;
  readonly atFence?: (account: string) => Effect.Effect<void>;
  readonly onEvent?: (event: LifetimeEvent, account: string, detail: string) => void;
}

type Open = { readonly _tag: "Open"; readonly generation: string; readonly epoch: number; readonly borrowers: FiberSet.FiberSet<unknown, unknown>; readonly scope: Scope.Closeable };
type State =
  | Open
  | { readonly _tag: "Retiring"; readonly generation: string; readonly epoch: number; readonly done: Deferred.Deferred<void> }
  | { readonly _tag: "Retired"; readonly generation: string; readonly epoch: number; readonly reason: Retirement };

export const makeHandles = <E, R>(options: HandlesOptions<E, R>) =>
  Effect.gen(function* () {
    const { fence } = options;
    const purpose = options.purpose ?? "mirror";
    const event = options.onEvent ?? (() => undefined);
    const atFence = options.atFence ?? (() => Effect.void);
    const credentials = yield* Credentials;
    const closed = new Map<string, Deferred.Deferred<void>>();
    const openings = new Map<string, { readonly key: string; readonly state: StoreOpening }>();

    const rests = new Map<string, { readonly generation: string; readonly isLeft: () => boolean }>();

    const hasRest = (account: string, generation: string | undefined) => {
      const last = rests.get(account);
      return last !== undefined && last.generation === generation && last.isLeft();
    };

    const watched = (key: HandleKey, { mirror }: Lifetime) =>
      Effect.sync(() => {
        const before = hasRest(key.account, key.generation);
        rests.set(key.account, { generation: key.generation, isLeft: () => mirror.hasRest() ?? before });
      });

    const remembered = (key: HandleKey) => (exit: Exit.Exit<unknown, unknown>) =>
      Effect.sync(() => {
        if (!Exit.hasInterrupts(exit)) openings.set(key.account, { key: keyText(key), state: storeStateOf(exit, true) });
      });

    const tracked = (key: HandleKey) =>
      Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        closed.set(keyText(key), done);
        yield* Effect.addFinalizer(() => Deferred.succeed(done, undefined));
        return yield* Effect.onExit(Effect.tap(options.acquire(key), (lifetime) => watched(key, lifetime)), remembered(key));
      });

    const holder = yield* (options.holder ?? rcmapHolder)(tracked);

    const states = new Map<string, State>();
    let closing = false;
    const signedOut = new Set<string>();
    const permits = new Map<string, Semaphore.Semaphore>();
    const permit = (account: string) => {
      const known = permits.get(account);
      if (known !== undefined) return known;
      const made = Semaphore.makeUnsafe(1);
      permits.set(account, made);
      return made;
    };

    const opened = (generation: string, epoch: number) =>
      Effect.suspend(() => {
        const scope = Scope.makeUnsafe();
        return Effect.map(FiberSet.make<unknown, unknown>().pipe(Scope.provide(scope)), (borrowers): Open => ({ _tag: "Open", generation, epoch, borrowers, scope }));
      });

    const register = (account: string, generation: string) =>
      Effect.gen(function* () {
        const row = yield* fence.registered(account, generation);
        states.set(account, row.state === "open" ? yield* opened(row.generation, row.epoch) : { _tag: "Retired", generation: row.generation, epoch: row.epoch, reason: "Disconnected" });
      });

    for (const [account, generation] of options.accounts) yield* register(account, generation);

    const admit = (account: string, generation: string) =>
      permit(account).withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            if (closing) return yield* new StoreRetired({ account, reason: "Shutdown" });
            if (!states.has(account)) yield* register(account, generation);
          }),
        ),
      );

    const reopened = (account: string, generation: string, epoch: number) =>
      Effect.gen(function* () {
        if (closing) return yield* new StoreRetired({ account, reason: "Shutdown" });
        yield* Effect.orDie(fence.opened(account, generation, epoch));
        states.set(account, yield* opened(generation, epoch));
        event("admitted", account, `${generation} ${epoch}`);
      });

    const admitted = (account: string): Effect.Effect<Open, StoreRetired> =>
      Effect.gen(function* () {
        while (true) {
          if (closing) return yield* new StoreRetired({ account, reason: "Shutdown" });
          const state = states.get(account);
          if (state === undefined) return yield* new StoreRetired({ account, reason: "Disconnected" });
          if (state._tag === "Open") return state;
          if (state._tag === "Retiring") {
            yield* Deferred.await(state.done);
            continue;
          }
          if (state.reason !== "Locked") return yield* new StoreRetired({ account, reason: state.reason });
          const looked = yield* credentials.lookup({ purpose, account, generation: state.generation });
          if (looked._tag !== "Found") return yield* new StoreRetired({ account, reason: "Locked" });
          yield* permit(account).withPermits(1)(
            Effect.suspend(() => {
              const now = states.get(account);
              return now === state ? reopened(account, state.generation, state.epoch + 1) : Effect.void;
            }),
          );
        }
      });

    const borrow = <A, E2, R2>(account: string, use: (lifetime: Lifetime) => Effect.Effect<A, E2, R2>) =>
      Effect.gen(function* () {
        const state = yield* admitted(account);
        const key: HandleKey = { account, generation: state.generation, epoch: state.epoch };
        let produced = false;
        const fiber = yield* FiberSet.run(
          state.borrowers,
          Effect.scoped(
            Effect.suspend((): Effect.Effect<A, E | E2 | StoreRetired, R2 | Scope.Scope> =>
              states.get(account) === state
                ? Effect.flatMap(holder.get(key), (lifetime) => {
                    produced = true;
                    return use(lifetime);
                  })
                : Effect.fail(new StoreRetired({ account, reason: "Disconnected" })),
            ),
          ).pipe(Effect.ensuring(Effect.sync(() => event("borrow-end", account, "")))),
          { startImmediately: false },
        );
        const exit = yield* Fiber.await(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));
        const now = states.get(account);
        if (now?._tag !== "Open" || now.epoch !== state.epoch) return yield* new StoreRetired({ account, reason: now?._tag === "Retired" ? now.reason : "Disconnected" });
        if (Exit.isFailure(exit) && !produced) yield* holder.release(key);
        return yield* exit;
      });

    const retireHeld = (account: string, reason: Retirement, fenceCommitted = false) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const state = states.get(account);
          if (state?._tag === "Retired" && state.reason === "Locked" && reason === "Disconnected") states.set(account, { ...state, reason });
          if (state?._tag !== "Open") return;
          const done = yield* Deferred.make<void>();
          states.set(account, { _tag: "Retiring", generation: state.generation, epoch: state.epoch, done });
          event("retiring", account, reason);
          const written = reason === "Shutdown" ? Exit.void : yield* Effect.exit(Effect.orDie(fence.fenced(account, state.epoch)));
          if (Exit.isFailure(written) && !fenceCommitted) {
            states.set(account, state);
            yield* Deferred.succeed(done, undefined);
            return yield* written;
          }
          if (reason !== "Shutdown") {
            event("fence", account, "");
            yield* atFence(account);
          }
          event("interrupt", account, `${yield* FiberSet.size(state.borrowers)}`);
          yield* FiberSet.clear(state.borrowers);
          yield* FiberSet.awaitEmpty(state.borrowers);
          yield* Scope.close(state.scope, Exit.void);
          const key: HandleKey = { account, generation: state.generation, epoch: state.epoch };
          yield* holder.release(key);
          const physical = closed.get(keyText(key));
          if (physical !== undefined) yield* Deferred.await(physical);
          event("published", account, reason);
          states.set(account, { _tag: "Retired", generation: state.generation, epoch: state.epoch, reason });
          yield* Deferred.succeed(done, undefined);
          return yield* written;
        }),
      );

    const retire = (account: string, reason: "Disconnected" | "Locked") => permit(account).withPermits(1)(retireHeld(account, reason));

    const admitBrowser = (account: string) =>
      Effect.gen(function* () {
        const keyring = yield* credentials.keyring;
        if (keyring._tag === "Ready") return;
        yield* retire(account, "Locked");
        return yield* new StoreLocked({ cause: keyring.cause });
      });

    const unerased = (account: string) =>
      Effect.flatMap(Effect.orDie(fence.pending), (rows) => {
        const intent = rows.find((row) => row.account === account);
        return intent === undefined ? Effect.void : Effect.fail(new StoreErased({ account, generation: intent.generation }));
      });

    const connectHeld = (account: string, generation?: string) =>
      Effect.gen(function* () {
        const state = states.get(account);
        if (state === undefined) return yield* unerased(account);
        if (closing) return yield* new StoreRetired({ account, reason: "Shutdown" });
        const target = generation ?? state.generation;
        if (state._tag === "Open" && target === state.generation) return;
        yield* unerased(account);
        yield* retireHeld(account, "Disconnected");
        const now = states.get(account);
        if (now?._tag !== "Retired") return;
        yield* reopened(account, target, now.epoch + 1);
      });

    const rotating = (account: string) => Effect.map(Effect.orDie(fence.rotations), (rows) => rows.some((row) => row.account === account));

    const fencedConnect = (account: string, generation?: string) =>
      Effect.flatMap(rotating(account), (pending) => (pending ? Effect.fail(new StoreRetired({ account, reason: "Disconnected" })) : connectHeld(account, generation)));

    const connect = (account: string, generation?: string) => permit(account).withPermits(1)(fencedConnect(account, generation));

    type Reopen = (generation: string) => Effect.Effect<void, StoreRetired | StoreErased>;

    type Renew = (from: string, to: string) => Effect.Effect<void>;

    const renewed = (account: string) => (from: string, to: string) =>
      Effect.sync(() => {
        const state = states.get(account);
        if (state?._tag === "Retired" && state.generation === from) states.set(account, { ...state, generation: to });
      });

    const exclusive = <A, E2, R2>(account: string, work: (release: Effect.Effect<void>, reopen: Reopen, settle: Reopen, renew: Renew) => Effect.Effect<A, E2, R2>) =>
      permit(account).withPermits(1)(
        Effect.suspend((): Effect.Effect<A, E2 | StoreRetired, R2> =>
          closing
            ? Effect.fail(new StoreRetired({ account, reason: "Shutdown" }))
            : work(
                retireHeld(account, "Disconnected", true),
                (generation) => fencedConnect(account, generation),
                (generation) => connectHeld(account, generation),
                renewed(account),
              ),
        ),
      );

    const status = (account: string): StoreState => {
      const state = states.get(account);
      if (state === undefined) return "unknown";
      if (state._tag !== "Retired") return "ready";
      return state.reason === "Locked" ? "locked" : "closed";
    };

    const opening = (account: string): StoreOpening => {
      const state = states.get(account);
      if (state?._tag === "Retired" && state.reason === "Locked") return "locked";
      const last = openings.get(account);
      return state?._tag === "Open" && last?.key === keyText({ account, generation: state.generation, epoch: state.epoch }) ? last.state : "unknown";
    };

    const keepsDeletedText = (account: string) => hasRest(account, states.get(account)?.generation);

    const signOut = (account: string) => Effect.sync(() => void signedOut.add(account));
    const signIn = (account: string) => Effect.sync(() => void signedOut.delete(account));
    const session = (account: string) => (signedOut.has(account) ? "signed_out" : "signed_in");

    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        closing = true;
        return Effect.forEach([...states.keys()], (account) => permit(account).withPermits(1)(retireHeld(account, "Shutdown")), { discard: true });
      }),
    );

    return { borrow, admit, retire, admitBrowser, connect, exclusive, status, opening, keepsDeletedText, signOut, signIn, session };
  });

export type Handles = Effect.Success<ReturnType<typeof makeHandles>>;

export type Finishes = (opened: Pick<Lifetime, "sql" | "mirror">) => Effect.Effect<void, unknown>;

const untilDone = (work: Effect.Effect<void, unknown>) =>
  Effect.gen(function* () {
    for (let failures = 0; Exit.isFailure(yield* Effect.exit(work)); failures += 1) yield* Effect.sleep(pauseAfter(failures));
  });

export const mirrorAcquire =
  (pathOf: (account: string, generation: string) => string, migrations: Migrations = mirrorMigrations, growth?: Growth, fence?: FenceCheck, wake?: (account: string) => Effect.Effect<void>, finishes?: Finishes) =>
  (key: HandleKey) =>
    Effect.gen(function* () {
      const value = yield* keyFor({ purpose: "mirror", account: key.account, generation: key.generation }, "retained");
      const file = pathOf(key.account, key.generation);
      const store = { path: file, key: value, identity: key.account, generation: "retained", migrations } as const;
      const { sql, thread, whole } = yield* openWithThread(store);
      const read = yield* readOpened(store);
      const storage = { store: mirrorStore(key.account), diagnose: (cause: unknown) => diagnosed(sql, file, cause) };
      const mirror = yield* makeMirror({
        proven: proverOf(thread),
        copied: whole,
        epoch: key.epoch,
        storage,
        ...(growth === undefined ? {} : { growth: { reserve: growth.reserve, pool: growth.poolOf(file) } }),
        ...(fence === undefined ? {} : { fence: { account: key.account, check: fence } }),
        ...(wake === undefined ? {} : { wake: wake(key.account) }),
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      if (finishes !== undefined) yield* Effect.forkScoped(untilDone(finishes({ sql, mirror })));
      return { sql, read, mirror } satisfies Lifetime;
    });
