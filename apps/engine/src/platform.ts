import { lstatSync, rmSync } from "node:fs";
import path from "node:path";
import type { DataDeletion } from "@ownmcp/contracts/account-data";
import type { CatalogError, StoreName } from "@ownmcp/contracts/errors";
import type { MissingStore } from "@ownmcp/contracts/storage";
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
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Result, Schema, Scope, Semaphore } from "effect";
import { type SqlClient, SqlError } from "effect/sql";
import { type Deletions, deletionsAt } from "./account-erasers.ts";
import { AccountRegistry } from "./accounts.ts";
import { type Written, WriteJournal, WrittenTools } from "./admission.ts";
import { makeAnswers } from "./answers.ts";
import { described, hasAccounts, isStorageFull, isStoreMissing, type JournalServices, layerMirror, Mirror, mirrorLine, type MirrorPlace, type MirrorState, type StartedMirror, type StoreClosed, storeLockedBy, storeMissing } from "./daemon.ts";
import { mirrorLayout } from "./mirror-layout.ts";

export const journalFile = (installation: string) => path.join(installation, "storage", "dispatch.sqlite");

export const settingsFile = (installation: string) => path.join(installation, "storage", "settings.sqlite");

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
    readonly erase: (account: string, classes: ReadonlyArray<string>) => Effect.Effect<Omit<DataDeletion, "account">, CatalogError>;
    readonly finish: (account: string) => Effect.Effect<boolean, CatalogError>;
    readonly missing: Effect.Effect<ReadonlyArray<Omit<MissingStore, "lost">>>;
    readonly renew: (store: StoreName) => Effect.Effect<void, CatalogError>;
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

type Sampled<S> = { readonly exit: Exit.Exit<S, unknown>; readonly identity: Identity };

type Services = Effect.Effect<Context.Context<JournalServices>, unknown, Scope.Scope>;

type Opener<S> = {
  readonly name: string;
  readonly store: "journal" | "settings";
  readonly create: (file: string) => Effect.Effect<void, unknown, JournalServices>;
  readonly renew: (file: string) => Effect.Effect<void, unknown, JournalServices>;
  readonly open: (file: string, generation: "retained") => Effect.Effect<SqlClient.SqlClient, unknown, JournalServices | Scope.Scope>;
  readonly ready: (sql: SqlClient.SqlClient, file: string) => Effect.Effect<S, unknown>;
};

const journalStore = "the device journal";

const settingsStore = "the settings store";

const journalOpener = (place: MirrorPlace): Opener<Journal> => ({
  name: journalStore,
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

const settingsOpener = (place: MirrorPlace): Opener<SqlClient.SqlClient> => ({ name: settingsStore, store: "settings", create: place.stores.created.settings, renew: place.stores.renewed.settings, open: place.stores.settings, ready: (sql) => Effect.succeed(sql) });

const opened = <S>(opener: Opener<S>, file: string, services: Services): Effect.Effect<Sampled<S>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const identity = identityOf(file);
    if (identity._tag === "Unreadable") return { exit: Exit.fail(identity.error), identity };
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
    return { exit, identity };
  });

const createdBy = (way: "create" | "renew"): typeof opened => (opener, file, services) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(Effect.flatMap(services, (context) => Effect.provideContext(opener[way](file), context)));
    return Exit.isSuccess(exit) ? yield* opened(opener, file, services) : { exit: Exit.failCause(exit.cause), identity: absentFile };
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

const notRenewed = (text: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: ["/store"] });

