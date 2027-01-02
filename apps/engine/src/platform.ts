import { lstatSync, rmSync } from "node:fs";
import path from "node:path";
import type { DataDeletion, FilesChoice } from "@ownmcp.dev/contracts/account-data";
import type { CatalogError, StoreName } from "@ownmcp.dev/contracts/errors";
import { type CheckedStore, LostState } from "@ownmcp.dev/contracts/storage";
import type { CursorExpired } from "@ownmcp.dev/core/activity";
import { type AttemptRecord, type LookupFailure, recordOf } from "@ownmcp.dev/core/attempt";
import { scopeOf } from "@ownmcp.dev/core/grant";
import { type Journal, makeJournal, type RecordedWrites, renewedAtIn, type StoredAttempt } from "@ownmcp.dev/core/journal";
import { MirrorAnswers, rowFenceOf } from "@ownmcp.dev/core/mirror-answers";
import { MirrorPages } from "@ownmcp.dev/core/mirror-pages";
import { CarrierUnavailable } from "@ownmcp.dev/mirror/carrier";
import { Credentials, isMalformed, ready as keyringReady, removedWith, type StoreState, storeStateOf } from "@ownmcp.dev/mirror/credential";
import type { CaptureOwner, CaptureSelection, Fence, Unnamed } from "@ownmcp.dev/mirror/fence";
import { keyringLocked, StoreLocked as Lock } from "@ownmcp.dev/mirror/gate";
import type { FenceCheck, Verdict } from "@ownmcp.dev/mirror/mirror";
import { type StorageFull, storageFull } from "@ownmcp.dev/mirror/storage-authority";
import { type Aging, CaptureRefused, type Captures, type OwnerSummary, type RecordingSummary } from "@ownmcp.dev/mirror/capture";
import type { ClassHeld } from "@ownmcp.dev/mirror/erase";
import { cannotOpen, creationLimitOf, diagnosed, writeLimitIn } from "@ownmcp.dev/mirror/storage-limit";
import { mirrorStore, StoreRefused } from "@ownmcp.dev/mirror/store";
import { UnicodeUnavailable } from "@ownmcp.dev/mirror/unicode";
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Result, Schema, Scope, Semaphore } from "effect";
import { type SqlClient, SqlError } from "effect/sql";
import { type Deletions, deletionsAt, type ShownFiles } from "./account-erasers.ts";
import { AccountRegistry } from "./accounts.ts";
import { WriteHistory, type Written, WriteJournal, WrittenTools } from "./admission.ts";
import { makeAnswers } from "./answers.ts";
import { described, hasAccounts, isNewer, isStorageFull, isStoreMissing, type JournalServices, layerMirror, lossOf, Mirror, mirrorLine, type MirrorPlace, type MirrorState, type StartedMirror, type StoreClosed, storeLockedBy, storeMissing } from "./daemon.ts";
import { journalFile, mirrorLayout, registryFile, settingsFile } from "./mirror-layout.ts";

export { journalFile, settingsFile };

const lookLimit = "4 seconds";

export class JournalReplaced extends Schema.TaggedError<JournalReplaced>()("JournalReplaced", {}) {}

export type Readiness = StoreState | "absent" | "missing";

export type JournalStatus = { readonly readiness: Readiness; readonly cause?: unknown };

const storeLocked: StoreClosed = { _tag: "StoreLocked" };

const outcomeUnknown: LookupFailure = { _tag: "OutcomeUnknown" };

