import { createHmac } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { RunningWrites, type Switched, Wanted, writesSettled } from "@ownmcp.dev/actions/registry";
import { catalog, type CatalogError, type StoreName, type ToolResultError, toRefusal } from "@ownmcp.dev/contracts/errors";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { defaultProfile } from "@ownmcp.dev/contracts/profile";
import { checkGrant, type CurrentTool, grantDenied, listed, type Resource } from "@ownmcp.dev/core/grant";
import { journalMigrations, markRenewed, renewalTable } from "@ownmcp.dev/core/journal";
import type { PublishedTool } from "@ownmcp.dev/core/catalog";
import { limitMigrations } from "@ownmcp.dev/core/limit-store";
import { classOf } from "@ownmcp.dev/core/log";
import { scheduleMigrations } from "@ownmcp.dev/core/schedule-store";
import { type Front, openConnection, refuseConnection, useInterval } from "@ownmcp.dev/front/server";
import { type Captures, makeCaptures } from "@ownmcp.dev/mirror/capture";
import { type Carrier, CarrierUnavailable } from "@ownmcp.dev/mirror/carrier";
import { follow, makeWakes } from "@ownmcp.dev/mirror/changelog";
import { type CredentialRef, Credentials, isMalformed, isUnreadable, keyFor, newKeyFor, removedWith } from "@ownmcp.dev/mirror/credential";
import { keyringLocked, StoreLocked } from "@ownmcp.dev/mirror/gate";
import { type Fence, fenceMigrations, makeFence } from "@ownmcp.dev/mirror/fence";
import { type HandleKey, type Handles, makeHandles, mirrorAcquire } from "@ownmcp.dev/mirror/lifetime";
import { type FenceCheck, mirrorMigrations } from "@ownmcp.dev/mirror/mirror";
import { makeRotator } from "@ownmcp.dev/mirror/rotation";
import type { Growth, StorageFull } from "@ownmcp.dev/mirror/storage-authority";
import { create, type Migrations, open, StoreRefused } from "@ownmcp.dev/mirror/store";
import { type Unicode, UnicodeUnavailable } from "@ownmcp.dev/mirror/unicode";
import { readPreface, type Routed } from "@ownmcp.dev/protocol/interface";
import { Cause, Context, Deferred, Effect, Exit, Fiber, FiberSet, Layer, Option, PubSub, Result, Scope, Semaphore, Stream, SubscriptionRef } from "effect";
import type { HttpServerError } from "effect/http";
import type { Reactivity } from "effect/reactivity";
import { accountFilesOver, deletionsAt, type FilesOfAccounts, type FileStore } from "./account-erasers.ts";
import { AccountRegistry } from "./accounts.ts";
import { Accounts, PlatformTools } from "./admission.ts";
import { Occupied } from "./busy.ts";
import { ownTest } from "./clients/programs.ts";
import { Companions } from "./companion.ts";
import { FeedUpdatesOnStdio, makePairs, type Paired, UpToDate, upToDate } from "./control-link.ts";
import { withoutAccount } from "./dispatch.ts";
import { type Carrier as Delivery, CurrentCarrier, EventAuthority } from "./events/authority.ts";
import { stdioCarrier } from "./events/stdio-carrier.ts";
import { type Endpoint, endpoint } from "./endpoint.ts";
import { type Files, holdsFiles, installationGrowth, makeFiles } from "./files/store.ts";
import { limitedConnection, limitedEngine } from "./log.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { grantOf, hasSwitch } from "./policy.ts";
import { type Assistant, type Connection, Principal, Profiles, stdio, Stopping } from "./profiles.ts";
import { settledAtOpening } from "./publication-rule.ts";
import { Registrations } from "./registrations.ts";
import { type LocalServices, RpcSurface } from "./rpc.ts";
import { FromTheApp } from "./step-actions.ts";
import { makeStorage, type Storage } from "./storage.ts";
import { closeGrace, type Duplex, type SessionHandle, SessionTransport } from "./session.ts";
import type { IssuerStore } from "./tailscale-route/issuer/issuer.ts";
import { issuerMigrations } from "./tailscale-route/issuer/migrations.ts";
import type { Listener } from "./tailscale-route/listener.ts";
import { atOnce, type Options as RegistryOptions } from "./tailscale-route/registries.ts";
import { openRoute, type Route } from "./tailscale-route/route.ts";
import { Delivered, ReadingSession, type Session, sessionOf } from "./events/delivered.ts";
import { Feeds } from "./events/feed.ts";
import { besideLink, type Entrance, makeDelivery, underOneAnswer } from "./events/mcp-delivery.ts";
import { feedResources } from "./events/surface.ts";
import type { Toolbox } from "./tools.ts";
import { SupervisorChannel } from "./supervised.ts";
import { Transport } from "./transport.ts";
import { version } from "./version.ts";

