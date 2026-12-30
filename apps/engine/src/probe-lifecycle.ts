import { dlopen, FFIType } from "bun:ffi";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { Carrier, layerInstalled as carrierInstalled } from "@ownmcp.dev/mirror/carrier";
import { type CredentialRef, Credentials, found, keyFor, type Lookup, missing, ready, removal, unavailable } from "@ownmcp.dev/mirror/credential";
import { type ClassOutcome, makeEraser, ownedParts } from "@ownmcp.dev/mirror/erase";
import { type Fence, fenceMigrations, makeFence } from "@ownmcp.dev/mirror/fence";
import { type HandleKey, type Handles, type HolderOf, type Lifetime, type LifetimeEvent, makeHandles } from "@ownmcp.dev/mirror/lifetime";
import { makeMirror, mirrorMigrations, type Observation } from "@ownmcp.dev/mirror/mirror";
import { makeRotator, type RotationStep, selected } from "@ownmcp.dev/mirror/rotation";
import { search } from "@ownmcp.dev/mirror/search";
import { volumeGrowth } from "@ownmcp.dev/mirror/storage-authority";
import { open } from "@ownmcp.dev/mirror/store";
import { layerInstalled as unicodeInstalled, Unicode } from "@ownmcp.dev/mirror/unicode";
import { Cause, Console, Deferred, Effect, Exit, Fiber, Layer, Option, Predicate, RcMap, Schema, Scope, Semaphore } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";

const variants = ["rcmap", "scope"] as const;
type Variant = (typeof variants)[number];
const steps = ["cells", "seed", "halt", "restart-check", "erase", "erase-retry", "rotate", "rotate-check"] as const;
type Step = (typeof steps)[number];
const halts = [
  "before-quiescence",
  "after-mutation",
  "after-intent",
  "after-credential",
  "after-exported",
  "after-reopened",
  "after-verified",
  "after-renamed",
  "after-published",
  "after-removed",
] as const satisfies ReadonlyArray<string | `after-${RotationStep}`>;
type Halt = (typeof halts)[number];

type Native = Carrier["Service"];
type Connection = Parameters<Native["close"]>[0];
type Kind = LifetimeEvent | "open" | "close";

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
      const id = ids.get(connection) ?? "unknown#";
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
    remove: (ref: CredentialRef) => Effect.sync(() => (vault.keys.delete(refText(ref.account, ref.generation)) ? removal : missing)),
    keyring: Effect.succeed(ready),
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

const seedStore = (root: string, account: string, generation: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const file = storeFile(root, account, generation);
      mkdirSync(path.dirname(file), { recursive: true });
      const key = yield* keyFor({ purpose: "mirror", account, generation }, "fresh");
      const sql = yield* open({ path: file, key, identity: account, generation: "fresh", migrations: mirrorMigrations });
      const mirror = yield* makeMirror().pipe(Effect.provideService(SqlClient.SqlClient, sql));
      yield* mirror.put(observation(`marker-${account}-${generation}`, markerBody(account, generation)));
    }),
  );

const openFence = (root: string) =>
  Effect.gen(function* () {
    const file = path.join(root, "fence", "0", "fence.db");
    const fresh = !existsSync(file);
    if (fresh) mkdirSync(path.dirname(file), { recursive: true });
    const key = yield* keyFor({ purpose: "journal", account: "fence", generation: "0" }, fresh ? "fresh" : "retained");
    return makeFence(yield* open({ path: file, key, identity: "fence", generation: fresh ? "fresh" : "retained", migrations: fenceMigrations }));
  });

const fixtureAcquire = (root: string) => (key: HandleKey) =>
  Effect.gen(function* () {
    const value = yield* keyFor({ purpose: "mirror", account: key.account, generation: key.generation }, "retained");
    const sql = yield* open({ path: storeFile(root, key.account, key.generation), key: value, identity: key.account, generation: "retained", migrations: mirrorMigrations });
    const mirror = yield* makeMirror().pipe(Effect.provideService(SqlClient.SqlClient, sql));
    return { sql, read: sql, mirror } satisfies Lifetime;
  });