type Use<S, Refusal> = <A, E, R>(work: (store: S) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | Refusal, R>;

type Held<S, Refusal = StoreClosed> = { readonly status: Effect.Effect<JournalStatus>; readonly use: Use<S, Refusal> };

export class DeviceJournal extends Context.Service<DeviceJournal, Held<Journal>>()("ownmcp/engine/DeviceJournal") {}

export class SettingsFile extends Context.Service<SettingsFile, Held<SqlClient.SqlClient, StoreClosed | StorageFull>>()("ownmcp/engine/SettingsFile") {}

export class DispatchJournal extends Context.Service<DispatchJournal, { readonly use: Use<Journal, StoreClosed | StorageFull> }>()("ownmcp/engine/DispatchJournal") {}

type Seen = Omit<CheckedStore, "store" | "renewedAt"> & { readonly store: StoreName; readonly file: string };

export type SeenStore = Seen & { readonly renewedAt: number | undefined };

export interface OwnerRecordings {
  readonly owner: CaptureOwner;
  readonly rows: ReadonlyArray<RecordingSummary>;
  readonly refused?: CaptureRefused["cause"];
}

export type Removal = "deleted" | "unknown" | "running" | { readonly held: ClassHeld["cause"] };

export class DeviceStores extends Context.Service<
  DeviceStores,
  {
    readonly ensure: Effect.Effect<void, CatalogError>;
    readonly openRegister: Effect.Effect<void, CatalogError>;
    readonly resume: Effect.Effect<void, StorageFull>;
    readonly create: (account: string, generation: string) => Effect.Effect<void, CatalogError>;
    readonly admit: (account: string, generation: string) => Effect.Effect<void, CatalogError>;
    readonly connect: (account: string, generation: string) => Effect.Effect<void, CatalogError>;
    readonly remove: (row: Unnamed) => Effect.Effect<void, CatalogError>;
    readonly retire: (account: string) => Effect.Effect<void>;
    readonly erase: (account: string, classes: ReadonlyArray<string>, choice?: FilesChoice) => Effect.Effect<Omit<DataDeletion, "account">, CatalogError>;
    readonly filesOf: (account: string) => Effect.Effect<ShownFiles, CatalogError>;
    readonly finish: (account: string) => Effect.Effect<boolean, CatalogError>;
    readonly captureOwners: Effect.Effect<ReadonlyArray<OwnerSummary>, CatalogError>;
    readonly recordingsIn: (isAsked: (owner: CaptureOwner) => boolean) => Effect.Effect<ReadonlyArray<OwnerRecordings>, CatalogError>;
    readonly eraseCaptures: (owner: CaptureSelection) => Effect.Effect<ClassHeld["cause"] | undefined, CatalogError>;
    readonly removeRecording: (owner: CaptureOwner, recording: string) => Effect.Effect<Removal, CatalogError>;
    readonly ageCaptures: (aging: Aging) => Effect.Effect<boolean, CatalogError>;
    readonly finishCaptures: Effect.Effect<boolean, CatalogError>;
    readonly unfinishedCaptures: Effect.Effect<void>;
    readonly look: Effect.Effect<ReadonlyArray<SeenStore>>;
    readonly renew: (store: StoreName) => Effect.Effect<void, CatalogError>;
  }
>()("ownmcp/engine/DeviceStores") {}

export type KeptRegistrations = { readonly seen: Effect.Effect<Option.Option<Seen>>; readonly reopen: Effect.Effect<void>; readonly renew: Effect.Effect<void, CatalogError>; readonly renewedAt: Effect.Effect<number | undefined> };

export const KeptRegistrations = Context.Reference<KeptRegistrations>("ownmcp/engine/KeptRegistrations", {
  defaultValue: () => ({ seen: Effect.succeedNone, reopen: Effect.void, renew: Effect.fail(notRenewed(noRegistrations)), renewedAt: Effect.succeed(undefined) }),
});

export const resumed = Effect.flatMap(Effect.serviceOption(DeviceStores), Option.match({ onNone: () => Effect.void, onSome: ({ resume }) => resume }));

export class FenceStore extends Context.Service<
  FenceStore,
  {
    readonly open: Effect.Effect<boolean>;
    readonly opened: Effect.Effect<void>;
    readonly use: <A>(work: (fence: Fence) => Effect.Effect<A, unknown>) => Effect.Effect<A, CatalogError>;
  }
>()("ownmcp/engine/FenceStore") {}

type Device = DeviceJournal["Service"];

type Identity = { readonly _tag: "Present"; readonly dev: bigint; readonly ino: bigint } | { readonly _tag: "Absent" } | { readonly _tag: "Unreadable"; readonly error: unknown };

const absentFile: Identity = { _tag: "Absent" };

const identityOf = (file: string): Identity => {
  try {
    const stats = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stats === undefined ? absentFile : { _tag: "Present", dev: stats.dev, ino: stats.ino };
  } catch (error) {
    return { _tag: "Unreadable", error };
  }
};

const sameIdentity = (recorded: Identity, now: Identity) => {
  switch (recorded._tag) {
    case "Present":
      return now._tag === "Present" && recorded.dev === now.dev && recorded.ino === now.ino;
    case "Absent":
      return now._tag === "Absent";
    case "Unreadable":
      return false;
  }
};

const openedAt = (file: string) => {
  let held: Identity | undefined;
  return { opened: () => void (held ??= identityOf(file)), replaced: () => held !== undefined && !sameIdentity(held, identityOf(file)), absent: () => identityOf(file)._tag === "Absent" };
};

const isLost = Schema.is(LostState);

const stateOf = ({ readiness, cause }: JournalStatus): CheckedStore["state"] => {
  switch (readiness) {
    case "absent":
      return "ready";
    case "ready":
    case "missing":
    case "key_missing":
      return readiness;
    case "unreadable":
      return isMalformed(cause) ? "key_malformed" : readiness;
    case "locked":
      return keyringLocked(cause) ? "locked" : "unknown";
    case "closed":
    case "unknown":
      return "unknown";
  }
};

const stateBy = (cause: unknown) => stateOf({ readiness: storeStateOf(Exit.fail(cause), true), cause });

type Sampled<S> = { readonly exit: Exit.Exit<S, unknown>; readonly identity: Identity };

type Services = Effect.Effect<Context.Context<JournalServices>, unknown, Scope.Scope>;

const stillMalformed = (before: boolean, error: unknown) => isMalformed(error) || (before && error instanceof Lock);

const isOfKey = (error: unknown) => isMalformed(error) || error instanceof Lock;

const failsOnKey = (exit: Exit.Exit<unknown, unknown>) => Exit.isFailure(exit) && isMalformed(Cause.squash(exit.cause));

const keyWith = <A, E>(services: Services, key: Effect.Effect<A, E, JournalServices>) => Effect.exit(Effect.scoped(Effect.flatMap(services, (context) => Effect.provideContext(key, context))));

export type Opener<S> = {
  readonly name: string;
  readonly key: Effect.Effect<unknown, unknown, JournalServices>;
  readonly store: "journal" | "settings" | "registrations";
  readonly create: (file: string) => Effect.Effect<void, unknown, JournalServices>;
  readonly renew: (file: string) => Effect.Effect<void, unknown, JournalServices>;
  readonly open: (file: string, generation: "retained", onDamage: () => void) => Effect.Effect<SqlClient.SqlClient, unknown, JournalServices | Scope.Scope>;
  readonly ready: (sql: SqlClient.SqlClient, file: string) => Effect.Effect<S, unknown>;
};

const journalStore = "the device journal";

const settingsStore = "the settings store";

const journalOpener = (place: MirrorPlace): Opener<Journal> => ({
  name: journalStore,
  key: place.stores.keys.journal,
  store: "journal",
  create: place.stores.created.journal,
  renew: place.stores.renewed.journal,
  open: place.stores.journal,
  ready: (sql, file) =>
    Effect.gen(function* () {
      const journal = makeJournal(sql);
      const recovered = yield* Effect.exit(journal.recover);
      if (Exit.isSuccess(recovered)) return journal;
      const error = Cause.squash(recovered.cause);
      const limit = yield* diagnosed(sql, file, error);
      return yield* Effect.fail(limit === undefined ? error : storageFull(journalStore, limit));
    }),
});

const settingsOpener = (place: MirrorPlace): Opener<SqlClient.SqlClient> => ({ name: settingsStore, key: place.stores.keys.settings, store: "settings", create: place.stores.created.settings, renew: place.stores.renewed.settings, open: place.stores.settings, ready: (sql) => Effect.succeed(sql) });

const opened = <S>(opener: Opener<S>, file: string, services: Services, onDamage: () => void): Effect.Effect<Sampled<S>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const identity = identityOf(file);
    if (identity._tag === "Unreadable") return { exit: Exit.fail(identity.error), identity };
    const exit = yield* Effect.exit(
      Scope.provide(
        Effect.gen(function* () {
          const sql = yield* Effect.provideContext(opener.open(file, "retained", onDamage), yield* services);
          if (identity._tag !== "Present" || !sameIdentity(identity, identityOf(file))) return yield* new JournalReplaced();
          return yield* opener.ready(sql, file);
        }),
        scope,
      ),
    );
    if (Exit.isFailure(exit)) yield* Scope.close(scope, exit);
    return { exit, identity };
  });