const answersWithin = "4500 millis";

const refusalsWithin = "500 millis";

const closedWithin = "200 millis";

export const Broken = Context.Reference<Effect.Effect<void>>("ownmcp/engine/Broken", { defaultValue: () => Effect.never });

export type JournalServices = Carrier | Credentials | Reactivity.Reactivity;

export type MirrorServices = JournalServices | Unicode;

export const settingsMigrations = { ...scheduleMigrations, ...limitMigrations, "3_renewal": renewalTable };

type StoreKind = { readonly ref: CredentialRef; readonly identity: string; readonly migrations: Migrations };

const fenceKind: StoreKind = { ref: { purpose: "journal", account: "fence", generation: "0" }, identity: "fence", migrations: fenceMigrations };

const journalKind: StoreKind = { ref: { purpose: "journal", account: "dispatch", generation: "0" }, identity: "dispatch", migrations: journalMigrations };

const settingsKind: StoreKind = { ref: { purpose: "journal", account: "settings", generation: "0" }, identity: "settings", migrations: settingsMigrations };

const registrationsKind: StoreKind = { ref: { purpose: "issuer", account: "registrations", generation: "0" }, identity: "registrations", migrations: issuerMigrations };

const mirrorKind = (account: string, generation: string): StoreKind => ({ ref: { purpose: "mirror", account, generation }, identity: account, migrations: mirrorMigrations });

const opened = ({ ref, identity, migrations }: StoreKind) => (file: string, generation: "fresh" | "retained", onDamage: () => void = () => undefined) =>
  Effect.flatMap(keyFor(ref, generation), (key) => open({ path: file, key, identity, generation, migrations, onDamage }));

const created = ({ ref, identity, migrations }: StoreKind) => (file: string) => Effect.flatMap(keyFor(ref, "fresh"), (key) => create({ path: file, key, identity, migrations }));

const renewed = ({ ref, identity, migrations }: StoreKind) => (file: string) =>
  Effect.flatMap(newKeyFor(ref), ({ key, stored }) => create({ path: file, key, identity, migrations, renewing: true, prepared: (sql) => Effect.andThen(markRenewed(sql), stored) }));

const secretFor = (use: string, { ref }: StoreKind = fenceKind) => Effect.map(keyFor(ref, "retained"), (key) => new Uint8Array(createHmac("sha256", key).update(use).digest()));

export const stores = {
  mirror: (pathOf: (account: string, generation: string) => string, growth: Growth, fence?: FenceCheck, wake?: (account: string) => Effect.Effect<void>) => mirrorAcquire(pathOf, mirrorMigrations, growth, fence, wake),
  journal: opened(journalKind),
  settings: opened(settingsKind),
  registrations: opened(registrationsKind),
  created: {
    fence: created(fenceKind),
    journal: created(journalKind),
    settings: created(settingsKind),
    registrations: created(registrationsKind),
    mirror: (account: string, generation: string) => created(mirrorKind(account, generation)),
  },
  keys: { fence: keyFor(fenceKind.ref, "retained"), journal: keyFor(journalKind.ref, "retained"), settings: keyFor(settingsKind.ref, "retained"), registrations: keyFor(registrationsKind.ref, "retained") },
  contentSecret: secretFor("ownmcp sent contents", journalKind),
  renewed: { journal: renewed(journalKind), settings: renewed(settingsKind), registrations: renewed(registrationsKind) },
};

export type Stores = typeof stores;

export interface MirrorPlace {
  readonly installation: string;
  readonly stores: Stores;
  readonly journalServices: Layer.Layer<JournalServices, unknown>;
  readonly unicode: Layer.Layer<Unicode, unknown>;
  readonly fileStore?: (files: Files) => FileStore;
}

export type BuiltServices = Effect.Effect<Context.Context<JournalServices>, unknown, Scope.Scope>;

export type StartedMirror = { readonly _tag: "Started"; readonly fence: Fence; readonly handles: Handles; readonly wakes: PubSub.PubSub<string>; readonly positionSecret: Uint8Array; readonly storage: Storage; readonly captures: Captures; readonly files: FilesOfAccounts; readonly accounts: ReadonlyArray<string>; readonly refused: ReadonlyArray<string> };

export type MirrorState = { readonly _tag: "Absent" } | { readonly _tag: "Unavailable"; readonly detail: string; readonly cause: unknown } | StartedMirror;

const absent: MirrorState = { _tag: "Absent" };

const unavailableFor = (error: unknown): MirrorState => ({ _tag: "Unavailable", detail: described(error), cause: error });

type StoreMissing = Extract<CatalogError, { readonly _tag: "StoreMissing" }>;

export type StoreClosed = StoreMissing | Extract<CatalogError, { readonly _tag: "StoreLocked" | "StoreRefused" }>;