const scopeHolder: HolderOf = <E, R>(acquire: (key: HandleKey) => Effect.Effect<Lifetime, E, R | Scope.Scope>) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<Exclude<R, Scope.Scope>>();
    const entries = new Map<string, { readonly scope: Scope.Closeable; readonly fiber: Fiber.Fiber<Lifetime, E> }>();
    const lock = Semaphore.makeUnsafe(1);
    const text = (key: HandleKey) => `${key.account}/${key.generation}/${key.epoch}`;
    return {
      get: (key) =>
        Effect.flatMap(
          lock.withPermits(1)(
            Effect.gen(function* () {
              const known = entries.get(text(key));
              if (known !== undefined) return known.fiber;
              const scope = Scope.makeUnsafe();
              const fiber = yield* Effect.forkIn(acquire(key).pipe(Scope.provide(scope), Effect.provideContext(context)), scope);
              entries.set(text(key), { scope, fiber });
              return fiber;
            }),
          ),
          Fiber.join,
        ),
      release: (key) =>
        Effect.suspend(() => {
          const entry = entries.get(text(key));
          if (entry === undefined) return Effect.void;
          entries.delete(text(key));
          return Scope.close(entry.scope, Exit.void);
        }),
    };
  });

type Observe = (account: string) => Effect.Effect<void>;

const handlesOf = (root: string, variant: Variant, log: Log, fence: Fence, accounts: ReadonlyArray<readonly [string, string]>, atFence?: Observe) =>
  makeHandles({
    fence,
    accounts,
    acquire: fixtureAcquire(root),
    ...(variant === "scope" ? { holder: scopeHolder } : {}),
    ...(atFence === undefined ? {} : { atFence }),
    onEvent: (event, account, detail) => log.push(event, account, detail),
  });

const emit = (value: object) => Console.log(JSON.stringify(value));

const tagged = (value: unknown): value is { readonly _tag: string } => Predicate.hasProperty(value, "_tag") && typeof value._tag === "string";
const outcome = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success";
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isSome(error) && tagged(error.value)) return error.value._tag;
  return Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "defect";
};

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

type Progress = { started: number; failed: number; readonly done: Array<number> };

const sibling = (handles: Handles, account: string, stop: { stopped: boolean }, progress: Progress) =>
  Effect.gen(function* () {
    let n = 0;
    while (!stop.stopped) {
      const round = progress.started++;
      const id = `sibling-${n++}`;
      const exit = yield* Effect.exit(handles.borrow(account, ({ mirror }) => Effect.andThen(mirror.put(observation(id, "sibling write")), mirror.get("message", id))));
      if (Exit.isSuccess(exit) && exit.value !== undefined) progress.done.push(round);
      else progress.failed++;
      yield* Effect.sleep("1 millis");
    }
    return { ok: progress.done.length, failed: progress.failed };
  });

const whileRetiring = (progress: Progress, during: Array<boolean>): Observe => (account) =>
  account !== "a"
    ? Effect.void
    : Effect.gen(function* () {
        const mark = progress.started;
        const deadline = Date.now() + 5000;
        while (!progress.done.some((round) => round >= mark) && Date.now() < deadline) yield* Effect.sleep("1 millis");
        during.push(progress.done.some((round) => round >= mark) && progress.failed === 0);
      });

type Provided = Carrier | Unicode | Reactivity.Reactivity;

const latest: { log: Log | undefined } = { log: undefined };

const scenario = <A, E>(
  root: string,
  variant: Variant,
  refs: ReadonlyArray<readonly [string, string]>,
  accounts: ReadonlyArray<readonly [string, string]>,
  body: (handles: Handles, log: Log, vault: Vault) => Effect.Effect<A, E, Scope.Scope | Provided | Credentials>,
  atFence?: Observe,
) =>
  Effect.gen(function* () {
    rmSync(root, { recursive: true, force: true });
    const log = makeLog();
    latest.log = log;
    const vault = memoryVault([...refs, ["fence", "0"]]);
    const native = yield* Carrier;
    return yield* Effect.gen(function* () {
      yield* Effect.forEach(refs, ([account, generation]) => seedStore(root, account, generation), { discard: true });
      log.events.splice(0);
      const fence = yield* openFence(root);
      const result = yield* Effect.scoped(Effect.flatMap(handlesOf(root, variant, log, fence, accounts, atFence), (handles) => body(handles, log, vault)));
      return { result, log, vault };
    }).pipe(Effect.scoped, Effect.provideService(Carrier, counted(native, log)), Effect.provideService(Credentials, vaultCredentials(vault)));
  });

