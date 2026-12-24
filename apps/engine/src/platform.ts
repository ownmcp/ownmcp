import { lstatSync, rmSync } from "node:fs";
import path from "node:path";
import type { DataDeletion } from "@ownmcp/contracts/account-data";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { type AttemptRecord, type LookupFailure, recordOf } from "@ownmcp/core/attempt";
import { scopeOf } from "@ownmcp/core/grant";
import { type Journal, makeJournal, type StoredAttempt } from "@ownmcp/core/journal";
import { MirrorAnswers, rowFenceOf } from "@ownmcp/core/mirror-answers";
import { MirrorPages } from "@ownmcp/core/mirror-pages";
import { CarrierUnavailable } from "@ownmcp/mirror/carrier";
import { Credentials, removedWith, type StoreState, storeStateOf } from "@ownmcp/mirror/credential";
import type { Fence, Unnamed } from "@ownmcp/mirror/fence";
import { keyringLocked, StoreLocked as Lock } from "@ownmcp/mirror/gate";
import type { FenceCheck, Verdict } from "@ownmcp/mirror/mirror";
import { type StorageFull, storageFull } from "@ownmcp/mirror/storage-authority";
import { cannotOpen, creationLimitOf, diagnosed } from "@ownmcp/mirror/storage-limit";
import { mirrorStore, StoreRefused } from "@ownmcp/mirror/store";
import { UnicodeUnavailable } from "@ownmcp/mirror/unicode";
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Schema, Scope, Semaphore } from "effect";
import { type SqlClient, SqlError } from "effect/sql";
import { type Deletions, deletionsAt } from "./account-erasers.ts";
import { AccountRegistry } from "./accounts.ts";
import { type Written, WriteJournal, WrittenTools } from "./admission.ts";
import { makeAnswers } from "./answers.ts";
import { described, isStorageFull, type JournalServices, layerMirror, lostOnceSeen, Mirror, mirrorLine, type MirrorPlace, type MirrorState, type StartedMirror, storeLockedBy } from "./daemon.ts";
import { mirrorLayout } from "./mirror-layout.ts";

export const journalFile = (installation: string) => path.join(installation, "storage", "dispatch.sqlite");

export const settingsFile = (installation: string) => path.join(installation, "storage", "settings.sqlite");

export class JournalReplaced extends Schema.TaggedError<JournalReplaced>()("JournalReplaced", {}) {}

export type Readiness = StoreState | "absent";

export type JournalStatus = { readonly readiness: Readiness; readonly cause?: unknown };

type StoreLocked = Extract<LookupFailure, { readonly _tag: "StoreLocked" }>;

const storeLocked: StoreLocked = { _tag: "StoreLocked" };

const outcomeUnknown: LookupFailure = { _tag: "OutcomeUnknown" };

