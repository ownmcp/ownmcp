import { mkdirSync } from "node:fs";
import path from "node:path";
import { Cause, Effect, Exit, Layer, Option, Predicate, type Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { Carrier } from "../carrier.ts";
import { type CredentialRef, Credentials, found, type Keyring, keyFor, type Lookup, missing, ready, removal, unavailable } from "../credential.ts";
import { type Fence, fenceMigrations, makeFence } from "../fence.ts";
import { type HandlesOptions, type LifetimeEvent, makeHandles, mirrorAcquire } from "../lifetime.ts";
import { makeMirror, mirrorMigrations, type Observation } from "../mirror.ts";
import { open } from "../store.ts";
import { Unicode } from "../unicode.ts";
import { unicode } from "./mirror-support.ts";
import { carrier, keyOf } from "./support.ts";

type Native = Carrier["Service"];
type Connection = Parameters<Native["close"]>[0];
type Kind = LifetimeEvent | "open" | "close";

export interface Event {
  readonly seq: number;
  readonly kind: Kind;
  readonly account: string;
  readonly detail: string;
}

export const makeLog = () => {
  const events: Array<Event> = [];
  const push = (kind: Kind, account: string, detail = "") => {
    events.push({ seq: events.length, kind, account, detail });
  };
  return { events, push };
};
export type Log = ReturnType<typeof makeLog>;

const accountOf = (file: string) => path.basename(path.dirname(path.dirname(file)));

export const counted = (native: Native, log: Log): Native => {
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

export const liveAtMost = (log: Log, account: string) => {
  let live = 0;
  let most = 0;
  for (const event of log.events) {
    if (event.account !== account) continue;
    if (event.kind === "open") most = Math.max(most, ++live);
    if (event.kind === "close") live--;
  }
  return most;
};
export const seqs = (log: Log, kind: Kind, account: string) => log.events.filter((event) => event.kind === kind && event.account === account).map(({ seq }) => seq);
export const first = (log: Log, kind: Kind, account: string, after = -1) => seqs(log, kind, account).find((seq) => seq > after) ?? -1;

export interface Vault {
  readonly keys: Map<string, Uint8Array>;
  readonly locked: Set<string>;
  readonly removals: Array<string>;
  readonly holds: Map<string, Effect.Effect<void>>;
  keyring: Keyring;
}

const refText = (account: string, generation: string) => `${account}/${generation}`;

export const vaultOf = (refs: ReadonlyArray<readonly [string, string]>): Vault => ({
  keys: new Map(refs.map(([account, generation], index) => [refText(account, generation), keyOf(40 + index)])),
  locked: new Set(),
  removals: [],
  holds: new Map(),
  keyring: ready,
});

export const vaultCredentials = (vault: Vault) =>
  Credentials.of({
    lookup: (ref: CredentialRef): Effect.Effect<Lookup> =>
      Effect.suspend(() => {
        const key = vault.keys.get(refText(ref.account, ref.generation));
        const looked = vault.locked.has(ref.account) ? unavailable("ItemLocked") : key === undefined ? missing : found(key);
        const hold = vault.holds.get(ref.account) ?? Effect.void;
        vault.holds.delete(ref.account);
        return Effect.as(hold, looked);
      }),
    create: (ref: CredentialRef, key: Uint8Array): Effect.Effect<Lookup> =>
      Effect.sync(() => {
        vault.keys.set(refText(ref.account, ref.generation), key);
        return found(key);
      }),
    remove: (ref: CredentialRef) =>
      Effect.sync(() => {
        vault.removals.push(refText(ref.account, ref.generation));
        return vault.keys.delete(refText(ref.account, ref.generation)) ? removal : missing;
      }),
    keyring: Effect.sync(() => vault.keyring),
  });

export const removeCredential = (vault: Vault) => (ref: CredentialRef) =>
  Effect.sync(() => {
    vault.removals.push(refText(ref.account, ref.generation));
    return vault.keys.delete(refText(ref.account, ref.generation));
  });

export const storeFile = (root: string, account: string, generation: string) => path.join(root, account, generation, "mirror.db");

export const observation = (id: string, body: string): Observation => ({
  kind: "message",
  id,
  scope: "granted",
  retention: { class: "log" },
  readAt: Date.now(),
  attribution: { author: null },
  body,
  revision: 1,
});

export const markerBody = (account: string, generation: string) => `lifecycle marker ${account} ${generation} zebra`;

export const seeded = (root: string, refs: ReadonlyArray<readonly [string, string]>) =>
  Effect.forEach(
    refs,
    ([account, generation]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const file = storeFile(root, account, generation);
          mkdirSync(path.dirname(file), { recursive: true });
          const key = yield* keyFor({ purpose: "mirror", account, generation }, "retained");
          const sql = yield* open({ path: file, key, identity: account, generation: "fresh", migrations: mirrorMigrations });
          const mirror = yield* makeMirror().pipe(Effect.provideService(SqlClient.SqlClient, sql));
          yield* mirror.put(observation(`marker-${account}-${generation}`, markerBody(account, generation)));
        }),
      ),
    { discard: true },
  );

export const fenceKey = keyOf(90);

export const openFence = (root: string, generation: "fresh" | "retained") =>
  Effect.gen(function* () {
    const file = path.join(root, "fence", "0", "fence.db");
    mkdirSync(path.dirname(file), { recursive: true });
    return makeFence(yield* open({ path: file, key: fenceKey, identity: "fence", generation, migrations: fenceMigrations }));
  });

export type Provided = Carrier | Credentials | Unicode | Reactivity.Reactivity;

export const provided = (log: Log, vault: Vault) =>
  Layer.mergeAll(Layer.succeed(Carrier)(counted(carrier, log)), Layer.succeed(Credentials)(vaultCredentials(vault)), Layer.succeed(Unicode)(unicode), Reactivity.layer);

export const runLifetime = <A, E>(log: Log, vault: Vault, effect: Effect.Effect<A, E, Provided | Scope.Scope>) => Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(provided(log, vault))));

export const handlesAt = (root: string, fence: Fence, accounts: ReadonlyArray<readonly [string, string]>, log: Log, overrides: Partial<HandlesOptions<unknown, Provided>> = {}) =>
  makeHandles<unknown, Provided>({ fence, accounts, acquire: mirrorAcquire((account, generation) => storeFile(root, account, generation), "linux"), onEvent: (event, account, detail) => log.push(event, account, detail), ...overrides });

export const outcome = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success";
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isSome(error) && Predicate.hasProperty(error.value, "_tag") && typeof error.value._tag === "string") return error.value._tag;
  return Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "defect";
};