const exits = <A, E>(fibers: ReadonlyArray<Fiber.Fiber<A, E>>) => Effect.forEach(fibers, (fiber) => Effect.map(Fiber.await(fiber), outcome));

const cellDisconnect = (root: string, variant: Variant) => {
  const progress: Progress = { started: 0, failed: 0, done: [] };
  const during: Array<boolean> = [];
  return scenario(root, variant, [["a", "g1"], ["b", "g1"]], [["a", "g1"], ["b", "g1"]], (handles, log) =>
    Effect.gen(function* () {
      const shared = yield* Effect.all([handles.borrow("a", (lifetime) => Effect.succeed(lifetime.sql)), handles.borrow("a", (lifetime) => Effect.succeed(lifetime.sql))], { concurrency: 2 });
      const stop = { stopped: false };
      const b = yield* Effect.forkChild(sibling(handles, "b", stop, progress));
      const ready = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
      const one = yield* Effect.forkChild(held(handles, "a", ready[0], false));
      yield* Deferred.await(ready[0]);
      const two = yield* Effect.forkChild(held(handles, "a", ready[1], true));
      yield* Deferred.await(ready[1]);
      const retiring = yield* Effect.forkChild(handles.retire("a", "Disconnected"));
      yield* Effect.yieldNow;
      const racing = yield* Effect.forkChild(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1")));
      yield* Fiber.join(retiring);
      const status = handles.status("a");
      const borrowers = yield* exits([one, two, racing]);
      yield* handles.connect("a");
      const reopened = yield* marker(handles, "a", "g1");
      const heldWrite = yield* handles.borrow("a", ({ mirror }) => mirror.get("message", "held-write-a"));
      stop.stopped = true;
      const siblingResult = yield* Fiber.join(b);
      const order = { fence: first(log, "fence", "a"), interrupt: first(log, "interrupt", "a"), close: first(log, "close", "a"), published: first(log, "published", "a") };
      const nextOpen = first(log, "open", "a", order.published);
      return {
        "shared-handle": { passed: shared[0] === shared[1] && seqs(log, "open", "a").filter((seq) => seq < order.fence).length === 1, opensBeforeRetire: seqs(log, "open", "a").filter((seq) => seq < order.fence).length },
        "disconnect-order": {
          passed:
            borrowers.every((tag) => tag === "StoreRetired") &&
            status === "closed" &&
            order.fence >= 0 &&
            order.fence < order.interrupt &&
            order.interrupt < order.close &&
            order.close < order.published &&
            order.published < nextOpen &&
            liveAtMost(log, "a") === 1,
          borrowers,
          status,
          order: { ...order, nextOpen },
          liveAtMost: liveAtMost(log, "a"),
        },
        "reopened-marker": { passed: reopened.row && reopened.hits.includes("marker-a-g1") && heldWrite === undefined, reopened, heldWriteRolledBack: heldWrite === undefined },
        "sibling-progress": { passed: during.length === 1 && during[0] === true && siblingResult.failed === 0 && count(log, "open", "b") === 1, whileRetiring: during, sibling: siblingResult, opensB: count(log, "open", "b") },
      };
    }),
    whileRetiring(progress, during),
  );
};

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
      const [heldOutcome] = yield* exits([one]);
      const status = handles.status("a");
      const whileLocked = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))));
      vault.locked.delete("a");
      const unlocked = yield* Effect.exit(marker(handles, "a", "g1"));
      const order = { interrupt: first(log, "interrupt", "a"), published: first(log, "published", "a") };
      const closeBefore = seqs(log, "close", "a").filter((seq) => seq > order.interrupt && seq < order.published).length;
      const endBeforeClose = first(log, "borrow-end", "a", order.interrupt) < first(log, "close", "a", order.interrupt);
      return {
        "lock-retirement": {
          passed:
            unobserved === "StoreLocked" &&
            afterUnlock === "success" &&
            heldOutcome === "StoreRetired" &&
            status === "locked" &&
            whileLocked === "StoreRetired" &&
            Exit.isSuccess(unlocked) &&
            unlocked.value.row &&
            closeBefore === 1 &&
            endBeforeClose &&
            liveAtMost(log, "a") === 1,
          unobserved,
          afterUnlock,
          heldOutcome,
          status,
          whileLocked,
          unlocked: outcome(unlocked),
          closeBetweenInterruptAndPublish: closeBefore,
          endBeforeClose,
        },
      };
    }),
  );