const createdBy = (way: "create" | "renew"): typeof opened => (opener, file, services, onDamage) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(Effect.flatMap(services, (context) => Effect.provideContext(opener[way](file), context)));
    return Exit.isSuccess(exit) ? yield* opened(opener, file, services, onDamage) : { exit: Exit.failCause(exit.cause), identity: absentFile };
  });

const recordingStore = "the recordings";

const recordingsRefused: { readonly [C in CaptureRefused["cause"]]: CatalogError } = {
  locked: { _tag: "StoreLocked" },
  keyMissing: { _tag: "StoreRefused", reason: "key_missing" },
  unreadable: { _tag: "StoreRefused", reason: "unreadable" },
  storeFull: storageFull(recordingStore, "pageCeiling"),
  diskFull: storageFull(recordingStore, "volume"),
};

export const refusedCapture = (cause: CaptureRefused["cause"]) => recordingsRefused[cause];

const catalogOf = (store: string, file: string, error: unknown): Effect.Effect<CatalogError> => {
  if (lossOf(error) !== undefined || isNewer(error)) return Effect.succeed(storeLockedBy(error));
  if (error instanceof StoreRefused) return Effect.succeed({ _tag: "StoreRefused" });
  if (error instanceof CaptureRefused) return Effect.succeed(refusedCapture(error.cause));
  if (error instanceof CarrierUnavailable) return Effect.succeed({ _tag: "CarrierUnavailable" });
  if (error instanceof UnicodeUnavailable) return Effect.succeed({ _tag: "UnicodeUnavailable" });
  if (isStorageFull(error)) return Effect.succeed(error);
  return Effect.map(creationLimitOf(file, error), (limit) => (limit === undefined ? storeLockedBy(error) : storageFull(store, limit)));
};

const reasonOf = (file: string, cause: unknown): Effect.Effect<CheckedStore["reason"]> => {
  if (isNewer(cause)) return Effect.succeed("newer_version");
  if (isStorageFull(cause)) return Effect.succeed("storage_full");
  return Effect.map(creationLimitOf(file, cause), (limit) => (limit === undefined ? null : "storage_full"));
};

export const opensLater = (file: string, cause: unknown) => {
  if (cause === undefined) return Effect.succeed(false);
  if (isStoreMissing(cause)) return Effect.succeed(identityOf(file)._tag !== "Absent");
  return cause instanceof Lock || isStorageFull(cause) || cannotOpen(cause) ? Effect.succeed(true) : Effect.map(creationLimitOf(file, cause), (limit) => limit !== undefined);
};

const refusedAs = (store: string, file: string) => (error: unknown) => Effect.flatMap(catalogOf(store, file, error), Effect.fail);

