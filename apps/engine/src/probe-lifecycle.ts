import { dlopen, FFIType } from "bun:ffi";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { Carrier, layerInstalled as carrierInstalled } from "@ownmcp/mirror/carrier";
import { type CredentialRef, Credentials, found, keyFor, type Lookup, missing, unavailable } from "@ownmcp/mirror/credential";
import { makeMirror, type Mirror, mirrorMigrations, type Observation } from "@ownmcp/mirror/mirror";
import { search } from "@ownmcp/mirror/search";
import { open } from "@ownmcp/mirror/store";
import { installedUnicode, layerAt as unicodeAt, layerInstalled as unicodeInstalled, Unicode } from "@ownmcp/mirror/unicode";
import { Cause, Console, Deferred, Effect, Exit, Fiber, FiberSet, Layer, Option, Predicate, RcMap, Schema, Scope, Semaphore } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";

const variants = ["rcmap", "scope"] as const;
type Variant = (typeof variants)[number];
const steps = ["cells", "seed", "halt", "restart-check", "erase", "erase-retry"] as const;
type Step = (typeof steps)[number];
const halts = ["before-quiescence", "after-mutation", "after-intent"] as const;
type Halt = (typeof halts)[number];

type Kind = "open" | "close" | "retiring" | "fence" | "interrupt" | "published" | "admitted" | "borrow-start" | "borrow-end";
interface Event {
  readonly seq: number;
  readonly kind: Kind;
  readonly account: string;
  readonly detail: string;
}

const makeLog = () => {
  const events: Array<Event> = [];
  const push = (kind: Kind, account: string, detail = "") => {
    events.push({ seq: events.length, kind, account, detail });
  };
  return { events, push };
};
type Log = ReturnType<typeof makeLog>;

type Native = Carrier["Service"];
type Connection = Parameters<Native["close"]>[0];

const accountOf = (file: string) => path.basename(path.dirname(path.dirname(file)));

const counted = (native: Native, log: Log): Native => {
  const ids = new WeakMap<Connection, string>();
  let next = 0;
  const opened = (file: string, connection: Connection) => {
    const id = `${accountOf(file)}#${next++}`;
    ids.set(connection, id);
    log.push("open", accountOf(file), `${id} ${path.basename(path.dirname(file))}`);
    return connection;
  };
  return {
    path: native.path,
    openExisting: (file, key) => opened(file, native.openExisting(file, key)),
    create: (file, key) => opened(file, native.create(file, key)),
    close: (connection) => {
      native.close(connection);
      const id = ids.get(connection) ?? "unknown";
      log.push("close", id.split("#")[0] ?? "unknown", id);
    },
    prepare: native.prepare,
    run: native.run,
    all: native.all,
    values: native.values,
    finalize: native.finalize,
    inTransaction: native.inTransaction,
    stats: native.stats,
    info: native.info,
  };
};

const liveAtMost = (log: Log, account: string) => {
  let live = 0;
  let most = 0;
  for (const event of log.events) {
    if (event.account !== account) continue;
    if (event.kind === "open") most = Math.max(most, ++live);
    if (event.kind === "close") live--;
  }
  return most;
};
const count = (log: Log, kind: Kind, account: string) => log.events.filter((event) => event.kind === kind && event.account === account).length;
const seqs = (log: Log, kind: Kind, account: string) => log.events.filter((event) => event.kind === kind && event.account === account).map(({ seq }) => seq);
const first = (log: Log, kind: Kind, account: string, after = -1) => seqs(log, kind, account).find((seq) => seq > after) ?? -1;

class ProbeKeyUnavailable extends Schema.TaggedError<ProbeKeyUnavailable>()("ProbeKeyUnavailable", { detail: Schema.String }) {}
export class StoreRetired extends Schema.TaggedError<StoreRetired>()("StoreRetired", { account: Schema.String, reason: Schema.Literals(["Disconnected", "Locked", "Shutdown"]) }) {}
class LookupHeld extends Schema.TaggedError<LookupHeld>()("LookupHeld", {}) {}

interface Vault {
  readonly keys: Map<string, Uint8Array>;
  readonly locked: Set<string>;
  readonly held: Map<string, { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }>;
}

const refText = (account: string, generation: string) => `${account}/${generation}`;

const vaultCredentials = (vault: Vault) =>
  Credentials.of({
    lookup: (ref: CredentialRef) =>
      Effect.gen(function* () {
        const hold = vault.held.get(ref.account);
        if (hold !== undefined) {
          yield* Deferred.succeed(hold.entered, undefined);
          yield* Deferred.await(hold.release);
        }
        if (vault.locked.has(ref.account)) return unavailable("ItemLocked");
        const key = vault.keys.get(refText(ref.account, ref.generation));
        return key === undefined ? missing : found(key);
      }),
    create: (ref: CredentialRef, key: Uint8Array): Effect.Effect<Lookup> =>
      Effect.sync(() => {
        vault.keys.set(refText(ref.account, ref.generation), key);
        return found(key);
      }),
  });

const keyFile = (root: string, account: string, generation: string) => {
  const temp = process.env["RUNNER_TEMP"];
  if (temp === undefined || temp === "") throw new Error("RUNNER_TEMP is unset");
  const tag = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  return path.join(temp, `ownmcp-probe-lifecycle-${tag}-${account}-${generation}.key`);
};

const fileVault = (root: string, refs: ReadonlyArray<readonly [string, string]>, create: boolean) =>
  Effect.try({
    try: (): Vault => {
      const keys = new Map<string, Uint8Array>();
      for (const [account, generation] of refs) {
        const file = keyFile(root, account, generation);
        if (create && !existsSync(file)) writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
        if (existsSync(file)) keys.set(refText(account, generation), new Uint8Array(readFileSync(file)));
      }
      return { keys, locked: new Set(), held: new Map() };
    },
    catch: (cause) => new ProbeKeyUnavailable({ detail: cause instanceof Error ? cause.message : String(cause) }),
  });