export const storeMissing = (store: StoreName): StoreMissing => ({ _tag: "StoreMissing", store });

export const isStoreMissing = (error: unknown): error is StoreMissing => typeof error === "object" && error !== null && "_tag" in error && error._tag === "StoreMissing";

const isKeyMissing = (error: unknown) => error instanceof StoreRefused && error.reason === "KeyMissing";

export const isNewer = (error: unknown) => error instanceof StoreRefused && error.reason === "FutureSchema";

export const lossOf = (error: unknown) => (isMalformed(error) ? "key_malformed" : isUnreadable(error) ? "unreadable" : isKeyMissing(error) ? "key_missing" : undefined);

export const storeLockedBy = (error: unknown): StoreClosed => {
  if (isStoreMissing(error)) return error;
  const reason = lossOf(error) ?? (isNewer(error) ? "newer_version" : undefined);
  if (reason !== undefined) return { _tag: "StoreRefused", reason };
  return keyringLocked(error) ? { _tag: "StoreLocked", keyringLocked: true } : { _tag: "StoreLocked" };
};

export class Mirror extends Context.Service<Mirror, { readonly current: Effect.Effect<MirrorState>; readonly opened: Effect.Effect<void>; readonly ensure: Effect.Effect<StartedMirror, unknown> }>()("ownmcp/engine/Mirror") {}

export const openFence = (installation: string, generation: "fresh" | "retained") =>
  Effect.gen(function* () {
    const { ref, identity, migrations } = fenceKind;
    const key = yield* keyFor(ref, generation);
    return makeFence(yield* open({ path: mirrorLayout(installation).fence, key, identity, generation, migrations }));
  });

export const reclaimSecret = secretFor("ownmcp reclaim ids");

export const positionSecret = secretFor("ownmcp event positions");

export const storageAt = (handles: Handles, fence: Fence, installation: string) =>
  Effect.map(reclaimSecret, (secret) => makeStorage({ handles, fence, installation, layout: mirrorLayout(installation), secret }));

const recovered = (handles: Handles, fence: Fence, growth: Growth, storage: Storage, captures: Captures, files: FilesOfAccounts, recoverFiles: Effect.Effect<void>, installation: string, registry: AccountRegistry) =>
  Effect.gen(function* () {
    const { directoryOf, fileOf } = mirrorLayout(installation);
    const credentials = yield* Credentials;
    const removeCredential = removedWith(credentials);
    const { finish } = (yield* deletionsAt(installation))(handles, fence, credentials, registry, captures, files);
    yield* Effect.exit(captures.recover);
    for (const account of yield* fence.erasures) yield* Effect.exit(finish(account));
    yield* recoverFiles;
    yield* Effect.exit(makeRotator({ handles, fence, migrations: mirrorMigrations, directoryOf, fileOf, growth, removeCredential: (ref) => Effect.orDie(removeCredential(ref)) }).recovered);
    yield* Effect.exit(storage.recovered);
    return [...new Set([...(yield* fence.pending), ...(yield* fence.rotations)].map((row) => row.account))];
  });

const hasFence = (installation: string) => Effect.sync(() => lstatSync(mirrorLayout(installation).fence, { throwIfNoEntry: false }) !== undefined);

const hasRecordedFiles = (installation: string) => Effect.sync(() => {
  const { captures, media } = mirrorLayout(installation);
  return holdsFiles(media) || (existsSync(captures) && readdirSync(captures, { recursive: true, withFileTypes: true }).some((entry) => entry.isFile()));
});

export const hasAccounts = ({ known }: Pick<AccountRegistry, "known">, installation: string) =>
  Effect.flatMap(Effect.match(known, { onFailure: () => true, onSuccess: (rows) => rows.length > 0 }), (held) => (held ? Effect.succeed(true) : hasRecordedFiles(installation)));

const registerMissing = storeMissing("accounts");

const tellingLostKeys = (acquire: ReturnType<Stores["mirror"]>): typeof acquire => {
  const told = new Set<string>();
  return (key: HandleKey) =>
    Effect.tapError(acquire(key), (error) =>
      Effect.suspend(() => {
        if (!isKeyMissing(error) || told.has(key.account)) return Effect.void;
        told.add(key.account);
        return Effect.logWarning(`The saved data of account ${key.account} cannot be opened, because its key is no longer on this device. OwnMCP reads from the site and saves nothing for this account.`);
      }),
    );
};