type Use<S, Refusal> = <A, E, R>(work: (store: S) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | Refusal, R>;

type Held<S, Refusal = StoreLocked> = { readonly status: Effect.Effect<JournalStatus>; readonly use: Use<S, Refusal> };

export class DeviceJournal extends Context.Service<DeviceJournal, Held<Journal>>()("ownmcp/engine/DeviceJournal") {}

export class SettingsFile extends Context.Service<SettingsFile, Held<SqlClient.SqlClient, StoreLocked | StorageFull>>()("ownmcp/engine/SettingsFile") {}

export class DispatchJournal extends Context.Service<DispatchJournal, { readonly use: Use<Journal, StoreLocked | StorageFull> }>()("ownmcp/engine/DispatchJournal") {}

export class DeviceStores extends Context.Service<
  DeviceStores,
  {
    readonly ensure: Effect.Effect<void, CatalogError>;
    readonly resume: Effect.Effect<void, StorageFull>;
    readonly create: (account: string, generation: string) => Effect.Effect<void, CatalogError>;
    readonly admit: (account: string, generation: string) => Effect.Effect<void, CatalogError>;
    readonly connect: (account: string, generation: string) => Effect.Effect<void, CatalogError>;
    readonly remove: (row: Unnamed) => Effect.Effect<void, CatalogError>;
    readonly retire: (account: string) => Effect.Effect<void>;
    readonly erase: (account: string, classes: ReadonlyArray<string>) => Effect.Effect<Omit<DataDeletion, "account">, CatalogError>;
    readonly finish: (account: string) => Effect.Effect<boolean, CatalogError>;
  }
>()("ownmcp/engine/DeviceStores") {}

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

type Sampled<S> = Held<S> & { readonly opened: boolean };

const fixed = <S>(readiness: "absent" | "unknown"): Sampled<S> => ({ opened: false, status: Effect.succeed({ readiness }), use: () => Effect.fail(storeLocked) });

const deviceOf = <S>(file: string, exit: Exit.Exit<S, unknown>, identity: Identity): Sampled<S> => {
  const status = Effect.sync((): JournalStatus => {
    const readiness = storeStateOf(exit, sameIdentity(identity, identityOf(file)));
    return Exit.isFailure(exit) ? { readiness, cause: Cause.squash(exit.cause) } : { readiness };
  });
  return {
    opened: Exit.isSuccess(exit),
    status,
    use: <A, E, R>(work: (store: S) => Effect.Effect<A, E, R>) =>
      Effect.flatMap(status, ({ readiness, cause }): Effect.Effect<A, E | StoreLocked, R> => (readiness === "ready" && Exit.isSuccess(exit) ? work(exit.value) : Effect.fail(storeLockedBy(cause)))),
  };
};

type Services = Effect.Effect<Context.Context<JournalServices>, unknown, Scope.Scope>;

type Opener<S> = {
  readonly name: string;
  readonly create: (file: string) => Effect.Effect<void, unknown, JournalServices>;
  readonly open: (file: string, generation: "retained") => Effect.Effect<SqlClient.SqlClient, unknown, JournalServices | Scope.Scope>;
  readonly ready: (sql: SqlClient.SqlClient, file: string) => Effect.Effect<S, unknown>;
};

const journalStore = "the device journal";

const settingsStore = "the settings store";

const journalOpener = (place: MirrorPlace): Opener<Journal> => ({
  name: journalStore,
  create: place.stores.created.journal,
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

const settingsOpener = (place: MirrorPlace): Opener<SqlClient.SqlClient> => ({ name: settingsStore, create: place.stores.created.settings, open: place.stores.settings, ready: (sql) => Effect.succeed(sql) });

const opened = <S>(opener: Opener<S>, file: string, services: Services) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const identity = identityOf(file);
    const exit = yield* Effect.exit(
      Scope.provide(
        Effect.gen(function* () {
          const sql = yield* Effect.provideContext(opener.open(file, "retained"), yield* services);
          if (identity._tag !== "Present" || !sameIdentity(identity, identityOf(file))) return yield* new JournalReplaced();
          return yield* opener.ready(sql, file);
        }),
        scope,
      ),
    );
    if (Exit.isFailure(exit)) yield* Scope.close(scope, exit);
    return deviceOf(file, exit, identity);
  });

const created = <S>(opener: Opener<S>, file: string, services: Services) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(Effect.flatMap(services, (context) => Effect.provideContext(opener.create(file), context)));
    return Exit.isSuccess(exit) ? yield* opened(opener, file, services) : deviceOf<S>(file, Exit.failCause(exit.cause), absentFile);
  });

type Missing = "create" | "absent" | "unknown";

const sampled = <S>(opener: Opener<S>, file: string, services: Services, missing: Missing) =>
  Effect.gen(function* () {
    const sample = identityOf(file);
    if (sample._tag === "Present") return yield* opened(opener, file, services);
    if (sample._tag === "Unreadable") return deviceOf<S>(file, Exit.fail(sample.error), sample);
    return missing === "create" ? yield* created(opener, file, services) : fixed<S>(missing);
  });