const sayingFull = (store: string, file: string) => {
  const said = <E>(cause: unknown, otherwise: Effect.Effect<never, E>): Effect.Effect<never, E | StorageFull> =>
    cause instanceof SqlError.SqlError ? Effect.flatMap(creationLimitOf(file, cause), (limit): Effect.Effect<never, E | StorageFull> => (limit === undefined ? otherwise : Effect.fail(storageFull(store, limit)))) : otherwise;
  return <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E | StorageFull, R> =>
    work.pipe(
      Effect.catch((error) => said(error, Effect.fail(error))),
      Effect.catchDefect((defect) => said(defect, Effect.die(defect))),
    );
};

export const noRegistrations = "No assistant signed in over the private network on this device, so there is no store to renew. Nothing was changed.";

export const notRenewed = (text: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: ["/store"] });

export const deviceAt = <S>(opener: Opener<S>, file: string, services: Services, inUse: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    const lifetime = yield* Effect.scope;
    const missing = storeMissing(opener.store);
    let current: Sampled<S> = { exit: Exit.fail(missing), identity: absentFile };
    let suspect = false;
    const status = Effect.gen(function* () {
      const { exit, identity } = current;
      const now = identityOf(file);
      if (now._tag === "Absent") return (Exit.isSuccess(exit) || (yield* inUse) ? { readiness: "missing", cause: missing } : { readiness: "absent" }) satisfies JournalStatus;
      const readiness = storeStateOf(exit, sameIdentity(identity, now));
      if (readiness === "ready" && suspect) return { readiness: "unknown" } satisfies JournalStatus;
      return (Exit.isFailure(exit) ? { readiness, cause: Cause.squash(exit.cause) } : { readiness }) satisfies JournalStatus;
    });
    const device: Held<S> = {
      status,
      use: <A, E, R>(work: (store: S) => Effect.Effect<A, E, R>) =>
        Effect.flatMap(status, ({ readiness, cause }: JournalStatus): Effect.Effect<A, E | StoreClosed, R> => (readiness === "ready" && Exit.isSuccess(current.exit) ? work(current.exit.value) : Effect.fail(storeLockedBy(cause)))),
    };
    const start = (from: typeof opened) =>
      Effect.suspend(() => {
        suspect = false;
        return Effect.map(Scope.provide(from(opener, file, services, () => void (suspect = true)), lifetime), (next) => {
          current = next;
        });
      });
    const rekeyed = Effect.map(keyWith(services, opener.key), (exit) => {
      if (Exit.isSuccess(exit) || !stillMalformed(true, Cause.squash(exit.cause))) current = { exit: Exit.fail(missing), identity: absentFile };
    });
    const retry = Effect.suspend(() => {
      if (Exit.isSuccess(current.exit)) return Effect.void;
      if (identityOf(file)._tag !== "Absent") return start(opened);
      return failsOnKey(current.exit) ? rekeyed : Effect.void;
    });
    yield* retry;
    const refusal = refusedAs(opener.name, file);
    const failure = Effect.sync(() => {
      const cause = Exit.isFailure(current.exit) ? Cause.squash(current.exit.cause) : missing;
      return cause === missing ? undefined : cause;
    });
    const reopen = Effect.gen(function* () {
      yield* retry;
      const { readiness, cause }: JournalStatus = yield* status;
      if (readiness !== "ready" && readiness !== "absent") return yield* refusal(cause);
    });
    const ensure = Effect.gen(function* () {
      if ((yield* status).readiness !== "absent") return yield* reopen;
      yield* start(createdBy("create"));
      if (Exit.isFailure(current.exit)) return yield* refusal(Cause.squash(current.exit.cause));
    });
    const seenAs = Effect.fnUntraced(function* (held: JournalStatus) {
      const state = failsOnKey(current.exit) ? "key_malformed" : stateOf(held);
      const restartFirst = Exit.isSuccess(current.exit) && state !== "ready";
      return { store: opener.store, file, state, reason: yield* reasonOf(file, held.cause), restartFirst, canRenew: isLost(state) && state !== "key_malformed" && !restartFirst } satisfies Seen;
    });
    const seen = Effect.flatMap(status, seenAs);
    const creation = Effect.gen(function* () {
      const cause = yield* failure;
      if (cause === undefined) return Option.none();
      const held: Seen = { ...(yield* seenAs({ readiness: storeStateOf(current.exit, true), cause })), canRenew: false };
      return Option.some({ cause, seen: held, refused: refusal(cause) });
    });
    const recheck = Effect.gen(function* () {
      const cause = yield* failure;
      if (isOfKey(cause)) {
        const exit = yield* keyWith(services, opener.key);
        const now = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
        current = { exit: Exit.fail(isOfKey(now) ? now : missing), identity: absentFile };
      } else if ((yield* creationLimitOf(file, cause)) !== undefined && writeLimitIn(path.dirname(file)) === undefined) current = { exit: Exit.fail(missing), identity: absentFile };
    });
    const renew = Effect.gen(function* () {
      yield* retry;
      const { state, restartFirst, canRenew }: Seen = yield* seen;
      if (restartFirst) return yield* Effect.fail(notRenewed("OwnMCP still has this file open. Nothing was changed. Quit OwnMCP and open it again, then try again."));
      if (state === "ready") return yield* Effect.fail(notRenewed("This store works, so nothing was changed."));
      if (!canRenew) return yield* refusal(Exit.isFailure(current.exit) ? Cause.squash(current.exit.cause) : undefined);
      yield* start(createdBy("renew"));
      if (Exit.isFailure(current.exit)) return yield* refusal(Cause.squash(current.exit.cause));
    });
    return { device, reopen, ensure, seen, renew, creation, recheck };
  });