const cellWriter = (root: string, variant: Variant) => {
  const progress: Progress = { started: 0, failed: 0, done: [] };
  const during: Array<boolean> = [];
  return scenario(root, variant, [["a", "g1"], ["b", "g1"]], [["a", "g1"], ["b", "g1"]], (handles, log) =>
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
      const b = yield* Effect.forkChild(sibling(handles, "b", stop, progress));
      yield* Deferred.await(enough);
      yield* handles.retire("a", "Disconnected");
      const [writerOutcome] = yield* exits([writer]);
      const afterClose = { wal: sizeOf("-wal"), shm: sizeOf("-shm") };
      yield* handles.connect("a");
      const present = yield* handles.borrow("a", ({ sql }) => Effect.map(sql<{ readonly id: string }>`SELECT id FROM entity WHERE id LIKE 'writer-%' ORDER BY entry`, (rows) => rows.map(({ id }) => id)));
      stop.stopped = true;
      const siblingResult = yield* Fiber.join(b);
      const missingAcks = acks.filter((id) => !present.includes(id));
      const extra = present.filter((id) => !acks.includes(id));
      return {
        "sidecar-files": { passed: whileOpen.wal > 0 && whileOpen.shm > 0, whileOpen, afterClose },
        "acknowledged-writes": { passed: writerOutcome === "StoreRetired" && missingAcks.length === 0 && extra.length <= 1, writerOutcome, acks: acks.length, present: present.length, missingAcks, extra },
        "sibling-progress": { passed: during.length === 1 && during[0] === true && siblingResult.failed === 0 && count(log, "open", "b") === 1, whileRetiring: during, sibling: siblingResult, opensB: count(log, "open", "b") },
      };
    }),
    whileRetiring(progress, during),
  );
};

