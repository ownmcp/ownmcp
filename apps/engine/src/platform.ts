import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { type AttemptRecord, type LookupFailure, recordOf } from "@ownmcp/core/attempt";
import { scopeOf } from "@ownmcp/core/grant";
import { type Journal, makeJournal, type StoredAttempt } from "@ownmcp/core/journal";
import { MirrorAnswers, rowFenceOf } from "@ownmcp/core/mirror-answers";
import { MirrorPages } from "@ownmcp/core/mirror-pages";
import { type StoreState, storeStateOf } from "@ownmcp/mirror/credential";
import type { FenceCheck, Verdict } from "@ownmcp/mirror/mirror";
import { storageFull } from "@ownmcp/mirror/storage-authority";
import { diagnosed } from "@ownmcp/mirror/storage-limit";
import { Cause, Context, Effect, Exit, Layer, Option, Schema, Scope } from "effect";
import type { SqlClient } from "effect/sql";
import { WriteJournal } from "./admission.ts";
import { makeAnswers } from "./answers.ts";
import { described, type JournalServices, layerMirror, Mirror, type MirrorPlace, type MirrorState } from "./daemon.ts";

export const journalFile = (installation: string) => path.join(installation, "storage", "dispatch.sqlite");

export const settingsFile = (installation: string) => path.join(installation, "storage", "settings.sqlite");

export class JournalReplaced extends Schema.TaggedError<JournalReplaced>()("JournalReplaced", {}) {}

export type Readiness = StoreState | "absent";

export type JournalStatus = { readonly readiness: Readiness; readonly cause?: unknown };

type StoreLocked = Extract<LookupFailure, { readonly _tag: "StoreLocked" }>;

const storeLocked: StoreLocked = { _tag: "StoreLocked" };

const outcomeUnknown: LookupFailure = { _tag: "OutcomeUnknown" };

type Held<S> = {
  readonly status: Effect.Effect<JournalStatus>;
  readonly use: <A, E, R>(work: (store: S) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | StoreLocked, R>;
};

export class DeviceJournal extends Context.Service<DeviceJournal, Held<Journal>>()("ownmcp/engine/DeviceJournal") {}

export class SettingsFile extends Context.Service<SettingsFile, Held<SqlClient.SqlClient>>()("ownmcp/engine/SettingsFile") {}

export class DispatchJournal extends Context.Service<
  DispatchJournal,
  { readonly use: <A, E, R>(work: (journal: Journal) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | StoreLocked, R> }
>()("ownmcp/engine/DispatchJournal") {}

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

const fixed = <S>(readiness: "absent" | "unknown"): Held<S> => ({ status: Effect.succeed({ readiness }), use: () => Effect.fail(storeLocked) });

const deviceOf = <S>(file: string, exit: Exit.Exit<S, unknown>, identity: Identity): Held<S> => {
  const status = Effect.sync((): JournalStatus => {
    const readiness = storeStateOf(exit, sameIdentity(identity, identityOf(file)));
    return Exit.isFailure(exit) ? { readiness, cause: Cause.squash(exit.cause) } : { readiness };
  });
  return {
    status,
    use: <A, E, R>(work: (store: S) => Effect.Effect<A, E, R>) =>
      Effect.flatMap(status, ({ readiness }): Effect.Effect<A, E | StoreLocked, R> => (readiness === "ready" && Exit.isSuccess(exit) ? work(exit.value) : Effect.fail(storeLocked))),
  };
};

type Services = Effect.Effect<Context.Context<JournalServices>, unknown, Scope.Scope>;

type Opener<S> = {
  readonly open: (file: string, generation: "fresh" | "retained") => Effect.Effect<SqlClient.SqlClient, unknown, JournalServices | Scope.Scope>;
  readonly ready: (sql: SqlClient.SqlClient, file: string) => Effect.Effect<S, unknown>;
};

const journalOpener = (place: MirrorPlace): Opener<Journal> => ({
  open: place.stores.journal,
  ready: (sql, file) =>
    Effect.gen(function* () {
      const journal = makeJournal(sql);
      const recovered = yield* Effect.exit(journal.recover);
      if (Exit.isSuccess(recovered)) return journal;
      const error = Cause.squash(recovered.cause);
      const limit = yield* diagnosed(sql, file, error);
      return yield* Effect.fail(limit === undefined ? error : storageFull("the device journal", limit));
    }),
});

const settingsOpener = (place: MirrorPlace): Opener<SqlClient.SqlClient> => ({ open: place.stores.settings, ready: (sql) => Effect.succeed(sql) });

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
    const exit = yield* Effect.exit(
      Effect.gen(function* () {
        yield* Effect.try(() => mkdirSync(path.dirname(file), { recursive: true }));
        yield* Effect.scoped(Effect.provideContext(opener.open(file, "fresh"), yield* services));
      }),
    );
    return Exit.isSuccess(exit) ? yield* opened(opener, file, services) : deviceOf<S>(file, Exit.failCause(exit.cause), absentFile);
  });