const lookupIn =
  (device: Device, resume: Effect.Effect<void, StorageFull>) =>
  <A, E = LookupFailure>(absent: A, read: (journal: Journal) => Effect.Effect<A, E>) =>
    Effect.andThen(
      resume,
      Effect.flatMap(device.status, ({ readiness }) => (readiness === "absent" ? Effect.succeed(absent) : device.use(read))),
    );

const recorded = <A extends { readonly attempt: StoredAttempt }>(row: Option.Option<A>) =>
  Option.match(row, {
    onNone: () => Effect.succeed(Option.none<Omit<A, "attempt"> & { readonly record: AttemptRecord }>()),
    onSome: ({ attempt, ...rest }) => Effect.map(recordOf(Option.some(attempt)), Option.map((record) => ({ ...rest, record }))),
  });

const adapterOf = (device: Device, resume: Effect.Effect<void, StorageFull>): WriteJournal["Service"] => {
  const lookup = lookupIn(device, resume);
  return {
    find: (authority, intentId) =>
      lookup(Option.none(), (journal) =>
        Effect.flatMap(
          Effect.mapError(journal.attemptByIntent(authority.account, scopeOf(authority.principal), intentId), () => outcomeUnknown),
          recorded,
        ),
      ),
    resolve: (scope, attemptId) => lookup(Option.none(), (journal) => Effect.flatMap(Effect.mapError(journal.attemptInScope(scope, attemptId), () => outcomeUnknown), recorded)),
    list: (authority, limit) => lookup([], (journal) => Effect.mapError(journal.attemptsOf(authority.account, scopeOf(authority.principal), authority.tool, limit), () => outcomeUnknown)),
    renewedAt: lookup<number | undefined>(undefined, (journal) => Effect.mapError(journal.renewedAt, () => outcomeUnknown)),
  };
};

const writtenIn = (device: Device, resume: Effect.Effect<void, StorageFull>): WrittenTools => {
  const lookup = lookupIn(device, resume);
  return (scope, accounts) =>
    lookup<ReadonlyArray<Written>>([], (journal) =>
      Effect.forEach(accounts, (account) => Effect.map(journal.writtenTools(account, scope), (tools) => tools.map((tool) => ({ account, tool })))).pipe(
        Effect.map((written) => written.flat()),
        Effect.mapError(() => outcomeUnknown),
      ),
    );
};

const historyOf = (device: Device, resume: Effect.Effect<void, StorageFull>): WriteHistory => {
  const lookup = lookupIn(device, resume);
  return {
    page: (request) =>
      lookup<RecordedWrites, LookupFailure | CursorExpired>({ writes: [], cursor: null }, (journal) => Effect.catchTag(journal.writesOf(request), "SqlError", () => Effect.fail(outcomeUnknown))),
  };
};

const fencesOf =
  (device: Device): FenceCheck =>
  (rows) =>
    Effect.flatMap(device.status, ({ readiness }) =>
      readiness === "absent"
        ? Effect.succeed(rows.map((row): Verdict => (row.fenceEpoch === 0 ? "eligible" : "stale")))
        : device
            .use((journal) => journal.fences(rows.map((row) => ({ account: row.account, entity: rowFenceOf(row) }))))
            .pipe(
              Effect.map((states) => rows.map((row, at): Verdict => (states[at]?.open === false && states[at]?.epoch === row.fenceEpoch ? "eligible" : "stale"))),
              Effect.orElseSucceed(() => rows.map((): Verdict => "held")),
            ),
    );

const unfilled: MirrorAnswers["Service"] = { get: () => Effect.succeedNone, update: () => Effect.void };

const unpaged: MirrorPages["Service"] = { paged: () => Effect.void };

const reconciled = (registry: AccountRegistry, mirror: MirrorState) =>
  Effect.flatMap(Effect.isSuccess(registry.known), (read) =>
    read && mirror._tag === "Started" ? Effect.forEach(mirror.accounts.filter((account) => !mirror.refused.includes(account)), (account) => Effect.exit(mirror.handles.borrow(account, () => Effect.void)), { discard: true }) : Effect.void,
  );

const journalLine = ({ readiness, cause }: JournalStatus) => (readiness === "ready" || readiness === "absent" || cause === undefined ? `journal: ${readiness}` : `journal ${readiness}: ${described(cause)}`);

const lockIn = ({ readiness, cause }: JournalStatus) => (readiness === "locked" && cause instanceof Lock ? cause : undefined);

const inRegister = (mirror: MirrorState) => {
  if (mirror._tag !== "Started") return Effect.succeed(mirror._tag === "Unavailable");
  return Effect.match(mirror.fence.lifetimes, { onFailure: () => true, onSuccess: (rows) => rows.length > 0 });
};