const retainedReadable = (root: string, vault: Vault) =>
  Effect.scoped(
    Effect.gen(function* () {
      const key = vault.keys.get(refText("a", "g1"));
      const sql = yield* open({ path: storeFile(root, "a", "g1"), key, identity: "a", generation: "retained", migrations: mirrorMigrations });
      const rows = yield* sql<{ readonly body: string }>`SELECT body FROM entity WHERE id = 'marker-a-g1'`;
      return rows[0]?.body === markerBody("a", "g1");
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
    const readable = yield* Effect.exit(retainedReadable(root, ran.vault));
    const order = { g1Open: g1Open?.seq ?? -1, g1Close: g1Close?.seq ?? -1, g2Open: g2Open?.seq ?? -1 };
    const g1RetainedReadable = Exit.isSuccess(readable) && readable.value;
    return {
      result: { "generation-substitute": { passed: ran.result.before.row && ran.result.after.row && order.g1Close >= 0 && order.g1Close < order.g2Open && g1RetainedReadable, ...order, g1RetainedReadable } },
      log: ran.log,
    };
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
      const [second] = yield* exits([two]);
      return { "interrupted-opener": { passed: second === "success" && count(log, "open", "a") === 1, second, opens: count(log, "open", "a") } };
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
    const borrowers = yield* exits(fibers);
    const log = ran.log;
    const ordered = (account: string) => Math.max(...seqs(log, "borrow-end", account)) < Math.min(...seqs(log, "close", account));
    return {
      result: {
        "shutdown-order": {
          passed: borrowers.every((tag) => tag === "StoreRetired") && ordered("a") && ordered("b") && count(log, "open", "a") === count(log, "close", "a") && count(log, "open", "b") === count(log, "close", "b"),
          borrowers,
          a: { ends: seqs(log, "borrow-end", "a"), closes: seqs(log, "close", "a") },
          b: { ends: seqs(log, "borrow-end", "b"), closes: seqs(log, "close", "b") },
        },
      },
      log,
    };
  });

const cellBare = (root: string) =>
  Effect.gen(function* () {
    rmSync(root, { recursive: true, force: true });
    const log = makeLog();
    latest.log = log;
    const vault = memoryVault([["a", "g1"]]);
    const native = yield* Carrier;
    return yield* Effect.gen(function* () {
      yield* seedStore(root, "a", "g1");
      log.events.splice(0);
      const map = yield* RcMap.make({
        lookup: (account: string) =>
          Effect.gen(function* () {
            const key = yield* keyFor({ purpose: "mirror", account, generation: "g1" }, "retained");
            return yield* open({ path: storeFile(root, account, "g1"), key, identity: account, generation: "retained", migrations: mirrorMigrations });
          }),
        idleTimeToLive: "60 seconds",
      });
      const ready = yield* Deferred.make<void>();
      const one = yield* Effect.forkChild(Effect.scoped(Effect.andThen(RcMap.get(map, "a"), Effect.andThen(Deferred.succeed(ready, undefined), Effect.never))));
      yield* Deferred.await(ready);
      yield* RcMap.invalidate(map, "a");
      const second = yield* Effect.exit(Effect.scoped(Effect.flatMap(RcMap.get(map, "a"), (sql) => sql`SELECT count(*) AS n FROM entity`)));
      const most = liveAtMost(log, "a");
      yield* Fiber.interrupt(one);
      return { result: { "ungated-second-handle": { passed: most === 2 && Exit.isSuccess(second), hazard: most === 2, liveAtMost: most, opens: count(log, "open", "a") } }, log };
    }).pipe(Effect.scoped, Effect.provideService(Carrier, counted(native, log)), Effect.provideService(Credentials, vaultCredentials(vault)));
  });

type Report = Record<string, { readonly passed: boolean; readonly [detail: string]: unknown }>;

const cells = (root: string, variant: Variant) =>
  Effect.gen(function* () {
    const run = (label: string, effect: Effect.Effect<{ readonly result: Report; readonly log: Log }, unknown, Provided>, cellVariant: string = variant) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(Effect.timeoutOption(effect, "90 seconds"));
        const events = () => (latest.log?.events ?? []).map(({ seq, kind, account, detail }) => `${seq} ${kind} ${account} ${detail}`.trim());
        if (Exit.isFailure(exit)) {
          const squashed = Cause.squash(exit.cause);
          return yield* emit({ name: "lifecycle", variant: cellVariant, cell: label, passed: false, error: squashed instanceof Error ? (squashed.stack ?? squashed.message) : String(squashed), events: events() });
        }
        if (Option.isNone(exit.value)) return yield* emit({ name: "lifecycle", variant: cellVariant, cell: label, passed: false, error: "timed out after 90 s", events: events() });
        for (const [cell, value] of Object.entries(exit.value.value.result)) yield* emit({ name: "lifecycle", variant: cellVariant, cell, ...value });
        yield* emit({ name: "lifecycle-events", variant: cellVariant, scenario: label, events: events() });
      });
    yield* run("disconnect", cellDisconnect(path.join(root, variant, "disconnect"), variant));
    yield* run("lock", cellLock(path.join(root, variant, "lock"), variant));
    yield* run("writer", cellWriter(path.join(root, variant, "writer"), variant));
    yield* run("opener", cellOpener(path.join(root, variant, "opener"), variant));
    yield* run("substitute", cellSubstitute(path.join(root, variant, "substitute"), variant));
    yield* run("shutdown", cellShutdown(path.join(root, variant, "shutdown"), variant));
    if (variant === "rcmap") yield* run("bare", cellBare(path.join(root, "bare")), "bare");
  });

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

const persistent = <A, E>(root: string, variant: Variant, body: (handles: Handles, fence: Fence, vault: Vault) => Effect.Effect<A, E, Scope.Scope | Provided | Credentials>, atFence?: Observe) =>
  Effect.gen(function* () {
    const log = makeLog();
    const vault = yield* fileVault(root, killRefs, false);
    const native = yield* Carrier;
    return yield* Effect.gen(function* () {
      const fence = yield* openFence(root);
      return yield* Effect.scoped(Effect.flatMap(handlesOf(root, variant, log, fence, killAccounts, atFence), (handles) => body(handles, fence, vault)));
    }).pipe(Effect.scoped, Effect.provideService(Carrier, counted(native, log)), Effect.provideService(Credentials, vaultCredentials(vault)));
  });

const seedStep = (root: string) =>
  Effect.gen(function* () {
    rmSync(root, { recursive: true, force: true });
    const vault = yield* fileVault(root, killRefs, true);
    yield* Effect.gen(function* () {
      for (const [account, generation] of killAccounts) yield* seedStore(root, account, generation);
      writeFileSync(path.join(root, "a", "log.txt"), "unselected log of a");
      yield* Effect.scoped(openFence(root));
    }).pipe(Effect.provideService(Credentials, vaultCredentials(vault)));
    yield* emit({ name: "lifecycle", step: "seed", stores: killAccounts.map(([account, generation]) => existsSync(storeFile(root, account, generation))) });
  });