const started = (place: MirrorPlace, registry: AccountRegistry, shared: BuiltServices, check: FenceCheck | undefined) =>
  Effect.gen(function* () {
    const fresh = !(yield* hasFence(place.installation));
    if (fresh && (yield* hasAccounts(registry, place.installation))) return yield* Effect.fail(registerMissing);
    const services: Context.Context<MirrorServices> = Context.merge(yield* shared, yield* Layer.build(place.unicode));
    return yield* Effect.provideContext(
      Effect.gen(function* () {
        const layout = mirrorLayout(place.installation);
        if (fresh) yield* place.stores.created.fence(layout.fence);
        const fence = yield* openFence(place.installation, "retained");
        yield* settledAtOpening(fence, registry, (account, generation) => existsSync(layout.fileOf(account, generation)));
        const rows = yield* fence.lifetimes;
        const growth = yield* installationGrowth(place.installation);
        const wakes = yield* makeWakes;
        const handles = yield* makeHandles({ fence, accounts: rows.map((row) => [row.account, row.generation] as const), acquire: tellingLostKeys(place.stores.mirror(layout.fileOf, growth, check, (account) => Effect.asVoid(PubSub.publish(wakes, account)))) });
        const storage = yield* storageAt(handles, fence, place.installation);
        const captures = yield* makeCaptures({ directory: layout.captures, fence, growth });
        const kept = yield* makeFiles({ media: layout.media, fence, growth, stateOf: () => Effect.succeed("unknown") });
        const files = accountFilesOver(place.fileStore?.(kept) ?? kept, fence);
        return { _tag: "Started", fence, handles, wakes, positionSecret: yield* positionSecret, storage, captures, files, accounts: rows.map((row) => row.account), refused: yield* recovered(handles, fence, growth, storage, captures, files, kept.recover, place.installation, registry) } satisfies StartedMirror;
      }),
      services,
    );
  });

export const isStorageFull = (error: unknown): error is StorageFull => typeof error === "object" && error !== null && "_tag" in error && error._tag === "StorageFull";