const memoryVault = (refs: ReadonlyArray<readonly [string, string]>): Vault => ({
  keys: new Map(refs.map(([account, generation]) => [refText(account, generation), new Uint8Array(randomBytes(32))])),
  locked: new Set(),
  held: new Map(),
});

const storeFile = (root: string, account: string, generation: string) => path.join(root, account, generation, "mirror.db");

const fenceMigrations = {
  "0001_fence": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE lifetime (account TEXT PRIMARY KEY, generation TEXT NOT NULL, epoch INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'fenced')))`;
    yield* sql`CREATE TABLE receipt (account TEXT NOT NULL, marker TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (account, marker))`;
    yield* sql`CREATE TABLE erasure (account TEXT NOT NULL, generation TEXT NOT NULL, selection TEXT NOT NULL, removed INTEGER, PRIMARY KEY (account, generation))`;
  }),
};

const observation = (id: string, body: string): Observation => ({
  kind: "message",
  id,
  scope: "granted",
  retention: { class: "log" },
  readAt: Date.now(),
  attribution: { author: null },
  body,
  revision: 1,
});

const markerBody = (account: string, generation: string) => `lifecycle marker ${account} ${generation} zebra`;

const seedStore = (root: string, vault: Vault, account: string, generation: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const file = storeFile(root, account, generation);
      mkdirSync(path.dirname(file), { recursive: true });
      const key = yield* keyFor({ purpose: "mirror", account, generation }, "fresh");
      const sql = yield* open({ path: file, key, identity: account, generation: "fresh", migrations: mirrorMigrations });
      const mirror = yield* makeMirror().pipe(Effect.provideService(SqlClient.SqlClient, sql));
      yield* mirror.put(observation(`marker-${account}-${generation}`, markerBody(account, generation)));
    }),
  ).pipe(Effect.provideService(Credentials, vaultCredentials(vault)));

const fenceFile = (root: string) => path.join(root, "fence", "0", "fence.db");

const openFence = (root: string, vault: Vault) =>
  Effect.gen(function* () {
    const file = fenceFile(root);
    const fresh = !existsSync(file);
    if (fresh) mkdirSync(path.dirname(file), { recursive: true });
    const key = yield* keyFor({ purpose: "journal", account: "fence", generation: "0" }, fresh ? "fresh" : "retained").pipe(Effect.provideService(Credentials, vaultCredentials(vault)));
    return yield* open({ path: file, key, identity: "fence", generation: fresh ? "fresh" : "retained", migrations: fenceMigrations });
  });

interface Lifetime {
  readonly sql: SqlClient.SqlClient;
  readonly mirror: Mirror;
}

interface Holder {
  readonly get: (key: Key) => Effect.Effect<Lifetime, unknown, Scope.Scope>;
  readonly release: (key: Key) => Effect.Effect<void>;
}

interface Key {
  readonly account: string;
  readonly generation: string;
  readonly epoch: number;
}
const keyText = ({ account, generation, epoch }: Key) => `${account}/${generation}/${epoch}`;

type Open = { readonly _tag: "Open"; readonly generation: string; readonly epoch: number; readonly borrowers: FiberSet.FiberSet<unknown, unknown>; readonly scope: Scope.Closeable };
type State =
  | Open
  | { readonly _tag: "Retiring"; readonly generation: string; readonly epoch: number; readonly done: Deferred.Deferred<void> }
  | { readonly _tag: "Retired"; readonly generation: string; readonly epoch: number; readonly reason: "Disconnected" | "Locked" | "Shutdown" };

type Observe = (point: string) => Effect.Effect<void>;

interface HandlesOptions {
  readonly root: string;
  readonly variant: Variant;
  readonly log: Log;
  readonly vault: Vault;
  readonly fence: SqlClient.SqlClient;
  readonly accounts: ReadonlyArray<readonly [string, string]>;
  readonly observe?: Observe;
}

const setIds = new WeakMap<object, number>();
const setCount = { next: 0 };
const setId = (set: object) => {
  const known = setIds.get(set);
  if (known !== undefined) return known;
  setIds.set(set, ++setCount.next);
  return setCount.next;
};

const makeHandles = (options: HandlesOptions) =>
  Effect.gen(function* () {
    const { root, variant, log, vault, fence } = options;
    const observe: Observe = options.observe ?? (() => Effect.void);
    const closed = new Map<string, Deferred.Deferred<void>>();
    const credentials = vaultCredentials(vault);

    const acquire = (key: Key) =>
      Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        closed.set(keyText(key), done);
        yield* Effect.addFinalizer(() => Deferred.succeed(done, undefined));
        const value = yield* keyFor({ purpose: "mirror", account: key.account, generation: key.generation }, "retained");
        const sql = yield* open({ path: storeFile(root, key.account, key.generation), key: value, identity: key.account, generation: "retained", migrations: mirrorMigrations });
        const mirror = yield* makeMirror().pipe(Effect.provideService(SqlClient.SqlClient, sql));
        return { sql, mirror } satisfies Lifetime;
      }).pipe(Effect.provideService(Credentials, credentials));

    const context = yield* Effect.context<Carrier | Unicode | Reactivity.Reactivity>();
    const known = new Map<string, Key>();

    const holder: Holder =
      variant === "rcmap"
        ? yield* Effect.map(
            RcMap.make({
              lookup: (text: string) => Effect.suspend(() => acquire(known.get(text) ?? { account: "", generation: "", epoch: -1 })),
              idleTimeToLive: "60 seconds",
            }),
            (map) => ({
              get: (key: Key) => Effect.suspend(() => (known.set(keyText(key), key), RcMap.get(map, keyText(key)))),
              release: (key: Key) => RcMap.invalidate(map, keyText(key)),
            }),
          )
        : yield* Effect.sync(() => {
            const entries = new Map<string, { readonly scope: Scope.Closeable; readonly fiber: Fiber.Fiber<Lifetime, unknown> }>();
            const lock = Semaphore.makeUnsafe(1);
            return {
              get: (key: Key) =>
                Effect.flatMap(
                  lock.withPermits(1)(
                    Effect.gen(function* () {
                      const known = entries.get(keyText(key));
                      if (known !== undefined) return known.fiber;
                      const scope = Scope.makeUnsafe();
                      const fiber = yield* Effect.forkIn(acquire(key).pipe(Scope.provide(scope), Effect.provideContext(context)), scope);
                      entries.set(keyText(key), { scope, fiber });
                      return fiber;
                    }),
                  ),
                  Fiber.join,
                ),
              release: (key: Key) =>
                Effect.suspend(() => {
                  const entry = entries.get(keyText(key));
                  if (entry === undefined) return Effect.void;
                  entries.delete(keyText(key));
                  return Scope.close(entry.scope, Exit.void);
                }),
            };
          });

    const states = new Map<string, State>();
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

    const rows = yield* fence<{ readonly account: string; readonly generation: string; readonly epoch: number; readonly state: string }>`SELECT account, generation, epoch, state FROM lifetime`;
    for (const [account, generation] of options.accounts) {
      const row = rows.find((known) => known.account === account);
      if (row === undefined) {
        yield* fence`INSERT INTO lifetime (account, generation, epoch, state) VALUES (${account}, ${generation}, 1, 'open')`;
        states.set(account, yield* opened(generation, 1));
      } else if (row.state === "open") states.set(account, yield* opened(row.generation, row.epoch));
      else states.set(account, { _tag: "Retired", generation: row.generation, epoch: row.epoch, reason: "Disconnected" });
    }

    const admitted = (account: string): Effect.Effect<Open, StoreRetired> =>
      Effect.gen(function* () {
        while (true) {
          const state = states.get(account);
          if (state === undefined) return yield* new StoreRetired({ account, reason: "Disconnected" });
          if (state._tag === "Open") return state;
          if (state._tag === "Retiring") {
            yield* Deferred.await(state.done);
            continue;
          }
          if (state.reason !== "Locked") return yield* new StoreRetired({ account, reason: state.reason });
          const looked = yield* credentials.lookup({ purpose: "mirror", account, generation: state.generation });
          if (looked._tag !== "Found") return yield* new StoreRetired({ account, reason: "Locked" });
          yield* permit(account).withPermits(1)(
            Effect.gen(function* () {
              const now = states.get(account);
              if (now?._tag === "Retired" && now.epoch === state.epoch) states.set(account, yield* opened(state.generation, state.epoch + 1));
            }),
          );
        }
      });

    const borrow = <A, E>(account: string, use: (lifetime: Lifetime) => Effect.Effect<A, E, Unicode>) =>
      Effect.gen(function* () {
        const state = yield* admitted(account);
        const key: Key = { account, generation: state.generation, epoch: state.epoch };
        log.push("borrow-start", account, `epoch ${state.epoch} set ${setId(state.borrowers)}`);
        let produced = false;
        const fiber = yield* FiberSet.run(
          state.borrowers,
          Effect.scoped(
            Effect.suspend(() =>
              states.get(account) === state
                ? Effect.flatMap(holder.get(key), (lifetime) => {
                    produced = true;
                    return use(lifetime);
                  })
                : Effect.fail(new StoreRetired({ account, reason: "Disconnected" })),
            ),
          ).pipe(
            Effect.provideContext(context),
            Effect.ensuring(Effect.sync(() => log.push("borrow-end", account))),
          ),
          { startImmediately: false },
        );
        const exit = yield* Fiber.await(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));
        const now = states.get(account);
        if (now?._tag !== "Open" || now.epoch !== state.epoch) return yield* new StoreRetired({ account, reason: now?._tag === "Retired" ? now.reason : "Disconnected" });
        if (Exit.isFailure(exit) && !produced) yield* holder.release(key);
        return yield* exit;
      });

    const retireHeld = (account: string, reason: "Disconnected" | "Locked" | "Shutdown") =>
      Effect.gen(function* () {
        const state = states.get(account);
        if (state?._tag !== "Open") return;
        const done = yield* Deferred.make<void>();
        states.set(account, { _tag: "Retiring", generation: state.generation, epoch: state.epoch, done });
        log.push("retiring", account, reason);
        if (reason !== "Shutdown") {
          yield* Effect.orDie(fence`UPDATE lifetime SET state = 'fenced', epoch = ${state.epoch} WHERE account = ${account}`);
          log.push("fence", account);
          yield* observe("fenced");
        }
        log.push("interrupt", account, `set ${setId(state.borrowers)} size ${yield* FiberSet.size(state.borrowers)}`);
        yield* FiberSet.clear(state.borrowers);
        yield* FiberSet.awaitEmpty(state.borrowers);
        yield* Scope.close(state.scope, Exit.void);
        const key: Key = { account, generation: state.generation, epoch: state.epoch };
        yield* holder.release(key);
        const physical = closed.get(keyText(key));
        if (physical !== undefined) yield* Deferred.await(physical);
        log.push("published", account, reason);
        states.set(account, { _tag: "Retired", generation: state.generation, epoch: state.epoch, reason });
        yield* Deferred.succeed(done, undefined);
      });

    const retire = (account: string, reason: "Disconnected" | "Locked") => permit(account).withPermits(1)(retireHeld(account, reason));

    const connect = (account: string, generation?: string) =>
      permit(account).withPermits(1)(
        Effect.gen(function* () {
          const state = states.get(account);
          if (state === undefined) return;
          if (state._tag === "Open") {
            if (generation === undefined || generation === state.generation) return;
            yield* retireHeld(account, "Disconnected");
          }
          const now = states.get(account);
          if (now === undefined || now._tag !== "Retired") return;
          const next = generation ?? now.generation;
          yield* Effect.orDie(fence`UPDATE lifetime SET state = 'open', generation = ${next}, epoch = ${now.epoch + 1} WHERE account = ${account}`);
          states.set(account, yield* opened(next, now.epoch + 1));
          log.push("admitted", account, `${next} ${now.epoch + 1}`);
        }),
      );

    yield* Effect.addFinalizer(() => Effect.forEach([...states.keys()], (account) => permit(account).withPermits(1)(retireHeld(account, "Shutdown")), { discard: true }));

    return { borrow, retire, connect, states };
  });

type Handles = Effect.Success<ReturnType<typeof makeHandles>>;

const emit = (value: object) => Console.log(JSON.stringify(value));

const outcome = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success";
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isSome(error) && tagged(error.value)) return error.value._tag;
  return Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "defect";
};
const tagged = (value: unknown): value is { readonly _tag: string } => Predicate.hasProperty(value, "_tag") && typeof value._tag === "string";

const marker = (handles: Handles, account: string, generation: string) =>
  handles.borrow(account, ({ mirror }) =>
    Effect.gen(function* () {
      const row = yield* mirror.get("message", `marker-${account}-${generation}`);
      const page = yield* search({ query: "zebra", accounts: [{ account, scopes: ["granted"], mirror }] });
      return { row: row?.body === markerBody(account, generation), hits: page.hits.map(({ id }) => id) };
    }),
  );

const held = (handles: Handles, account: string, ready: Deferred.Deferred<void>, write: boolean) =>
  handles.borrow(account, ({ mirror, sql }) =>
    write
      ? sql.withTransaction(Effect.andThen(mirror.put(observation(`held-write-${account}`, "held write")), Effect.andThen(Deferred.succeed(ready, undefined), Effect.never)))
      : Effect.andThen(mirror.get("message", `marker-${account}-g1`), Effect.andThen(Deferred.succeed(ready, undefined), Effect.never)),
  );

const sibling = (handles: Handles, account: string, stop: { stopped: boolean }) =>
  Effect.gen(function* () {
    let ok = 0;
    let failed = 0;
    let n = 0;
    while (!stop.stopped) {
      const id = `sibling-${n++}`;
      const exit = yield* Effect.exit(handles.borrow(account, ({ mirror }) => Effect.andThen(mirror.put(observation(id, "sibling write")), mirror.get("message", id))));
      if (Exit.isSuccess(exit) && exit.value !== undefined) ok++;
      else failed++;
      yield* Effect.sleep("1 millis");
    }
    return { ok, failed };
  });

const seeded = (root: string, vault: Vault, refs: ReadonlyArray<readonly [string, string]>) => Effect.forEach(refs, ([account, generation]) => seedStore(root, vault, account, generation), { discard: true });

const latest: { log: Log | undefined } = { log: undefined };

const scenario = <A, E>(root: string, variant: Variant, refs: ReadonlyArray<readonly [string, string]>, accounts: ReadonlyArray<readonly [string, string]>, body: (handles: Handles, log: Log, vault: Vault) => Effect.Effect<A, E, Scope.Scope | Unicode | Carrier | Reactivity.Reactivity>) =>
  Effect.gen(function* () {
    rmSync(root, { recursive: true, force: true });
    const log = makeLog();
    latest.log = log;
    const vault = memoryVault([...refs, ["fence", "0"]]);
    const native = yield* Carrier;
    return yield* Effect.gen(function* () {
      yield* seeded(root, vault, refs);
      log.events.splice(0);
      const fence = yield* openFence(root, vault);
      const result = yield* Effect.scoped(Effect.flatMap(makeHandles({ root, variant, log, vault, fence, accounts }), (handles) => body(handles, log, vault)));
      return { result, log, vault };
    }).pipe(Effect.scoped, Effect.provideService(Carrier, counted(native, log)));
  });

const awaitAll = <A, E>(fibers: ReadonlyArray<Fiber.Fiber<A, E>>) => Effect.forEach(fibers, (fiber) => Effect.map(Fiber.await(fiber), outcome));

const cellDisconnect = (root: string, variant: Variant) =>
  scenario(root, variant, [["a", "g1"], ["b", "g1"]], [["a", "g1"], ["b", "g1"]], (handles, log) =>
    Effect.gen(function* () {
      const shared = yield* Effect.all([handles.borrow("a", (lifetime) => Effect.succeed(lifetime.sql)), handles.borrow("a", (lifetime) => Effect.succeed(lifetime.sql))], { concurrency: 2 });
      const stop = { stopped: false };
      const b = yield* Effect.forkChild(sibling(handles, "b", stop));
      const ready = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
      const one = yield* Effect.forkChild(held(handles, "a", ready[0], false));
      yield* Deferred.await(ready[0]);
      const two = yield* Effect.forkChild(held(handles, "a", ready[1], true));
      yield* Deferred.await(ready[1]);
      const retiring = yield* Effect.forkChild(handles.retire("a", "Disconnected"));
      yield* Effect.yieldNow;
      const racing = yield* Effect.forkChild(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1")));
      yield* Fiber.join(retiring);
      const borrowers = yield* awaitAll([one, two, racing]);
      yield* handles.connect("a");
      const reopened = yield* marker(handles, "a", "g1");
      const heldWrite = yield* handles.borrow("a", ({ mirror }) => mirror.get("message", "held-write-a"));
      stop.stopped = true;
      const siblingResult = yield* Fiber.join(b);
      const order = { fence: first(log, "fence", "a"), interrupt: first(log, "interrupt", "a"), close: first(log, "close", "a"), published: first(log, "published", "a") };
      const nextOpen = first(log, "open", "a", order.published);
      return {
        L1: { passed: shared[0] === shared[1] && seqs(log, "open", "a").filter((seq) => seq < order.fence).length === 1, opensBeforeRetire: seqs(log, "open", "a").filter((seq) => seq < order.fence).length },
        L2: {
          passed:
            borrowers.every((tag) => tag === "StoreRetired") &&
            order.fence >= 0 &&
            order.fence < order.interrupt &&
            order.interrupt < order.close &&
            order.close < order.published &&
            order.published < nextOpen &&
            liveAtMost(log, "a") === 1,
          borrowers,
          order: { ...order, nextOpen },
          liveAtMost: liveAtMost(log, "a"),
        },
        L6: { passed: reopened.row && reopened.hits.includes("marker-a-g1") && heldWrite === undefined, reopened, heldWriteRolledBack: heldWrite === undefined },
        L7: { passed: siblingResult.failed === 0 && siblingResult.ok > 0 && count(log, "open", "b") === 1, sibling: siblingResult, opensB: count(log, "open", "b") },
      };
    }),
  );

const cellLock = (root: string, variant: Variant) =>
  scenario(root, variant, [["a", "g1"]], [["a", "g1"]], (handles, log, vault) =>
    Effect.gen(function* () {
      vault.locked.add("a");
      const unobserved = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))));
      vault.locked.delete("a");
      const afterUnlock = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))));
      const ready = yield* Deferred.make<void>();
      const one = yield* Effect.forkChild(held(handles, "a", ready, false));
      yield* Deferred.await(ready);
      vault.locked.add("a");
      yield* handles.retire("a", "Locked");
      const [heldOutcome] = yield* awaitAll([one]);
      const whileLocked = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))));
      vault.locked.delete("a");
      const unlocked = yield* Effect.exit(marker(handles, "a", "g1"));
      const order = { fence: first(log, "fence", "a"), interrupt: first(log, "interrupt", "a"), published: first(log, "published", "a") };
      const closeBefore = seqs(log, "close", "a").filter((seq) => seq > order.interrupt && seq < order.published).length;
      return {
        L3: {
          passed:
            unobserved === "StoreLocked" &&
            afterUnlock === "success" &&
            heldOutcome === "StoreRetired" &&
            whileLocked === "StoreRetired" &&
            Exit.isSuccess(unlocked) &&
            unlocked.value.row &&
            closeBefore === 1 &&
            liveAtMost(log, "a") === 1,
          unobserved,
          afterUnlock,
          heldOutcome,
          whileLocked,
          unlocked: outcome(unlocked),
          closeBetweenInterruptAndPublish: closeBefore,
        },
      };
    }),
  );

const cellWriter = (root: string, variant: Variant) =>
  scenario(root, variant, [["a", "g1"], ["b", "g1"]], [["a", "g1"], ["b", "g1"]], (handles, log) =>
    Effect.gen(function* () {
      yield* handles.borrow("a", ({ mirror }) => mirror.put(observation("wal-probe", "wal probe")));
      const file = storeFile(root, "a", "g1");
      const sizeOf = (suffix: string) => (existsSync(`${file}${suffix}`) ? statSync(`${file}${suffix}`).size : -1);
      const whileOpen = { wal: sizeOf("-wal"), shm: sizeOf("-shm") };
      const acks: Array<string> = [];
      let n = 0;
      const enough = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        handles.borrow("a", ({ mirror, sql }) =>
          Effect.forever(
            Effect.gen(function* () {
              const id = `writer-${n++}`;
              yield* sql.withTransaction(Effect.andThen(mirror.put(observation(id, `writer ${id}`)), Effect.sleep("2 millis")));
              acks.push(id);
              if (acks.length >= 5) yield* Deferred.succeed(enough, undefined);
            }),
          ),
        ),
      );
      const stop = { stopped: false };
      const b = yield* Effect.forkChild(sibling(handles, "b", stop));
      yield* Deferred.await(enough);
      yield* handles.retire("a", "Disconnected");
      const [writerOutcome] = yield* awaitAll([writer]);
      const afterClose = { wal: sizeOf("-wal"), shm: sizeOf("-shm") };
      yield* handles.connect("a");
      const present = yield* handles.borrow("a", ({ sql }) => Effect.map(sql<{ readonly id: string }>`SELECT id FROM entity WHERE id LIKE 'writer-%' ORDER BY entry`, (rows) => rows.map(({ id }) => id)));
      stop.stopped = true;
      const siblingResult = yield* Fiber.join(b);
      const missingAcks = acks.filter((id) => !present.includes(id));
      const extra = present.filter((id) => !acks.includes(id));
      return {
        L4: { passed: whileOpen.wal > 0 && whileOpen.shm > 0, whileOpen, afterClose },
        L5: { passed: writerOutcome === "StoreRetired" && missingAcks.length === 0 && extra.length <= 1, writerOutcome, acks: acks.length, present: present.length, missingAcks, extra },
        L7: { passed: siblingResult.failed === 0 && siblingResult.ok > 0 && count(log, "open", "b") === 1, sibling: siblingResult, opensB: count(log, "open", "b") },
      };
    }),
  );

const cellSubstitute = (root: string, variant: Variant) =>
  Effect.gen(function* () {
    const ran = yield* scenario(root, variant, [["a", "g1"], ["a", "g2"]], [["a", "g1"]], (handles) =>
      Effect.gen(function* () {
        const before = yield* marker(handles, "a", "g1");
        yield* Effect.all([handles.connect("a", "g2"), handles.connect("a", "g2")], { concurrency: 2 });
        const after = yield* marker(handles, "a", "g2");
        return { before, after };
      }),
    );
    const g1Open = ran.log.events.find((event) => event.kind === "open" && event.detail.endsWith("g1"));
    const g1Close = ran.log.events.find((event) => event.kind === "close" && event.detail === g1Open?.detail.split(" ")[0]);
    const g2Open = ran.log.events.find((event) => event.kind === "open" && event.detail.endsWith("g2"));
    return { ran, order: { g1Open: g1Open?.seq ?? -1, g1Close: g1Close?.seq ?? -1, g2Open: g2Open?.seq ?? -1 } };
  });

const cellOpener = (root: string, variant: Variant) =>
  scenario(root, variant, [["a", "g1"]], [["a", "g1"]], (handles, log, vault) =>
    Effect.gen(function* () {
      const hold = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
      vault.held.set("a", hold);
      const one = yield* Effect.forkChild(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1")));
      yield* Deferred.await(hold.entered);
      const two = yield* Effect.forkChild(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1")));
      yield* Effect.sleep("20 millis");
      yield* Fiber.interrupt(one);
      vault.held.delete("a");
      yield* Deferred.succeed(hold.release, undefined);
      const [second] = yield* awaitAll([two]);
      return { L9: { passed: second === "success" && count(log, "open", "a") === 1, second, opens: count(log, "open", "a") } };
    }),
  );

const cellShutdown = (root: string, variant: Variant) =>
  Effect.gen(function* () {
    const fibers: Array<Fiber.Fiber<unknown, unknown>> = [];
    const ran = yield* scenario(root, variant, [["a", "g1"], ["b", "g1"]], [["a", "g1"], ["b", "g1"]], (handles) =>
      Effect.gen(function* () {
        const ready = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
        fibers.push(yield* Effect.forkDetach(held(handles, "a", ready[0], false)));
        yield* Deferred.await(ready[0]);
        fibers.push(yield* Effect.forkDetach(held(handles, "b", ready[1], true)));
        yield* Deferred.await(ready[1]);
      }),
    );
    const borrowers = yield* awaitAll(fibers);
    const log = ran.log;
    const ends = (account: string) => seqs(log, "borrow-end", account);
    const closes = (account: string) => seqs(log, "close", account);
    const ordered = (account: string) => Math.max(...ends(account)) < Math.min(...closes(account));
    return {
      L10: {
        passed: borrowers.every((tag) => tag === "StoreRetired") && ordered("a") && ordered("b") && count(log, "open", "a") === count(log, "close", "a") && count(log, "open", "b") === count(log, "close", "b"),
        borrowers,
        a: { ends: ends("a"), closes: closes("a") },
        b: { ends: ends("b"), closes: closes("b") },
      },
    };
  });

const cellBare = (root: string) =>
  Effect.gen(function* () {
    rmSync(root, { recursive: true, force: true });
    const log = makeLog();
    const vault = memoryVault([["a", "g1"]]);
    const native = yield* Carrier;
    return yield* Effect.gen(function* () {
      yield* seeded(root, vault, [["a", "g1"]]);
      const map = yield* RcMap.make({
        lookup: (account: string) =>
          Effect.gen(function* () {
            const key = yield* keyFor({ purpose: "mirror", account, generation: "g1" }, "retained");
            return yield* open({ path: storeFile(root, account, "g1"), key, identity: account, generation: "retained", migrations: mirrorMigrations });
          }).pipe(Effect.provideService(Credentials, vaultCredentials(vault))),
        idleTimeToLive: "60 seconds",
      });
      const ready = yield* Deferred.make<void>();
      const one = yield* Effect.forkChild(Effect.scoped(Effect.andThen(RcMap.get(map, "a"), Effect.andThen(Deferred.succeed(ready, undefined), Effect.never))));
      yield* Deferred.await(ready);
      yield* RcMap.invalidate(map, "a");
      const second = yield* Effect.exit(Effect.scoped(Effect.flatMap(RcMap.get(map, "a"), (sql) => sql`SELECT count(*) AS n FROM entity`)));
      const most = liveAtMost(log, "a");
      yield* Fiber.interrupt(one);
      return { L0: { passed: most === 2 && Exit.isSuccess(second), hazard: most === 2, liveAtMost: most, opensWhileHeld: count(log, "open", "a") } };
    }).pipe(Effect.scoped, Effect.provideService(Carrier, counted(native, log)));
  });

const cells = (root: string, variant: Variant) =>
  Effect.gen(function* () {
    const report = (cell: string, value: { readonly passed: boolean; readonly [detail: string]: unknown }) => emit({ name: "lifecycle", variant, cell, ...value });
    const run = <A extends Record<string, { readonly passed: boolean }>>(label: string, effect: Effect.Effect<{ readonly result: A; readonly log: Log }, unknown, Unicode | Carrier | Reactivity.Reactivity>) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(Effect.timeoutOption(effect, "90 seconds"));
        const events = () => (latest.log?.events ?? []).map(({ seq, kind, account, detail }) => `${seq} ${kind} ${account} ${detail}`.trim());
        if (Exit.isFailure(exit)) {
          const squashed = Cause.squash(exit.cause);
          return yield* emit({ name: "lifecycle", variant, cell: label, passed: false, error: squashed instanceof Error ? (squashed.stack ?? squashed.message) : String(squashed), events: events() });
        }
        if (Option.isNone(exit.value)) return yield* emit({ name: "lifecycle", variant, cell: label, passed: false, error: "timed out after 90 s", events: events() });
        for (const [cell, value] of Object.entries(exit.value.value.result)) yield* report(cell, value);
        yield* emit({ name: "lifecycle-events", variant, scenario: label, events: events() });
      });
    yield* run("disconnect", cellDisconnect(path.join(root, variant, "disconnect"), variant));
    yield* run("lock", cellLock(path.join(root, variant, "lock"), variant));
    yield* run("writer", cellWriter(path.join(root, variant, "writer"), variant));
    yield* run("opener", cellOpener(path.join(root, variant, "opener"), variant));
    const substituted = yield* Effect.exit(cellSubstitute(path.join(root, variant, "substitute"), variant));
    if (Exit.isFailure(substituted)) yield* emit({ name: "lifecycle", variant, cell: "L8", passed: false, error: String(Cause.squash(substituted.cause)) });
    else {
      const { ran, order } = substituted.value;
      const g1Again = yield* Effect.exit(retainedReadable(path.join(root, variant, "substitute"), ran.vault));
      const readable = Exit.isSuccess(g1Again) && g1Again.value;
      yield* report("L8", { passed: ran.result.before.row && ran.result.after.row && order.g1Close >= 0 && order.g1Close < order.g2Open && readable, ...order, g1RetainedReadable: readable });
    }
    const shutdown = yield* Effect.exit(cellShutdown(path.join(root, variant, "shutdown"), variant));
    if (Exit.isFailure(shutdown)) yield* emit({ name: "lifecycle", variant, cell: "L10", passed: false, error: String(Cause.squash(shutdown.cause)) });
    else yield* report("L10", shutdown.value.L10);
  });

const retainedReadable = (root: string, vault: Vault) =>
  Effect.scoped(
    Effect.gen(function* () {
      const key = vault.keys.get(refText("a", "g1"));
      const sql = yield* open({ path: storeFile(root, "a", "g1"), key, identity: "a", generation: "retained", migrations: mirrorMigrations });
      const rows = yield* sql<{ readonly body: string }>`SELECT body FROM entity WHERE id = 'marker-a-g1'`;
      return rows[0]?.body === markerBody("a", "g1");
    }),
  );

const halted = (point: string) =>
  Effect.sync(() => {
    writeSync(1, `${JSON.stringify({ name: "lifecycle", halting: point })}\n`);
    if (process.platform === "win32") {
      const kernel = dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: FFIType.i64 }, TerminateProcess: { args: [FFIType.i64, FFIType.u32], returns: FFIType.i32 } });
      kernel.symbols.TerminateProcess(kernel.symbols.GetCurrentProcess(), 9);
    }
    process.kill(process.pid, "SIGKILL");
  });

const killRefs = [
  ["a", "g1"],
  ["b", "g1"],
  ["fence", "0"],
] as const;
const killAccounts = [
  ["a", "g1"],
  ["b", "g1"],
] as const;

const persistent = <A, E>(root: string, variant: Variant, create: boolean, body: (handles: Handles, fence: SqlClient.SqlClient, vault: Vault, log: Log) => Effect.Effect<A, E, Scope.Scope | Unicode | Carrier>, observe?: Observe) =>
  Effect.gen(function* () {
    const log = makeLog();
    const vault = yield* fileVault(root, killRefs, create);
    const native = yield* Carrier;
    return yield* Effect.gen(function* () {
      const fence = yield* openFence(root, vault);
      return yield* Effect.scoped(Effect.flatMap(makeHandles({ root, variant, log, vault, fence, accounts: killAccounts, ...(observe === undefined ? {} : { observe }) }), (handles) => body(handles, fence, vault, log)));
    }).pipe(Effect.scoped, Effect.provideService(Carrier, counted(native, log)));
  });

const seedStep = (root: string) =>
  Effect.gen(function* () {
    rmSync(root, { recursive: true, force: true });
    const vault = yield* fileVault(root, killRefs, true);
    yield* seeded(root, vault, killAccounts);
    writeFileSync(path.join(root, "a", "log.txt"), "unselected log of a");
    yield* Effect.scoped(openFence(root, vault));
    yield* emit({ name: "lifecycle", step: "seed", stores: killAccounts.map(([account, generation]) => existsSync(storeFile(root, account, generation))) });
  });

const haltStep = (root: string, variant: Variant, halt: Halt) =>
  persistent(
    root,
    variant,
    false,
    (handles, fence) =>
      Effect.gen(function* () {
        if (halt === "after-mutation") {
          yield* handles.borrow("a", ({ mirror }) => mirror.put(observation("after-mutation", "after mutation zebra")));
          yield* halted(halt);
          yield* fence`INSERT INTO receipt (account, marker, source) VALUES ('a', 'after-mutation', 'acknowledged')`;
          return;
        }
        const ready = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
        yield* Effect.forkChild(held(handles, "a", ready[0], false));
        yield* Deferred.await(ready[0]);
        yield* Effect.forkChild(held(handles, "a", ready[1], true));
        yield* Deferred.await(ready[1]);
        yield* handles.retire("a", "Disconnected");
      }),
    (point) => (halt === "before-quiescence" && point === "fenced" ? halted(halt) : Effect.void),
  );

const restartStep = (root: string, variant: Variant) =>
  persistent(root, variant, false, (handles, fence) =>
    Effect.gen(function* () {
      const lifetime = yield* fence<{ readonly account: string; readonly state: string; readonly epoch: number }>`SELECT account, state, epoch FROM lifetime ORDER BY account`;
      const receiptsBefore = yield* fence<{ readonly marker: string; readonly source: string }>`SELECT marker, source FROM receipt WHERE account = 'a'`;
      const beforeConnect = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))));
      yield* handles.connect("a");
      const mutated = yield* handles.borrow("a", ({ sql }) => sql<{ readonly n: number }>`SELECT count(*) AS n FROM entity WHERE id = 'after-mutation'`);
      const afterMutation = mutated[0]?.n ?? 0;
      if (afterMutation > 0 && !receiptsBefore.some(({ marker }) => marker === "after-mutation")) yield* fence`INSERT INTO receipt (account, marker, source) VALUES ('a', 'after-mutation', 'reconciled')`;
      const receipts = yield* fence<{ readonly marker: string; readonly source: string }>`SELECT marker, source FROM receipt WHERE account = 'a'`;
      const a = yield* marker(handles, "a", "g1");
      const heldWrite = yield* handles.borrow("a", ({ mirror }) => mirror.get("message", "held-write-a"));
      const b = yield* marker(handles, "b", "g1");
      const bWrite = outcome(yield* Effect.exit(handles.borrow("b", ({ mirror }) => mirror.put(observation("after-restart", "after restart")))));
      yield* emit({ name: "lifecycle", step: "restart-check", variant, lifetime, beforeConnect, afterMutation, receipts, a, heldWriteAbsent: heldWrite === undefined, b, bWrite });
    }),
  );

const storeSelection = (root: string, account: string, generation: string) => {
  const file = storeFile(root, account, generation);
  return [file, `${file}-wal`, `${file}-shm`, keyFile(root, account, generation)];
};

const eraseStep = (root: string, variant: Variant, halt: Halt | undefined, retry: boolean) =>
  persistent(root, variant, false, (handles, fence) =>
    Effect.gen(function* () {
      const completed = (account: string, generation: string) =>
        Effect.gen(function* () {
          const [intent] = yield* fence<{ readonly removed: number | null }>`SELECT removed FROM erasure WHERE account = ${account} AND generation = ${generation}`;
          if (intent?.removed !== null && intent?.removed !== undefined) return 0;
          if (intent === undefined) yield* fence`INSERT INTO erasure (account, generation, selection, removed) VALUES (${account}, ${generation}, ${JSON.stringify(["store", "wal", "shm", "credential"])}, NULL)`;
          if (halt === "after-intent") yield* halted(halt);
          yield* handles.retire(account, "Disconnected");
          let removed = 0;
          for (const file of storeSelection(root, account, generation)) {
            if (!existsSync(file)) continue;
            rmSync(file);
            removed++;
          }
          yield* fence`UPDATE erasure SET removed = ${removed} WHERE account = ${account} AND generation = ${generation}`;
          return removed;
        });
      const recovered = retry ? yield* completed("a", "g1") : 0;
      const requested = yield* completed("a", "g1");
      const b = yield* marker(handles, "b", "g1");
      const [receipt] = yield* fence<{ readonly removed: number | null }>`SELECT removed FROM erasure WHERE account = 'a' AND generation = 'g1'`;
      yield* emit({
        name: "lifecycle",
        step: retry ? "erase-retry" : "erase",
        variant,
        recovered,
        requested,
        receipt: receipt?.removed ?? null,
        aStore: existsSync(storeFile(root, "a", "g1")),
        aKey: existsSync(keyFile(root, "a", "g1")),
        aLog: existsSync(path.join(root, "a", "log.txt")),
        b,
      });
    }),
  );

const stepOf = (step: Step, root: string, variant: Variant, halt: Halt | undefined) => {
  switch (step) {
    case "cells":
      return Effect.andThen(cells(root, variant), variant === "rcmap" ? Effect.flatMap(Effect.exit(cellBare(path.join(root, "bare"))), (exit) => (Exit.isSuccess(exit) ? emit({ name: "lifecycle", variant: "bare", cell: "L0", ...exit.value.L0 }) : emit({ name: "lifecycle", variant: "bare", cell: "L0", passed: false, error: String(Cause.squash(exit.cause)) }))) : Effect.void);
    case "seed":
      return seedStep(root);
    case "halt":
      return haltStep(root, variant, halt ?? "before-quiescence");
    case "restart-check":
      return restartStep(root, variant);
    case "erase":
      return eraseStep(root, variant, halt, false);
    case "erase-retry":
      return eraseStep(root, variant, undefined, true);
  }
};

export const probeLifecycle = Command.make(
  "lifecycle",
  {
    store: Argument.String("store"),
    step: Argument.Literals("step", steps),
    variant: Flag.Literals("variant", variants).pipe(Flag.withDefault("rcmap")),
    halt: Flag.Literals("halt", halts).pipe(Flag.optional),
    unqualifiedIcu: Flag.Boolean("unqualified-icu").pipe(Flag.withDefault(false)),
  },
  ({ store, step, variant, halt, unqualifiedIcu }) =>
    stepOf(step, path.resolve(store), variant, Option.getOrUndefined(halt)).pipe(
      Effect.provide(Layer.mergeAll(carrierInstalled, unqualifiedIcu ? Layer.suspend(() => unicodeAt(installedUnicode())) : unicodeInstalled, Reactivity.layer)),
      Effect.tapCause((cause) => emit({ name: "lifecycle", step, variant, error: String(Cause.squash(cause)) })),
    ),
);