const haltStep = (root: string, variant: Variant, halt: Halt) =>
  persistent(
    root,
    variant,
    (handles, fence) =>
      Effect.gen(function* () {
        if (halt === "after-mutation") {
          yield* handles.borrow("a", ({ mirror }) => mirror.put(observation("after-mutation", "after mutation zebra")));
          yield* halted(halt);
          yield* fence.received("a", "after-mutation", "acknowledged");
          return;
        }
        const ready = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
        yield* Effect.forkChild(held(handles, "a", ready[0], false));
        yield* Deferred.await(ready[0]);
        yield* Effect.forkChild(held(handles, "a", ready[1], true));
        yield* Deferred.await(ready[1]);
        yield* handles.retire("a", "Disconnected");
      }),
    () => (halt === "before-quiescence" ? halted(halt) : Effect.void),
  );

const restartStep = (root: string, variant: Variant) =>
  persistent(root, variant, (handles, fence) =>
    Effect.gen(function* () {
      const lifetime = yield* fence.lifetimes;
      const receiptsBefore = yield* fence.receipts("a");
      const beforeConnect = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))));
      yield* handles.connect("a");
      const mutated = yield* handles.borrow("a", ({ sql }) => sql<{ readonly n: number }>`SELECT count(*) AS n FROM entity WHERE id = 'after-mutation'`);
      const afterMutation = mutated[0]?.n ?? 0;
      if (afterMutation > 0 && !receiptsBefore.some(({ marker }) => marker === "after-mutation")) yield* fence.received("a", "after-mutation", "reconciled");
      const receipts = yield* fence.receipts("a");
      const a = yield* marker(handles, "a", "g1");
      const heldWrite = yield* handles.borrow("a", ({ mirror }) => mirror.get("message", "held-write-a"));
      const b = yield* marker(handles, "b", "g1");
      const bWrite = outcome(yield* Effect.exit(handles.borrow("b", ({ mirror }) => mirror.put(observation("after-restart", "after restart")))));
      yield* emit({ name: "lifecycle", step: "restart-check", variant, lifetime, beforeConnect, afterMutation, receipts, a, heldWriteAbsent: heldWrite === undefined, b, bWrite });
    }),
  );

const removedBy = (outcomes: ReadonlyArray<ClassOutcome>) => outcomes.reduce((total, outcome) => total + (outcome._tag === "Erased" ? outcome.removed : 0), 0);

const eraseStep = (root: string, variant: Variant, halt: Halt | undefined, retry: boolean) =>
  persistent(root, variant, (handles, fence, vault) =>
    Effect.gen(function* () {
      const eraser = makeEraser({
        handles,
        fence,
        storeOf: (account, generation) => storeFile(root, account, generation),
        directoryOf: (account) => path.join(root, account),
        removeCredential: (ref) =>
          Effect.sync(() => {
            const file = keyFile(root, ref.account, ref.generation);
            vault.keys.delete(refText(ref.account, ref.generation));
            if (!existsSync(file)) return false;
            rmSync(file);
            return true;
          }),
        ...(halt === "after-intent" ? { afterIntent: () => halted(halt) } : {}),
      });
      const recovered = retry ? (yield* eraser.recovered).map(removedBy) : [];
      const receipt = retry ? yield* fence.erasure("a", "g1") : undefined;
      const requested = removedBy(yield* eraser.erase("a", ownedParts));
      const b = yield* marker(handles, "b", "g1");
      yield* emit({
        name: "lifecycle",
        step: retry ? "erase-retry" : "erase",
        variant,
        recovered: recovered.reduce((total, removed) => total + removed, 0),
        requested,
        receipt: receipt?.removed ?? null,
        aStore: existsSync(storeFile(root, "a", "g1")),
        aKey: existsSync(keyFile(root, "a", "g1")),
        aLog: existsSync(path.join(root, "a", "log.txt")),
        b,
      });
    }),
  );

const rotationRefs = [...killRefs, ["a", "g2"]] as const;