const projected = (error: unknown) => {
  if (error instanceof UnicodeUnavailable || error instanceof CarrierUnavailable || error instanceof StoreRefused) return { tag: error._tag, code: catalog[error._tag].code, reason: error.reason };
  if (error instanceof StoreLocked) return { tag: error._tag, code: catalog.StoreLocked.code, reason: error.cause };
  if (isStoreMissing(error)) return { tag: error._tag, code: catalog.StoreMissing.code, reason: error.store };
  if (isStorageFull(error)) return { tag: error._tag, code: catalog.StorageFull.code, reason: error.limit };
  return { tag: typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string" ? error._tag : "Defect", code: undefined, reason: undefined };
};

export const described = (error: unknown) => {
  const { tag, code, reason } = projected(error);
  return `${tag}${code === undefined ? "" : ` (${code})`}${reason === undefined ? "" : `: ${reason}`}`;
};

export const layerMirror = (place: MirrorPlace, check?: FenceCheck, shared: BuiltServices = Layer.build(place.journalServices)) =>
  Layer.effect(Mirror)(
    Effect.gen(function* () {
      const lifetime = yield* Effect.scope;
      const registry = yield* AccountRegistry;
      const one = yield* Semaphore.make(1);
      const opened = yield* Deferred.make<void>();
      let state: MirrorState = unavailableFor(registerMissing);
      const start = Effect.gen(function* () {
        const scope = yield* Scope.fork(lifetime, "sequential");
        const exit = yield* Effect.exit(Scope.provide(started(place, registry, shared, check), scope));
        if (Exit.isFailure(exit)) yield* Scope.close(scope, exit);
        state = Exit.isSuccess(exit) ? exit.value : unavailableFor(Cause.squash(exit.cause));
        if (Exit.isSuccess(exit)) yield* Deferred.succeed(opened, undefined);
        return exit;
      });
      const present = yield* Effect.exit(hasFence(place.installation));
      if (Exit.isFailure(present)) state = unavailableFor(Cause.squash(present.cause));
      else if (present.value) yield* start;
      const current = Effect.gen(function* () {
        const there = yield* Effect.exit(hasFence(place.installation));
        if (Exit.isFailure(there) || there.value) return state;
        return state._tag === "Started" || (yield* hasAccounts(registry, place.installation)) ? unavailableFor(registerMissing) : absent;
      });
      const ensure = one.withPermits(1)(
        Effect.uninterruptible(
          Effect.flatMap(current, (held) => {
            if (held._tag === "Started") return Effect.succeed(held);
            if (state._tag === "Started") return Effect.fail(registerMissing);
            return Effect.flatMap(start, (exit) => (Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.fail(Cause.squash(exit.cause))));
          }),
        ),
      );
      return { current, opened: Deferred.await(opened), ensure };
    }),
  );

export const mirrorLine = (mirror: MirrorState) => {
  switch (mirror._tag) {
    case "Absent":
      return "mirror: no stores";
    case "Unavailable":
      return `mirror unavailable: ${mirror.detail}`;
    case "Started":
      return `mirror: ${mirror.accounts.length} accounts, ${mirror.refused.length} refused after recovery`;
  }
};

const signals = ["SIGTERM", "SIGINT"] as const;

const terminated = Effect.callback<string>((resume) => {
  const stops = signals.map((signal) => [signal, () => resume(Effect.succeed(signal))] as const);
  for (const [signal, stop] of stops) process.once(signal, stop);
  return Effect.sync(() => {
    for (const [signal, stop] of stops) process.off(signal, stop);
  });
});

const instructions =
  "OwnMCP gives you the user's own accounts on this device. The user decides in the OwnMCP app what you can use: the Integrations page adds an account, and your page under Assistants allows accounts for you and lets you change OwnMCP settings, such as limits. If you may change OwnMCP settings, you can also pause, resume and disconnect the accounts you see, and start the sign-in for a new or a signed-out account. OwnMCP does not ask the user before such a change, so make it only when the user asks for it. If you cancel a change or your connection ends before OwnMCP sends it, nothing is sent. A change already sent runs to its end, so read what became of it with ownmcp_attempt_show before you try again. When something else is missing or refused, tell the user which page to open.";

const isOn = (switches: { readonly [S in Switched]: boolean }, name: Switched | undefined) => name === undefined || switches[name];

type Serve = (duplex: Duplex) => Effect.Effect<void>;

type Served = {
  readonly caller: Assistant;
  readonly connection: Connection;
  readonly switches: Stream.Stream<{ readonly [S in Switched]: boolean }>;
  readonly grants: Stream.Stream<Grant>;
  readonly used: (name: Option.Option<string>) => Effect.Effect<void>;
  readonly answered: Effect.Effect<void>;
  readonly cut: Effect.Effect<void>;
  readonly session: Session;
  readonly current: Effect.Effect<void, ToolResultError>;
  readonly asks: Effect.Effect<boolean>;
  readonly carrier?: Delivery;
  readonly entrance: Entrance;
  readonly updates: boolean;
  readonly onError: (error: Error) => void;
};

export type OwnInstallation = Effect.Effect<string, CatalogError>;

const readAtStart = (installation: OwnInstallation) =>
  Effect.catch(Effect.asVoid(installation), (error) => Effect.logError(`every assistant is refused, because the installation id cannot be read: ${error._tag}`));

const serving = <R>(toolbox: Effect.Effect<Toolbox, never, R>, installation: OwnInstallation, stopping: Deferred.Deferred<void>, cutting: Deferred.Deferred<void>) =>
  Effect.gen(function* () {
    const { catalog, dispatcher, switchOf, provider, reads, isWithdrawn } = yield* toolbox;
    const profiles = yield* Profiles;
    const registrations = yield* Registrations;
    const accounts = yield* Accounts;
    const platform = yield* PlatformTools;
    const sessions = yield* SessionTransport;
    const { during } = yield* Occupied;
    const services = yield* Effect.context<LocalServices>();
    const front = { identity: { name: "ownmcp", version, instructions }, catalog, isWithdrawn };
    const mirror = yield* Mirror;
    const feeds = yield* Feeds;
    const updatesOnStdio = yield* FeedUpdatesOnStdio;
    yield* Effect.logInfo(mirrorLine(yield* mirror.current));

    const decided = (grant: Grant, resources: ReadonlyArray<Resource>, tools: ReadonlyArray<CurrentTool>) => {
      const granted = new Set(listed(grant, resources, tools).map(({ name }) => name));
      const eligible = (name: string) => resources.some((resource) => resource.kind === "account" && Result.isSuccess(checkGrant(grant, resources, tools, { tool: name, account: resource.account })));
      return { visible: (name: string) => granted.has(name) || !provider(name), closed: (name: string) => granted.has(name) && !eligible(name) };
    };

    const grantedTo = (grant: Grant, resources: Effect.Effect<ReadonlyArray<Resource>> = accounts.current) =>
      Effect.map(Effect.all({ resources, tools: platform.current }), ({ resources, tools }) => decided(grant, resources, tools));

    const pairs = yield* Effect.acquireRelease(Effect.sync(makePairs), ({ close }) => close);
    const authority = yield* EventAuthority;
    const headsOf = (account: string) =>
      Stream.unwrap(Effect.map(Effect.andThen(mirror.opened, mirror.current), (state) => (state._tag === "Started" ? follow(state, account) : Stream.fail(storeMissing("accounts")))));
    const deliver = makeDelivery({ feeds, delivered: yield* Delivered, authority, follow: headsOf });

    const closedVariants = new WeakMap<PublishedTool, PublishedTool>();

    const closedOf = (definition: PublishedTool) => {
      const known = closedVariants.get(definition);
      return known === undefined ? Effect.tap(withoutAccount(definition), (closed) => Effect.sync(() => closedVariants.set(definition, closed))) : Effect.succeed(known);
    };

    const visibleTo = ({ switches, grants }: Served) =>
      Stream.zipLatestAll(catalog.tools, switches, grants, accounts.changes).pipe(
        Stream.mapEffect(([tools, on, grant, resources]) =>
          Effect.flatMap(grantedTo(grant, Effect.succeed(resources)), (decision) =>
            Effect.map(
              Effect.forEach(
                [...tools].filter(([name]) => decision.visible(name) && isOn(on, switchOf(name))),
                ([name, definition]) => Effect.map(decision.closed(name) ? closedOf(definition) : Effect.succeed(definition), (shown) => [name, shown] as const),
              ),
              (shown) => new Map(shown),
            ),
          ),
        ),
      );

    const allowed = (caller: Assistant) => (name: string) => {
      const switchedBy = switchOf(name);
      return Effect.provideContext(switchedBy !== undefined ? hasSwitch(caller, switchedBy) : Effect.flatMap(grantOf(caller), (grant) => Effect.map(grantedTo(grant), (decision) => decision.visible(name))), services);
    };

    const untilCut = <A, E, R>(tool: string, cut: Effect.Effect<void>, work: Effect.Effect<A, E, R>) => {
      const refusedAt = (signal: Effect.Effect<void>, read: ToolResultError) => Effect.andThen(signal, Effect.fail<ToolResultError>(reads(tool) ? read : { _tag: "OutcomeUnknown" }));
      return Effect.raceAllFirst([work, refusedAt(Deferred.await(cutting), { _tag: "EngineStopped" }), refusedAt(cut, grantDenied)]);
    };

    const throttled = (answered: Effect.Effect<void>) => {
      let last: number | undefined;
      return Effect.suspend(() => {
        const at = Date.now();
        if (last !== undefined && at - last < useInterval) return Effect.void;
        last = at;
        return answered;
      });
    };

    const frontOf = (served: Served): Front => {
      const { caller, connection, cut, carrier, session, grants, onError } = served;
      const carried = <A, E, R>(work: Effect.Effect<A, E, R>) => (carrier === undefined ? work : Effect.provideService(work, CurrentCarrier, carrier));
      const answered = throttled(served.answered);
      const changes = Stream.merge(grants, accounts.changes);
      const added = feedResources(caller, session, changes);
      return {
        ...front,
        onError,
        catalog: { ...catalog, tools: visibleTo(served) },
        dispatcher: {
          dispatch: (call) => {
            const work = Effect.tap(dispatcher.dispatch(call).pipe(carried, Effect.provideService(Principal, caller), Effect.provideService(ReadingSession, session), Effect.provideService(Stopping, Deferred.await(stopping)), Effect.provideService(UpToDate, served.current), Effect.provideService(Wanted, served.asks)), ({ observation, attemptId }) => (observation === undefined && attemptId === undefined ? Effect.void : answered));
            return untilCut(call.tool, cut, provider(call.tool) ? during(work) : Effect.flatMap(Effect.forkDetach(during(connection.during(grantDenied)(work))), Fiber.join));
          },
        },
        onClient: (name) => (Option.contains(name, ownTest) ? Effect.void : served.used(name)),
        visible: allowed(caller),
        added,
        listens: deliver({ caller, session, changes, entrance: served.entrance, updates: served.updates, publish: added.publish }),
      };
    };

    const frontOfProfile = (profile: string, paired: Paired, asks: Served["asks"], carrier: Delivery, onError: Served["onError"]) =>
      Effect.map(profiles.connectionOf(profile), (connection) => {
        const caller = { _tag: "Profile", profile } as const;
        return frontOf({
          caller,
          session: sessionOf(caller),
          connection,
          switches: profiles.changes(profile),
          grants: profiles.grants(stdio(profile)),
          used: (name) => profiles.used(profile, name),
          answered: profiles.answered(profile),
          cut: Effect.never,
          current: upToDate(paired),
          asks,
          carrier,
          entrance: besideLink(upToDate(paired), carrier, authority),
          updates: updatesOnStdio,
          onError,
        });
      });

    const frontOfRegistration: RegistryOptions["frontOf"] = (registration, cut) =>
      Effect.gen(function* () {
        const lifetime = yield* Effect.scope;
        const log = Effect.runForkWith(yield* Effect.context<never>());
        const caller = { _tag: "Registration", ...registration } as const;
        return frontOf({
          caller,
          session: sessionOf(caller),
          connection: yield* registrations.connectionOf(registration),
          switches: registrations.switches(registration),
          grants: registrations.grants(registration),
          used: () => registrations.note(registration, "used"),
          answered: Effect.asVoid(Effect.forkIn(registrations.note(registration, "answered"), lifetime)),
          cut,
          current: Effect.void,
          asks: Effect.succeed(true),
          entrance: underOneAnswer(caller, feeds, authority),
          updates: true,
          onError: (error) => void log(Effect.logError(error)),
        });
      });

    const profileServed = (session: SessionHandle, profile: string, paired: Paired, onError: (error: Error) => void) =>
      Effect.gen(function* () {
        const { streams, sent, asks, gone, endInput, forceEnd } = session;
        const carrier = yield* stdioCarrier(authority, stdio(profile), paired, session);
        const held = yield* profiles.find(profile);
        if (Option.isNone(held) || held.value.disconnected === true) authority.over(carrier);
        if (Option.isNone(held)) return yield* refuseConnection(streams, { message: `No client profile is named ${profile} on this device. Run ownmcp client connect for this assistant again.` });
        if (held.value.disconnected === true) return yield* refuseConnection(streams, toRefusal({ _tag: "AssistantDisconnected" }));
        const disconnected = Stream.runHead(Stream.filter(profiles.changes(profile), (current) => current.disconnected === true));
        let undone = false;
        yield* Effect.addFinalizer(() => Effect.sync(() => void (undone && paired.current()?.mark(sent()))));
        yield* Effect.forkScoped(Effect.andThen(Effect.tap(disconnected, () => Effect.sync(() => (undone = true))), Effect.andThen(endInput, Effect.andThen(Effect.sleep(closeGrace), forceEnd))));
        const { ended } = yield* openConnection(yield* frontOfProfile(profile, paired, asks, carrier, onError), streams);
        yield* Effect.raceFirst(ended, gone);
      });

    const serveMcp = (duplex: Duplex, { profile = defaultProfile, installation: named }: Extract<Routed, { readonly route: "mcp" | "rpc" }>, paired: Paired) =>
      Effect.gen(function* () {
        const session = yield* sessions.open(duplex);
        const log = Effect.runForkWith(yield* Effect.context<never>());
        yield* Effect.forkScoped(Effect.andThen(Deferred.await(stopping), session.endInput));
        const refusal = yield* Effect.match(installation, {
          onSuccess: (own) => (own === named ? undefined : toRefusal({ _tag: "InstallationUnavailable" })),
          onFailure: toRefusal,
        });
        const served = refusal === undefined ? profileServed(session, profile, paired, (error) => void log(Effect.logError(error))) : refuseConnection(session.streams, refusal);
        yield* Effect.scoped(Effect.onInterrupt(served, () => session.forceEnd));
      });

    const serveRpcUntilStop = (duplex: Duplex) =>
      Effect.gen(function* () {
        const rpc = yield* Effect.forkDetach((yield* RpcSurface)(duplex));
        yield* Effect.ensuring(
          Effect.raceFirst(Fiber.await(rpc), Effect.andThen(Deferred.await(stopping), Fiber.interrupt(rpc))),
          Effect.andThen(Effect.forkDetach(Fiber.interrupt(rpc)), Effect.sync(duplex.destroy)),
        );
      });

    const serve = (duplex: Duplex) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (yield* Deferred.isDone(stopping)) return duplex.destroy();
          const routed = yield* Effect.raceFirst(Effect.option(readPreface(duplex.readable)), Effect.as(Deferred.await(stopping), Option.none()));
          if (Option.isNone(routed)) return duplex.destroy();
          const { readable } = routed.value;
          const continued = { ...duplex, readable };
          switch (routed.value.route) {
            case "fence":
              return yield* pairs.control(routed.value.fence, continued, Deferred.await(stopping));
            case "mcp":
              return yield* during(serveMcp(continued, routed.value, yield* pairs.data(routed.value.fence)));
            case "companion":
              return yield* (yield* Companions).take(continued, routed.value.origin);
            case "rpc": {
              const { key } = routed.value;
              const { isApp } = yield* SupervisorChannel;
              return yield* Effect.provideService(serveRpcUntilStop(continued), FromTheApp, Effect.sync(() => isApp(key)));
            }
          }
        }),
      );

    const served: Serve = (duplex) => Effect.provideContext(limitedConnection(serve(duplex)), services);
    return { serve: served, frontOfRegistration };
  });