export const layerPlatform = (place: MirrorPlace) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const lifetime = yield* Effect.scope;
      const registry = yield* AccountRegistry;
      const deletionsOf = yield* deletionsAt(place.installation);
      const { fence, fileOf, directoryOf } = mirrorLayout(place.installation);
      const services = yield* Effect.cached(Scope.provide(Layer.build(place.journalServices), lifetime));
      let register: Mirror["Service"] | undefined;
      const inUse = Effect.gen(function* () {
        return register === undefined || (yield* hasAccounts(registry, place.installation)) || (yield* inRegister(yield* register.current));
      });
      const journal = yield* deviceAt(journalOpener(place), journalFile(place.installation), services, inUse);
      const { device } = journal;
      const mirror = Context.get(yield* Layer.build(layerMirror(place, fencesOf(device), services)), Mirror);
      register = mirror;
      const initial = yield* mirror.current;
      const [registerFile, listFile] = [openedAt(fence), openedAt(registryFile(place.installation))];
      if (initial._tag === "Started") registerFile.opened();
      if (yield* Effect.isSuccess(registry.known)) listFile.opened();
      const registrations = yield* KeptRegistrations;
      const settings = yield* deviceAt(settingsOpener(place), settingsFile(place.installation), services, inUse);
      const status = yield* device.status;
      if (status.readiness === "ready") yield* reconciled(registry, initial);
      yield* Effect.logInfo(journalLine(status));
      let made: { readonly handles: StartedMirror["handles"]; readonly answers: ReturnType<typeof makeAnswers>; readonly decorated: (journal: Journal) => Journal } | undefined;
      const running = Effect.map(mirror.current, (state) => {
        if (made === undefined && state._tag === "Started") {
          const answers = makeAnswers({ handles: state.handles, journal: device });
          let decorated: Journal | undefined;
          made = { handles: state.handles, answers, decorated: (opened) => (decorated ??= answers.journalOf(opened)) };
        }
        return Option.fromUndefinedOr(made);
      });
      const answersOr = <A, E, R>(use: (made: ReturnType<typeof makeAnswers>) => Effect.Effect<A, E, R>, otherwise: Effect.Effect<A, E, R>) =>
        Effect.flatMap(running, Option.match({ onNone: () => otherwise, onSome: ({ answers }) => use(answers) }));
      const one = yield* Semaphore.make(1);
      let whole = initial._tag === "Started" && status.readiness === "ready";
      const joined = Effect.gen(function* () {
        const state = yield* mirror.current;
        if (whole || state._tag !== "Started" || (yield* device.status).readiness !== "ready") return;
        yield* reconciled(registry, state);
        yield* Effect.logInfo(mirrorLine(state));
        whole = true;
      });
      let registerKeyFails = false;
      const registerOpened = Effect.gen(function* () {
        if (registerFile.replaced() && !registerFile.absent()) return yield* Effect.fail(storeLocked);
        const state = yield* Effect.catch(mirror.ensure, (error) => {
          registerKeyFails = stillMalformed(registerKeyFails, error);
          return refusedAs("the account register", fence)(error);
        });
        registerKeyFails = false;
        registerFile.opened();
        return state;
      });
      const started = Effect.gen(function* () {
        const state = yield* registerOpened;
        yield* journal.ensure;
        yield* settings.ensure;
        yield* joined;
        return state;
      });
      const registerRekeyed = Effect.map(keyWith(services, place.stores.keys.fence), (exit) => {
        registerKeyFails = Exit.isFailure(exit) && stillMalformed(registerKeyFails, Cause.squash(exit.cause));
      });
      const reopened = one.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const closed = (yield* mirror.current)._tag === "Unavailable";
            const register = closed ? Effect.asVoid(registerOpened) : registerKeyFails ? registerRekeyed : Effect.void;
            const results = yield* Effect.forEach([register, journal.reopen, settings.reopen], (work) => Effect.result(work));
            yield* registrations.reopen;
            yield* joined;
            const full = results.find((result) => Result.isFailure(result) && isStorageFull(result.failure));
            if (full !== undefined) yield* Effect.fromResult(full);
          }),
        ),
      );
      const alone = <A>(work: (state: StartedMirror) => Effect.Effect<A, CatalogError>) => one.withPermits(1)(Effect.uninterruptible(Effect.flatMap(started, work)));
      const ensure = alone(() => Effect.void);
      const registerAlone = one.withPermits(1)(Effect.uninterruptible(Effect.tap(registerOpened, () => joined)));
      const lock = Effect.gen(function* () {
        const state = yield* mirror.current;
        if (state._tag === "Unavailable") return state.cause;
        return lockIn(yield* device.status) ?? lockIn(yield* settings.device.status);
      });
      const closed = Effect.gen(function* () {
        const state = yield* mirror.current;
        if (state._tag === "Unavailable" && (yield* opensLater(fence, state.cause))) return true;
        const journalWaits = yield* opensLater(journalFile(place.installation), (yield* device.status).cause);
        return journalWaits || (yield* opensLater(settingsFile(place.installation), (yield* settings.device.status).cause));
      });
      let forget: Effect.Effect<void> = Effect.void;
      const [shared, forgotten] = yield* Effect.cachedInvalidateWithTTL(
        Effect.gen(function* () {
          const { keyring } = Context.get(yield* services, Credentials);
          const state = yield* keyring;
          if (state._tag === "Ready") yield* reopened;
          return state;
        }).pipe(
          Effect.catch((error) => (isStorageFull(error) ? Effect.fail(error) : Effect.succeed(keyringReady))),
          Effect.ensuring(Effect.suspend(() => forget)),
        ),
        0,
      );
      forget = forgotten;
      const resume = Effect.flatMap(closed, (again) => (again ? Effect.asVoid(Effect.flatMap(Effect.forkIn(shared, lifetime), Fiber.join)) : Effect.void));
      const registerSeen = Effect.gen(function* () {
        const state = yield* mirror.current;
        const restartFirst = registerFile.replaced();
        const held = registerKeyFails && registerFile.absent() ? "key_malformed" : state._tag === "Unavailable" ? (registerFile.absent() ? "missing" : stateBy(state.cause)) : restartFirst ? "unknown" : "ready";
        return { store: "accounts", file: fence, state: held, reason: state._tag === "Unavailable" ? yield* reasonOf(fence, state.cause) : null, restartFirst, canRenew: false } satisfies Seen;
      });
      const listSeen = Effect.map(Effect.result(registry.known), (read): Seen => {
        const restartFirst = Result.isSuccess(read) && listFile.replaced();
        const error = Result.isFailure(read) ? read.failure : undefined;
        const lost = listFile.absent() ? "missing" : error?._tag === "StoreRefused" && error.reason === "unreadable" ? "unreadable" : "unknown";
        const reason = isStorageFull(error) ? "storage_full" : error?._tag === "StoreRefused" && error.reason === "newer_version" ? error.reason : null;
        return { store: "account_list", file: registryFile(place.installation), state: error === undefined && !restartFirst ? "ready" : lost, reason, restartFirst, canRenew: false };
      });
      const keyed = Effect.map(Effect.all([journal.seen, settings.seen, registerSeen, registrations.seen]), ([ofJournal, ofSettings, ofRegister, ofRegistrations]): ReadonlyArray<Seen> => [ofJournal, ofSettings, ofRegister, ...Option.toArray(ofRegistrations)]);
      const attempted = Effect.gen(function* () {
        const attempt = yield* Effect.forkIn(shared, lifetime);
        const ended = yield* Effect.timeoutOption(Fiber.await(attempt), lookLimit);
        if (Option.isNone(ended)) return "unknown";
        const keyring = Exit.isSuccess(ended.value) ? ended.value.value : keyringReady;
        return keyring._tag === "Ready" ? undefined : stateBy(new Lock({ cause: keyring.cause }));
      });
      const waits = ({ state, restartFirst }: Seen) => !restartFirst && (state === "locked" || state === "key_missing" || state === "unknown");
      const renewedAts: { readonly [S in StoreName]: Effect.Effect<number | undefined> } = {
        journal: Effect.orElseSucceed(device.use((opened) => opened.renewedAt), () => undefined),
        settings: Effect.orElseSucceed(settings.device.use(renewedAtIn), () => undefined),
        accounts: Effect.succeed(undefined),
        account_list: Effect.succeed(undefined),
        registrations: registrations.renewedAt,
      };
      const look = Effect.gen(function* () {
        const before = yield* keyed;
        const refused = before.some(({ state, restartFirst }) => state !== "ready" && !restartFirst) ? yield* attempted : undefined;
        const after = (yield* keyed).map((held) => (refused !== undefined && waits(held) ? { ...held, state: refused } : held));
        const barred = refused !== undefined || after.some(({ state }) => state === "locked");
        return yield* Effect.forEach([...after, yield* listSeen], (held) => Effect.map(renewedAts[held.store], (renewedAt) => ({ ...held, canRenew: held.canRenew && !barred, renewedAt })));
      });
      const deleting = <A>({ handles, fence: register, captures, files }: StartedMirror, use: (deletions: Deletions) => Effect.Effect<A, unknown>) =>
        Effect.catch(
          Effect.flatMap(services, (context) => use(deletionsOf(handles, register, Context.get(context, Credentials), registry, captures, files))),
          refusedAs("the account register", fence),
        );
      const inCaptures = <A>(none: A, use: (captures: Captures) => Effect.Effect<A, unknown>) =>
        Effect.flatMap(mirror.current, (state) => (state._tag === "Absent" ? Effect.succeed(none) : Effect.flatMap(registerAlone, ({ captures }) => Effect.catch(use(captures), refusedAs("the account register", fence)))));
      const stores: DeviceStores["Service"] = {
        ensure,
        openRegister: Effect.asVoid(registerAlone),
        resume,
        create: (account, generation) =>
          alone(({ handles }) => {
            const file = fileOf(account, generation);
            if (identityOf(file)._tag === "Present") return Effect.void;
            const retired = Effect.catchDefect(handles.retire(account, "Disconnected"), Effect.fail);
            const made = Effect.flatMap(services, (context) => Effect.provideContext(place.stores.created.mirror(account, generation)(file), context));
            return Effect.catch(Effect.andThen(retired, made), refusedAs(mirrorStore(account), file));
          }),
        admit: (account, generation) => alone(({ handles }) => Effect.mapError(handles.admit(account, generation), storeLockedBy)),
        connect: (account, generation) => alone(({ handles }) => Effect.andThen(handles.admit(account, generation), handles.connect(account, generation)).pipe(Effect.catchDefect(Effect.fail), Effect.catch(refusedAs(mirrorStore(account), fileOf(account, generation))))),
        remove: ({ store, generation }) =>
          alone(() => {
            if (store === null || generation === null) return Effect.void;
            const gone = Effect.gen(function* () {
              yield* Effect.try(() => rmSync(directoryOf(store), { recursive: true, force: true }));
              yield* removedWith(Context.get(yield* services, Credentials))({ purpose: "mirror", account: store, generation });
            });
            return Effect.catch(gone, refusedAs(mirrorStore(store), fileOf(store, generation)));
          }),
        retire: (account) => Effect.flatMap(running, Option.match({ onNone: () => Effect.void, onSome: ({ handles }) => handles.retire(account, "Disconnected") })),
        erase: (account, classes, choice) => Effect.flatMap(registerAlone, (state) => deleting(state, ({ erase }) => erase(account, classes, choice))),
        filesOf: (account) => Effect.flatMap(registerAlone, ({ files }) => Effect.catch(files.shown(account), refusedAs("the account register", fence))),
        finish: (account) => Effect.flatMap(mirror.current, (state) => (state._tag === "Started" ? deleting(state, ({ finish }) => finish(account)) : Effect.succeed(true))),
        captureOwners: inCaptures<ReadonlyArray<OwnerSummary>>([], ({ owners }) => owners),
        recordingsIn: (isAsked) =>
          inCaptures<ReadonlyArray<OwnerRecordings>>([], ({ owners, recordings }) =>
            Effect.flatMap(owners, (held) =>
              Effect.forEach(
                held.filter(({ owner }) => isAsked(owner)),
                ({ owner }) => Effect.match(recordings(owner), { onSuccess: (rows) => ({ owner, rows }), onFailure: ({ cause }) => ({ owner, rows: [], refused: cause }) }),
              ),
            ),
          ),
        eraseCaptures: (owner) =>
          inCaptures<ClassHeld["cause"] | undefined>(undefined, ({ erase }) => Effect.catch(Effect.as(erase(owner), undefined), (error) => (error._tag === "ClassHeld" ? Effect.succeed(error.cause) : Effect.fail(error)))),
        removeRecording: (owner, recording) =>
          inCaptures<Removal>("unknown", ({ remove }) => Effect.catch(remove(owner, recording), (error) => (error._tag === "ClassHeld" ? Effect.succeed({ held: error.cause }) : Effect.fail(error)))),
        ageCaptures: (aging) => inCaptures(true, ({ age }) => age(aging)),
        finishCaptures: Effect.flatMap(mirror.current, (state) => (state._tag === "Started" ? Effect.catch(state.captures.finish, refusedAs("the account register", fence)) : Effect.succeed(true))),
        unfinishedCaptures: Effect.flatMap(mirror.current, (state) => (state._tag === "Started" ? state.captures.unfinished : Effect.never)),
        look,
        renew: (store) => {
          if (store === "accounts" || store === "account_list")
            return Effect.fail(notRenewed(`This version of OwnMCP cannot start a new ${store === "accounts" ? fence : registryFile(place.installation)}. Nothing was changed. Put the file back, for example from a backup.`));
          const renewal = store === "registrations" ? registrations.renew : Effect.andThen((store === "journal" ? journal : settings).renew, joined);
          return one.withPermits(1)(Effect.uninterruptible(renewal));
        },
      };
      const fences: FenceStore["Service"] = {
        open: Effect.map(mirror.current, ({ _tag }) => _tag === "Started"),
        opened: mirror.opened,
        use: (work) => Effect.flatMap(mirror.current, (state) => (state._tag === "Started" ? Effect.catch(work(state.fence), refusedAs("the account register", fence)) : Effect.fail(storeLockedBy(state._tag === "Unavailable" ? state.cause : undefined)))),
      };
      const dispatching: DispatchJournal["Service"] = {
        use: (work) =>
          Effect.gen(function* () {
            yield* resume;
            const left = yield* lock;
            if (keyringLocked(left) || isStoreMissing(left) || lossOf(left) !== undefined) return yield* Effect.fail(storeLockedBy(left));
            const held = yield* running;
            if (Option.isNone(held)) return yield* Effect.fail(storeLocked);
            return yield* device.use((opened) => work(held.value.decorated(opened)));
          }).pipe(sayingFull(journalStore, journalFile(place.installation))),
      };
      const configuring: SettingsFile["Service"] = { status: settings.device.status, use: (work) => Effect.andThen(resume, settings.device.use(work)).pipe(sayingFull(settingsStore, settingsFile(place.installation))) };
      return Context.make(Mirror, mirror).pipe(
        Context.add(DeviceStores, stores),
        Context.add(FenceStore, fences),
        Context.add(DeviceJournal, device),
        Context.add(SettingsFile, configuring),
        Context.add(DispatchJournal, dispatching),
        Context.add(WriteJournal, adapterOf(device, resume)),
        Context.add(WrittenTools, writtenIn(device, resume)),
        Context.add(WriteHistory, historyOf(device, resume)),
        Context.add(MirrorAnswers, {
          get: (account, entity, key) => answersOr(({ answers }) => answers.get(account, entity, key), unfilled.get(account, entity, key)),
          update: (account, entity, key, next) => answersOr(({ answers }) => answers.update(account, entity, key, next), unfilled.update(account, entity, key, next)),
        }),
        Context.add(MirrorPages, { paged: (account, fill) => answersOr(({ pages }) => pages.paged(account, fill), unpaged.paged(account, fill)) }),
      );
    }),
  );