const catalogOf = (store: string, file: string, error: unknown): Effect.Effect<CatalogError> => {
  if (error instanceof StoreRefused) return Effect.succeed({ _tag: "StoreRefused", ...(error.reason === "KeyMissing" ? { reason: "key_missing" } : {}) });
  if (error instanceof CarrierUnavailable) return Effect.succeed({ _tag: "CarrierUnavailable" });
  if (error instanceof UnicodeUnavailable) return Effect.succeed({ _tag: "UnicodeUnavailable" });
  if (isStorageFull(error)) return Effect.succeed(error);
  return Effect.map(creationLimitOf(file, error), (limit) => (limit === undefined ? storeLockedBy(error) : storageFull(store, limit)));
};

const opensLater = (file: string, cause: unknown) => {
  if (cause === undefined) return Effect.succeed(false);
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

const deviceAt = <S>(opener: Opener<S>, file: string, services: Services) =>
  Effect.gen(function* () {
    const lifetime = yield* Effect.scope;
    let current: Sampled<S> = fixed("absent");
    const isLost = lostOnceSeen(Effect.sync(() => identityOf(file)._tag === "Absent"));
    yield* isLost;
    const device: Held<S> = { status: Effect.suspend(() => current.status), use: (work) => Effect.suspend(() => current.use(work)) };
    const start = (missing: Missing) =>
      Effect.map(Scope.provide(sampled(opener, file, services, missing), lifetime), (next) => {
        current = next;
      });
    yield* start("absent");
    const settle = (missing: Missing) => Effect.flatMap(device.status, ({ readiness }) => (readiness === "absent" ? start(missing) : Effect.void));
    const ensure = Effect.gen(function* () {
      const lost = yield* isLost;
      if (!current.opened && lost) return yield* Effect.fail(storeLocked);
      if (!current.opened) yield* start("create");
      const { readiness, cause } = yield* device.status;
      if (readiness !== "ready") return yield* refusedAs(opener.name, file)(cause);
    });
    return { device, settle, ensure };
  });

const lookupIn =
  (device: Device, resume: Effect.Effect<void, StorageFull>) =>
  <A>(absent: A, read: (journal: Journal) => Effect.Effect<A, LookupFailure>) =>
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

const withoutFile = (mirror: MirrorState) => (mirror._tag === "Started" && mirror.accounts.length > 0 ? "create" : mirror._tag === "Unavailable" ? "unknown" : "absent");

export const layerPlatform = (place: MirrorPlace) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const lifetime = yield* Effect.scope;
      const registry = yield* AccountRegistry;
      const deletionsOf = yield* deletionsAt(place.installation);
      const { fence, fileOf, directoryOf } = mirrorLayout(place.installation);
      const services = yield* Effect.cached(Scope.provide(Layer.build(place.journalServices), lifetime));
      const journal = yield* deviceAt(journalOpener(place), journalFile(place.installation), services);
      const { device } = journal;
      const mirror = Context.get(yield* Layer.build(layerMirror(place, fencesOf(device), services)), Mirror);
      const initial = yield* mirror.current;
      yield* journal.settle(withoutFile(initial));
      const settings = yield* deviceAt(settingsOpener(place), settingsFile(place.installation), services);
      yield* settings.settle(withoutFile(initial));
      const status = yield* device.status;
      if (status.readiness === "ready") yield* reconciled(registry, initial);
      yield* Effect.logInfo(journalLine(status));
      let made: { readonly answers: ReturnType<typeof makeAnswers>; readonly decorated: (journal: Journal) => Journal } | undefined;
      const running = Effect.map(mirror.current, (state) => {
        if (made === undefined && state._tag === "Started") {
          const answers = makeAnswers({ handles: state.handles, journal: device });
          let decorated: Journal | undefined;
          made = { answers, decorated: (opened) => (decorated ??= answers.journalOf(opened)) };
        }
        return Option.fromUndefinedOr(made);
      });
      const answersOr = <A, E, R>(use: (made: ReturnType<typeof makeAnswers>) => Effect.Effect<A, E, R>, otherwise: Effect.Effect<A, E, R>) =>
        Effect.flatMap(running, Option.match({ onNone: () => otherwise, onSome: ({ answers }) => use(answers) }));
      const one = yield* Semaphore.make(1);
      let whole = initial._tag === "Started" && status.readiness === "ready";
      const started = Effect.gen(function* () {
        const state = yield* Effect.catch(mirror.ensure, refusedAs("the account register", fence));
        yield* journal.ensure;
        yield* settings.ensure;
        if (whole) return state;
        yield* reconciled(registry, state);
        yield* Effect.logInfo(mirrorLine(state));
        whole = true;
        return state;
      });
      const alone = <A>(work: (state: StartedMirror) => Effect.Effect<A, CatalogError>) => one.withPermits(1)(Effect.uninterruptible(Effect.flatMap(started, work)));
      const ensure = alone(() => Effect.void);
      const lock = Effect.gen(function* () {
        const state = yield* mirror.current;
        if (state._tag === "Unavailable") return state.cause;
        return lockIn(yield* device.status) ?? lockIn(yield* settings.device.status);
      });
      const closed = Effect.gen(function* () {
        const state = yield* mirror.current;
        if (state._tag === "Unavailable") return yield* opensLater(fence, state.cause);
        const journalWaits = yield* opensLater(journalFile(place.installation), (yield* device.status).cause);
        return journalWaits || (yield* opensLater(settingsFile(place.installation), (yield* settings.device.status).cause));
      });
      let forget: Effect.Effect<void> = Effect.void;
      const [look, forgotten] = yield* Effect.cachedInvalidateWithTTL(
        Effect.gen(function* () {
          const { keyring } = Context.get(yield* services, Credentials);
          if ((yield* keyring)._tag === "Ready") yield* ensure;
        }).pipe(
          Effect.catch((error) => (isStorageFull(error) ? Effect.fail(error) : Effect.void)),
          Effect.ensuring(Effect.suspend(() => forget)),
        ),
        0,
      );
      forget = forgotten;
      const resume = Effect.flatMap(closed, (again) => (again ? Effect.flatMap(Effect.forkIn(look, lifetime), Fiber.join) : Effect.void));
      const deleting = <A>({ handles, fence: register }: StartedMirror, use: (deletions: Deletions) => Effect.Effect<A, unknown>) =>
        Effect.catch(
          Effect.flatMap(services, (context) => use(deletionsOf(handles, register, Context.get(context, Credentials), registry))),
          refusedAs("the account register", fence),
        );
      const stores: DeviceStores["Service"] = {
        ensure,
        resume,
        create: (account, generation) =>
          alone(() => {
            const file = fileOf(account, generation);
            if (identityOf(file)._tag === "Present") return Effect.void;
            const made = Effect.flatMap(services, (context) => Effect.provideContext(place.stores.created.mirror(account, generation)(file), context));
            return Effect.catch(made, refusedAs(mirrorStore(account), file));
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
        retire: (account) => Effect.flatMap(mirror.current, (state) => (state._tag === "Started" ? state.handles.retire(account, "Disconnected") : Effect.void)),
        erase: (account, classes) => Effect.flatMap(alone(Effect.succeed), (state) => deleting(state, ({ erase }) => erase(account, classes))),
        finish: (account) => Effect.flatMap(mirror.current, (state) => (state._tag === "Started" ? deleting(state, ({ finish }) => finish(account)) : Effect.succeed(true))),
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
            if (keyringLocked(left)) return yield* Effect.fail(storeLockedBy(left));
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
        Context.add(MirrorAnswers, {
          get: (account, entity, key) => answersOr(({ answers }) => answers.get(account, entity, key), unfilled.get(account, entity, key)),
          update: (account, entity, key, next) => answersOr(({ answers }) => answers.update(account, entity, key, next), unfilled.update(account, entity, key, next)),
        }),
        Context.add(MirrorPages, { paged: (account, fill) => answersOr(({ pages }) => pages.paged(account, fill), unpaged.paged(account, fill)) }),
      );
    }),
  );