export type OpenRoute = (route: Route) => Effect.Effect<Listener, HttpServerError.ServeError, Scope.Scope | IssuerStore>;

export type RouteDriver<R = IssuerStore> = (open: OpenRoute) => Effect.Effect<void, HttpServerError.ServeError, Scope.Scope | R>;

const routing = <R>(stopping: Deferred.Deferred<void>, frontOf: RegistryOptions["frontOf"], driver: RouteDriver<R>) =>
  Effect.gen(function* () {
    const listeners = new Map<symbol, Listener>();
    const each = (step: (listener: Listener) => Effect.Effect<void>) => Effect.suspend(() => Effect.forEach([...listeners.values()], step, { concurrency: "unbounded", discard: true }));
    const open: OpenRoute = (route) =>
      Effect.gen(function* () {
        const held = Symbol();
        if (yield* Deferred.isDone(stopping)) return yield* Effect.never;
        yield* Effect.addFinalizer(() => Effect.sync(() => void listeners.delete(held)));
        const listener = yield* openRoute(route, frontOf);
        listeners.set(held, listener);
        if (yield* Deferred.isDone(stopping)) yield* listener.refuse;
        return listener;
      });
    const driven = Effect.catchCause(limitedConnection(Effect.scoped(Effect.provideService(driver(open), Stopping, Deferred.await(stopping)))), (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(`The private network route is closed after a failure, and the other assistants go on: ${classOf(Cause.squash(cause))}`),
    );
    const running = yield* Effect.forkDetach(driven);
    const closing = Effect.forkDetach(Effect.andThen(each(({ close }) => close(atOnce)), Fiber.interrupt(running)));
    yield* Effect.addFinalizer(() => Effect.flatMap(closing, (closed) => Effect.timeoutOption(Effect.interruptible(Fiber.join(closed)), closedWithin)));
    return { refuse: each(({ refuse }) => refuse), quiet: each(({ quiet }) => quiet) };
  });

const startUnlessBroken = <A, E, R>(started: Deferred.Deferred<void>, work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const broken = yield* Broken;
    const running = yield* Effect.forkChild(work);
    yield* Effect.forkChild(Effect.andThen(broken, Effect.flatMap(Deferred.isDone(started), (done) => (done ? Effect.void : Fiber.interrupt(running)))));
    return yield* Effect.onInterrupt(Fiber.join(running), () => Fiber.interrupt(running));
  });