const removedKey = (root: string, vault: Vault) => (ref: CredentialRef) =>
  Effect.sync(() => {
    const file = keyFile(root, ref.account, ref.generation);
    vault.keys.delete(refText(ref.account, ref.generation));
    if (!existsSync(file)) return false;
    rmSync(file);
    return true;
  });

const rotating = <A, E>(root: string, halt: Halt | undefined, body: (handles: Handles, rotator: ReturnType<typeof makeRotator>, vault: Vault) => Effect.Effect<A, E, Scope.Scope | Provided | Credentials>) =>
  Effect.gen(function* () {
    const log = makeLog();
    const vault = yield* fileVault(root, rotationRefs, false);
    const native = yield* Carrier;
    const credentials = Credentials.of({
      ...vaultCredentials(vault),
      create: (ref, key) =>
        Effect.sync(() => {
          writeFileSync(keyFile(root, ref.account, ref.generation), key, { mode: 0o600, flag: "wx" });
          vault.keys.set(refText(ref.account, ref.generation), key);
          return found(key);
        }),
    });
    return yield* Effect.gen(function* () {
      const fence = yield* openFence(root);
      const generation = (yield* selected(path.join(root, "a")))?.generation ?? "g1";
      const growth = yield* volumeGrowth([root]);
      return yield* Effect.scoped(
        Effect.flatMap(handlesOf(root, "rcmap", log, fence, [["a", generation], ["b", "g1"]]), (handles) =>
          body(
            handles,
            makeRotator({
              handles,
              fence,
              migrations: mirrorMigrations,
              directoryOf: (account) => path.join(root, account),
              fileOf: (account, target) => storeFile(root, account, target),
              growth,
              removeCredential: removedKey(root, vault),
              at: (step) => (halt === `after-${step}` ? halted(halt) : Effect.void),
            }),
            vault,
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provideService(Carrier, counted(native, log)), Effect.provideService(Credentials, credentials));
  });

const rotateStep = (root: string, halt: Halt | undefined) =>
  rotating(root, halt, (_, rotator, vault) =>
    Effect.gen(function* () {
      const oldKey = vault.keys.get(refText("a", "g1"));
      const rotated = outcome(yield* Effect.exit(rotator.rotate("a", "g1", "g2")));
      const oldKeyOnNew = yield* Effect.scoped(open({ path: storeFile(root, "a", "g2"), key: oldKey, identity: "a", generation: "retained", migrations: mirrorMigrations })).pipe(
        Effect.match({ onFailure: (error) => (error._tag === "StoreRefused" ? error.reason : error._tag), onSuccess: () => "opened" }),
      );
      yield* emit({ name: "lifecycle", step: "rotate", rotated, oldKeyOnNew });
    }),
  );

const rotateCheckStep = (root: string) =>
  rotating(root, undefined, (handles, rotator) =>
    Effect.gen(function* () {
      const recovered = yield* rotator.recovered;
      yield* emit({
        name: "lifecycle",
        step: "rotate-check",
        recovered,
        selector: (yield* selected(path.join(root, "a")))?.generation ?? null,
        a: yield* marker(handles, "a", "g1"),
        stores: { g1: existsSync(storeFile(root, "a", "g1")), g2: existsSync(storeFile(root, "a", "g2")) },
        keys: { g1: existsSync(keyFile(root, "a", "g1")), g2: existsSync(keyFile(root, "a", "g2")) },
        b: yield* marker(handles, "b", "g1"),
      });
    }),
  );

const stepOf = (step: Step, root: string, variant: Variant, halt: Halt | undefined) => {
  switch (step) {
    case "cells":
      return cells(root, variant);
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
    case "rotate":
      return rotateStep(root, halt);
    case "rotate-check":
      return rotateCheckStep(root);
  }
};

export const probeLifecycle = Command.make(
  "lifecycle",
  {
    store: Argument.String("store"),
    step: Argument.Literals("step", steps),
    variant: Flag.Literals("variant", variants).pipe(Flag.withDefault("rcmap")),
    halt: Flag.Literals("halt", halts).pipe(Flag.optional),
  },
  ({ store, step, variant, halt }) =>
    stepOf(step, path.resolve(store), variant, Option.getOrUndefined(halt)).pipe(
      Effect.provide(Layer.mergeAll(carrierInstalled, unicodeInstalled, Reactivity.layer)),
      Effect.tapCause((cause) => emit({ name: "lifecycle", step, variant, error: String(Cause.squash(cause)) })),
    ),
);