const held = <S>(opener: Opener<S>, file: string, services: Services, missing: "create" | "absent" | "unknown") =>
  Effect.gen(function* () {
    const sample = identityOf(file);
    if (sample._tag === "Present") return yield* opened(opener, file, services);
    if (sample._tag === "Unreadable") return deviceOf<S>(file, Exit.fail(sample.error), sample);
    return missing === "create" ? yield* created(opener, file, services) : fixed<S>(missing);
  });

const lookup = <A>(device: Device, absent: A, read: (journal: Journal) => Effect.Effect<A, LookupFailure>) =>
  Effect.flatMap(device.status, ({ readiness }) => (readiness === "absent" ? Effect.succeed(absent) : device.use(read)));

const recorded = <A extends { readonly attempt: StoredAttempt }>(row: Option.Option<A>) =>
  Option.match(row, {
    onNone: () => Effect.succeed(Option.none<Omit<A, "attempt"> & { readonly record: AttemptRecord }>()),
    onSome: ({ attempt, ...rest }) => Effect.map(recordOf(Option.some(attempt)), Option.map((record) => ({ ...rest, record }))),
  });

const adapterOf = (device: Device): WriteJournal["Service"] => ({
  find: (authority, intentId) =>
    lookup(device, Option.none(), (journal) =>
      Effect.flatMap(
        Effect.mapError(journal.attemptByIntent(authority.account, scopeOf(authority.principal), intentId), () => outcomeUnknown),
        recorded,
      ),
    ),
  resolve: (scope, attemptId) => lookup(device, Option.none(), (journal) => Effect.flatMap(Effect.mapError(journal.attemptInScope(scope, attemptId), () => outcomeUnknown), recorded)),
  list: (authority, limit) => lookup(device, [], (journal) => Effect.mapError(journal.attemptsOf(authority.account, scopeOf(authority.principal), authority.tool, limit), () => outcomeUnknown)),
});

const fencesOf =
  (device: () => Device): FenceCheck =>
  (rows) =>
    Effect.flatMap(device().status, ({ readiness }) =>
      readiness === "absent"
        ? Effect.succeed(rows.map((row): Verdict => (row.fenceEpoch === 0 ? "eligible" : "stale")))
        : device()
            .use((journal) => journal.fences(rows.map((row) => ({ account: row.account, entity: rowFenceOf(row) }))))
            .pipe(
              Effect.map((states) => rows.map((row, at): Verdict => (states[at]?.open === false && states[at]?.epoch === row.fenceEpoch ? "eligible" : "stale"))),
              Effect.orElseSucceed(() => rows.map((): Verdict => "held")),
            ),
    );

const unfilled: MirrorAnswers["Service"] = { get: () => Effect.succeedNone, update: () => Effect.void };

const unpaged: MirrorPages["Service"] = { paged: () => Effect.void };

const reconciled = (mirror: MirrorState) =>
  mirror._tag === "Started" ? Effect.forEach(mirror.accounts.filter((account) => !mirror.refused.includes(account)), (account) => Effect.exit(mirror.handles.borrow(account, () => Effect.void)), { discard: true }) : Effect.void;

const journalLine = ({ readiness, cause }: JournalStatus) => (readiness === "ready" || readiness === "absent" || cause === undefined ? `journal: ${readiness}` : `journal ${readiness}: ${described(cause)}`);

const withoutFile = (mirror: MirrorState) => (mirror._tag === "Started" && mirror.accounts.length > 0 ? "create" : mirror._tag === "Unavailable" ? "unknown" : "absent");

export const layerPlatform = (place: MirrorPlace) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const file = journalFile(place.installation);
      const services = yield* Effect.cached(Layer.build(place.journalServices));
      const sample = identityOf(file);
      const retained = sample._tag === "Present" ? yield* opened(journalOpener(place), file, services) : sample._tag === "Unreadable" ? deviceOf<Journal>(file, Exit.fail(sample.error), sample) : undefined;
      let current = retained ?? fixed<Journal>("absent");
      const mirror = Context.get(yield* Layer.build(layerMirror(place, fencesOf(() => current), services)), Mirror);
      const missing = withoutFile(mirror);
      const device = retained ?? (missing === "create" ? yield* created(journalOpener(place), file, services) : fixed<Journal>(missing));
      const settings = yield* held(settingsOpener(place), settingsFile(place.installation), services, missing);
      current = device;
      const status = yield* device.status;
      if (status.readiness === "ready") yield* reconciled(mirror);
      yield* Effect.logInfo(journalLine(status));
      const made = mirror._tag === "Started" ? makeAnswers({ handles: mirror.handles, journal: device }) : undefined;
      let decorated: Journal | undefined;
      const dispatching: DispatchJournal["Service"] = {
        use: (work) => (made === undefined ? Effect.fail(storeLocked) : device.use((journal) => work((decorated ??= made.journalOf(journal))))),
      };
      return Context.make(Mirror, mirror).pipe(
        Context.add(DeviceJournal, device),
        Context.add(SettingsFile, settings),
        Context.add(DispatchJournal, dispatching),
        Context.add(WriteJournal, adapterOf(device)),
        Context.add(MirrorAnswers, made?.answers ?? unfilled),
        Context.add(MirrorPages, made?.pages ?? unpaged),
      );
    }),
  );