export const daemonWith = <R, E, P, PE, PR, RR = never>(toolbox: Effect.Effect<Toolbox, never, R>, installation: OwnInstallation, target: Endpoint | undefined, fenced: Effect.Effect<void, E, Scope.Scope>, platform: Layer.Layer<P, PE, PR>, route?: RouteDriver<RR>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const where = target ?? (yield* endpoint);
      const ready = yield* Deferred.make<Serve>();
      const transport = yield* Transport;
      const log = Effect.runForkWith(yield* Effect.context<never>());
      const stopping = yield* Deferred.make<void>();
      const cutting = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const listening = yield* Scope.fork(yield* Effect.scope);
      const routes = yield* Scope.fork(yield* Effect.scope);
      const admitted = yield* FiberSet.make<void>();
      const run = yield* FiberSet.runtime(admitted)<never>();
      const listen = Scope.provide(transport.listen(where, (duplex) => void run(Effect.flatMap(Deferred.await(ready), (serve) => serve(duplex))), (error) => void log(Effect.logError(error))), listening);
      const served = Effect.provide(
        Effect.gen(function* () {
          const { serve, frontOfRegistration } = yield* serving(toolbox, installation, stopping, cutting);
          const routed = route === undefined ? undefined : yield* Scope.provide(routing(stopping, frontOfRegistration, route), routes);
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.succeed(ready, serve);
          yield* Effect.logInfo(`listening on ${where.path}`);
          const supervisor = yield* SupervisorChannel;
          yield* supervisor.announce(where.path);
          const reasons = [terminated, Effect.as(supervisor.ended, "the end of stdin"), Effect.as(yield* Broken, "an error that nothing caught")];
          yield* Effect.logInfo(`stopping on ${yield* Effect.raceAllFirst(reasons)}`);
          yield* Scope.close(listening, Exit.void);
          yield* Deferred.succeed(stopping, undefined);
          if (routed !== undefined) yield* routed.refuse;
          const settled = Effect.all([FiberSet.awaitEmpty(admitted), routed?.quiet ?? Effect.void, writesSettled], { discard: true });
          if (Option.isNone(yield* Effect.timeoutOption(settled, answersWithin))) {
            yield* Deferred.succeed(cutting, undefined);
            yield* Effect.timeoutOption(settled, refusalsWithin);
          }
          yield* Scope.close(routes, Exit.void);
          const abandoned = yield* SubscriptionRef.get(yield* RunningWrites);
          if (abandoned > 0) yield* Effect.logWarning(`writes still running at the stop: ${abandoned}`);
          yield* FiberSet.clear(admitted);
        }),
        platform,
      );
      yield* startUnlessBroken(started, Effect.andThen(Effect.andThen(Effect.andThen(listen, fenced), readAtStart(installation)), served));
    }),
  ).pipe(limitedEngine);

export const daemon = <R = never, E = never>(toolbox: Effect.Effect<Toolbox, never, R>, installation: OwnInstallation, target?: Endpoint, fenced: Effect.Effect<void, E, Scope.Scope> = Effect.void) => daemonWith(toolbox, installation, target, fenced, Layer.empty);