const deviceAt = <S>(opener: Opener<S>, file: string, services: Services, inUse: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    const lifetime = yield* Effect.scope;
    const missing = storeMissing(opener.store);
    let current: Sampled<S> = { exit: Exit.fail(missing), identity: absentFile };
    const status = Effect.gen(function* () {
      const { exit, identity } = current;
      const now = identityOf(file);
      if (now._tag === "Absent") return (Exit.isSuccess(exit) || (yield* inUse) ? { readiness: "missing", cause: missing } : { readiness: "absent" }) satisfies JournalStatus;
      const readiness = storeStateOf(exit, sameIdentity(identity, now));
      return (Exit.isFailure(exit) ? { readiness, cause: Cause.squash(exit.cause) } : { readiness }) satisfies JournalStatus;
    });
    const device: Held<S> = {
      status,
      use: <A, E, R>(work: (store: S) => Effect.Effect<A, E, R>) =>
        Effect.flatMap(status, ({ readiness, cause }: JournalStatus): Effect.Effect<A, E | StoreClosed, R> => (readiness === "ready" && Exit.isSuccess(current.exit) ? work(current.exit.value) : Effect.fail(storeLockedBy(cause)))),
    };
    const start = (from: typeof opened) =>
      Effect.map(Scope.provide(from(opener, file, services), lifetime), (next) => {
        current = next;
      });
    const retry = Effect.suspend(() => (Exit.isSuccess(current.exit) || identityOf(file)._tag === "Absent" ? Effect.void : start(opened)));
    yield* retry;
    const refusal = refusedAs(opener.name, file);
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
    const lost = Effect.map(status, ({ readiness }) => (readiness === "missing" ? [{ store: opener.store, file, restartFirst: Exit.isSuccess(current.exit) }] : []));
    const renew = Effect.gen(function* () {
      const [found] = yield* lost;
      if (found === undefined) return yield* Effect.fail(notRenewed("This file is not missing, so nothing was changed. If you just put it back, quit OwnMCP and open it again."));
      if (found.restartFirst) return yield* Effect.fail(notRenewed("OwnMCP had this file open when it went missing. Nothing was changed. Quit OwnMCP and open it again, then try again."));
      yield* start(createdBy("renew"));
      if (Exit.isFailure(current.exit)) return yield* refusal(Cause.squash(current.exit.cause));
    });
    return { device, reopen, ensure, lost, renew };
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
        return register === undefined || (yield* hasAccounts(registry)) || (yield* inRegister(yield* register.current));
      });
      const journal = yield* deviceAt(journalOpener(place), journalFile(place.installation), services, inUse);
      const { device } = journal;
      const mirror = Context.get(yield* Layer.build(layerMirror(place, fencesOf(device), services)), Mirror);
      register = mirror;
      const initial = yield* mirror.current;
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
      const registerOpened = Effect.catch(mirror.ensure, refusedAs("the account register", fence));
      const started = Effect.gen(function* () {
        const state = yield* registerOpened;
        yield* journal.ensure;
        yield* settings.ensure;
        yield* joined;
        return state;
      });
      const reopened = one.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const register = (yield* mirror.current)._tag === "Unavailable" ? Effect.asVoid(registerOpened) : Effect.void;
            const results = yield* Effect.forEach([register, journal.reopen, settings.reopen], (work) => Effect.result(work));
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
      const [look, forgotten] = yield* Effect.cachedInvalidateWithTTL(
        Effect.gen(function* () {
          const { keyring } = Context.get(yield* services, Credentials);
          if ((yield* keyring)._tag === "Ready") yield* reopened;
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
        openRegister: Effect.asVoid(registerAlone),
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
        retire: (account) => Effect.flatMap(running, Option.match({ onNone: () => Effect.void, onSome: ({ handles }) => handles.retire(account, "Disconnected") })),
        erase: (account, classes) => Effect.flatMap(registerAlone, (state) => deleting(state, ({ erase }) => erase(account, classes))),
        finish: (account) => Effect.flatMap(mirror.current, (state) => (state._tag === "Started" ? deleting(state, ({ finish }) => finish(account)) : Effect.succeed(true))),
        missing: Effect.gen(function* () {
          const state = yield* mirror.current;
          const accounts = state._tag === "Unavailable" && isStoreMissing(state.cause) ? [{ store: "accounts" as const, file: fence, restartFirst: false }] : [];
          return [...(yield* journal.lost), ...(yield* settings.lost), ...accounts];
        }),
        renew: (store) =>
          store === "accounts"
            ? Effect.fail(notRenewed(`This version of OwnMCP cannot start a new ${fence}. Nothing was changed. Put the file back, for example from a backup.`))
            : one.withPermits(1)(Effect.uninterruptible(Effect.andThen((store === "journal" ? journal : settings).renew, joined))),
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
            if (keyringLocked(left) || isStoreMissing(left)) return yield* Effect.fail(storeLockedBy(left));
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
