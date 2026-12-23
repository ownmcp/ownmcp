import { createHmac } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { type ActionServices, RunningWrites, writesSettled } from "@ownmcp/actions/registry";
import { catalog } from "@ownmcp/contracts/errors";
import type { Grant } from "@ownmcp/contracts/grant";
import { defaultProfile } from "@ownmcp/contracts/profile";
import { checkGrant, type CurrentTool, listed, type Resource } from "@ownmcp/core/grant";
import { journalMigrations } from "@ownmcp/core/journal";
import type { PublishedTool } from "@ownmcp/core/catalog";
import { limitMigrations } from "@ownmcp/core/limit-store";
import { scheduleMigrations } from "@ownmcp/core/schedule-store";
import { type Front, openConnection, refuseConnection } from "@ownmcp/front/server";
import { type Carrier, CarrierUnavailable } from "@ownmcp/mirror/carrier";
import { Credentials, keyFor, removedWith } from "@ownmcp/mirror/credential";
import { makeEraser } from "@ownmcp/mirror/erase";
import { lockOf, StoreLocked } from "@ownmcp/mirror/gate";
import { type Fence, fenceMigrations, makeFence } from "@ownmcp/mirror/fence";
import { type Handles, makeHandles, mirrorAcquire } from "@ownmcp/mirror/lifetime";
import { type FenceCheck, mirrorMigrations } from "@ownmcp/mirror/mirror";
import { makeRotator } from "@ownmcp/mirror/rotation";
import { type Growth, type StorageFull, volumeGrowth } from "@ownmcp/mirror/storage-authority";
import { storeName } from "@ownmcp/mirror/storage-doctor";
import { open, StoreRefused } from "@ownmcp/mirror/store";
import { type Unicode, UnicodeUnavailable } from "@ownmcp/mirror/unicode";
import { readPreface } from "@ownmcp/protocol/interface";
import { Cause, Context, Deferred, Effect, Exit, Fiber, FiberSet, Layer, Option, Result, Scope, Stream, SubscriptionRef } from "effect";
import type { Reactivity } from "effect/reactivity";
import { Accounts, PlatformTools } from "./admission.ts";
import { withoutAccount } from "./dispatch.ts";
import { type Endpoint, endpoint } from "./endpoint.ts";
import { actingAs, Principal, Profiles, stdio } from "./profiles.ts";
import { RpcSurface } from "./rpc.ts";
import { makeStorage, type Storage } from "./storage.ts";
import { type Duplex, SessionTransport } from "./session.ts";
import type { Toolbox } from "./tools.ts";
import { SupervisorChannel } from "./supervised.ts";
import { Transport } from "./transport.ts";
import { version } from "./version.ts";

const shutdownGrace = "5 seconds";

export type JournalServices = Carrier | Credentials | Reactivity.Reactivity;

export type MirrorServices = JournalServices | Unicode;

const journalRef = { purpose: "journal", account: "dispatch", generation: "0" } as const;

const settingsRef = { purpose: "journal", account: "settings", generation: "0" } as const;

export const settingsMigrations = { ...scheduleMigrations, ...limitMigrations };

export const storesFor = (platform: string) => ({
  mirror: (pathOf: (account: string, generation: string) => string, growth: Growth, fence?: FenceCheck) => mirrorAcquire(pathOf, platform, mirrorMigrations, growth, fence),
  journal: (file: string, generation: "fresh" | "retained") =>
    Effect.gen(function* () {
      const locked = lockOf(platform);
      if (locked !== undefined) return yield* locked;
      const key = yield* keyFor(journalRef, generation);
      return yield* open({ path: file, key, identity: "dispatch", generation, migrations: journalMigrations });
    }),
  settings: (file: string, generation: "fresh" | "retained") =>
    Effect.gen(function* () {
      const locked = lockOf(platform);
      if (locked !== undefined) return yield* locked;
      const key = yield* keyFor(settingsRef, generation);
      return yield* open({ path: file, key, identity: "settings", generation, migrations: settingsMigrations });
    }),
});

export type Stores = ReturnType<typeof storesFor>;

export interface MirrorPlace {
  readonly installation: string;
  readonly stores: Stores;
  readonly journalServices: Layer.Layer<JournalServices, unknown>;
  readonly unicode: Layer.Layer<Unicode, unknown>;
}

export type BuiltServices = Effect.Effect<Context.Context<JournalServices>, unknown, Scope.Scope>;

export type MirrorState =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Unavailable"; readonly detail: string }
  | { readonly _tag: "Started"; readonly handles: Handles; readonly storage: Storage; readonly accounts: ReadonlyArray<string>; readonly refused: ReadonlyArray<string> };

export class Mirror extends Context.Service<Mirror, MirrorState>()("ownmcp/engine/Mirror") {}

export const mirrorLayout = (installation: string) => {
  const root = path.join(installation, "mirror");
  return {
    root,
    fence: path.join(installation, "fence", "fence.db"),
    ledger: path.join(installation, "storage", "reclaim"),
    directoryOf: (account: string) => path.join(root, account),
    fileOf: (account: string, generation: string) => path.join(root, account, generation, storeName),
  };
};

const fenceRef = { purpose: "journal", account: "fence", generation: "0" } as const;

export const openFence = (installation: string, generation: "fresh" | "retained") =>
  Effect.gen(function* () {
    const key = yield* keyFor(fenceRef, generation);
    return makeFence(yield* open({ path: mirrorLayout(installation).fence, key, identity: "fence", generation, migrations: fenceMigrations }));
  });

export const reclaimSecret = Effect.map(keyFor(fenceRef, "retained"), (key) => new Uint8Array(createHmac("sha256", key).update("ownmcp reclaim ids").digest()));

export const storageAt = (handles: Handles, fence: Fence, installation: string) =>
  Effect.map(reclaimSecret, (secret) => makeStorage({ handles, fence, installation, layout: mirrorLayout(installation), secret }));

const recovered = (handles: Handles, fence: Fence, growth: Growth, storage: Storage, installation: string) =>
  Effect.gen(function* () {
    const { directoryOf, fileOf } = mirrorLayout(installation);
    const removeCredential = removedWith(yield* Credentials);
    for (const account of new Set((yield* fence.pending).map((row) => row.account))) {
      const pending = Effect.map(fence.pending, (rows) => rows.filter((row) => row.account === account));
      yield* Effect.exit(makeEraser({ handles, fence: { ...fence, pending }, storeOf: fileOf, directoryOf, removeCredential }).recovered);
    }
    yield* Effect.exit(makeRotator({ handles, fence, migrations: mirrorMigrations, directoryOf, fileOf, growth, removeCredential }).recovered);
    yield* Effect.exit(storage.recovered);
    return [...new Set([...(yield* fence.pending), ...(yield* fence.rotations)].map((row) => row.account))];
  });

const started = (place: MirrorPlace, shared: BuiltServices, check: FenceCheck | undefined) =>
  Effect.gen(function* () {
    if ((yield* Effect.sync(() => lstatSync(mirrorLayout(place.installation).fence, { throwIfNoEntry: false }))) === undefined) return { _tag: "Absent" } satisfies MirrorState;
    const services: Context.Context<MirrorServices> = Context.merge(yield* shared, yield* Layer.build(place.unicode));
    return yield* Effect.provideContext(
      Effect.gen(function* () {
        const fence = yield* openFence(place.installation, "retained");
        const rows = yield* fence.lifetimes;
        const growth = yield* volumeGrowth([place.installation]);
        const handles = yield* makeHandles({ fence, accounts: rows.map((row) => [row.account, row.generation] as const), acquire: place.stores.mirror(mirrorLayout(place.installation).fileOf, growth, check) });
        const storage = yield* storageAt(handles, fence, place.installation);
        return { _tag: "Started", handles, storage, accounts: rows.map((row) => row.account), refused: yield* recovered(handles, fence, growth, storage, place.installation) } satisfies MirrorState;
      }),
      services,
    );
  });

const isStorageFull = (error: unknown): error is StorageFull => typeof error === "object" && error !== null && "_tag" in error && error._tag === "StorageFull";

const projected = (error: unknown) => {
  if (error instanceof UnicodeUnavailable || error instanceof CarrierUnavailable || error instanceof StoreRefused) return { tag: error._tag, code: catalog[error._tag].code, reason: error.reason };
  if (error instanceof StoreLocked) return { tag: error._tag, code: catalog.StoreLocked.code, reason: error.cause };
  if (isStorageFull(error)) return { tag: error._tag, code: catalog.StorageFull.code, reason: error.limit };
  return { tag: typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string" ? error._tag : "Defect", code: undefined, reason: undefined };
};

export const described = (error: unknown) => {
  const { tag, code, reason } = projected(error);
  return `${tag}${code === undefined ? "" : ` (${code})`}${reason === undefined ? "" : `: ${reason}`}`;
};

export const layerMirror = (place: MirrorPlace, check?: FenceCheck, shared: BuiltServices = Layer.build(place.journalServices)) =>
  Layer.effect(Mirror)(Effect.catchCause(started(place, shared, check), (cause): Effect.Effect<MirrorState> => Effect.succeed({ _tag: "Unavailable", detail: described(Cause.squash(cause)) })));

const mirrorLine = (mirror: MirrorState) => {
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
  "OwnMCP gives you the user's own accounts on this device and shows you only what the user allows. When an account, a tool or a setting is missing or refused, OwnMCP is the reason, and only the user can change it, in the OwnMCP app. The Accounts page adds an account. Your page under Assistants allows accounts for you and lets you change OwnMCP settings, such as limits and working times. You cannot tell an account that nobody added from one that is not allowed, so name both pages for it.";

type Serve = (duplex: Duplex) => Effect.Effect<void>;

const serving = <R>(toolbox: Effect.Effect<Toolbox, never, R>, stopping: Deferred.Deferred<void>, report: (error: Error) => void) =>
  Effect.gen(function* () {
    const { catalog, dispatcher, desktopControl, provider } = yield* toolbox;
    const profiles = yield* Profiles;
    const accounts = yield* Accounts;
    const platform = yield* PlatformTools;
    const sessions = yield* SessionTransport;
    const front = { identity: { name: "ownmcp", version, instructions }, catalog, onError: report };
    yield* Effect.logInfo(mirrorLine(yield* Mirror));

    const decided = (grant: Grant, resources: ReadonlyArray<Resource>, tools: ReadonlyArray<CurrentTool>) => {
      const granted = new Set(listed(grant, resources, tools).map(({ name }) => name));
      const eligible = (name: string) => resources.some((resource) => resource.kind === "account" && Result.isSuccess(checkGrant(grant, resources, tools, { tool: name, account: resource.account })));
      return { visible: (name: string) => granted.has(name) || !provider(name), closed: (name: string) => granted.has(name) && !eligible(name) };
    };

    const grantedTo = (grant: Grant, resources: Effect.Effect<ReadonlyArray<Resource>> = accounts.current) =>
      Effect.map(Effect.all({ resources, tools: platform.current }), ({ resources, tools }) => decided(grant, resources, tools));

    const closedVariants = new WeakMap<PublishedTool, PublishedTool>();

    const closedOf = (definition: PublishedTool) => {
      const known = closedVariants.get(definition);
      return known === undefined ? Effect.tap(withoutAccount(definition), (closed) => Effect.sync(() => closedVariants.set(definition, closed))) : Effect.succeed(known);
    };

    const visibleTo = (profile: string) =>
      Stream.zipLatestAll(catalog.tools, profiles.changes(profile), profiles.grants(stdio(profile)), accounts.changes).pipe(
        Stream.mapEffect(([tools, { desktopControl: on }, grant, resources]) =>
          Effect.flatMap(grantedTo(grant, Effect.succeed(resources)), (decision) =>
            Effect.map(
              Effect.forEach(
                [...tools].filter(([name]) => decision.visible(name) && (on || !desktopControl(name))),
                ([name, definition]) => Effect.map(decision.closed(name) ? closedOf(definition) : Effect.succeed(definition), (shown) => [name, shown] as const),
              ),
              (shown) => new Map(shown),
            ),
          ),
        ),
      );

    const allowed = (profile: string) => (name: string) =>
      desktopControl(name)
        ? Effect.map(profiles.find(profile), Option.exists((held) => held.desktopControl))
        : Effect.flatMap(profiles.grant(stdio(profile)), (grant) => Effect.map(grantedTo(grant), (decision) => decision.visible(name)));

    const frontOf = (profile: string): Front => ({
      ...front,
      catalog: { ...catalog, tools: visibleTo(profile) },
      dispatcher: { dispatch: (call) => Effect.provideService(dispatcher.dispatch(call), Principal, actingAs(profile)) },
      onClient: (name) => profiles.used(profile, name),
      visible: allowed(profile),
    });

    const serveMcp = (duplex: Duplex, selected: string | undefined) =>
      Effect.gen(function* () {
        const session = yield* sessions.open(duplex);
        yield* Effect.forkScoped(Effect.andThen(Deferred.await(stopping), session.endInput));
        const profile = selected ?? defaultProfile;
        const served = Option.isSome(yield* profiles.find(profile))
          ? Effect.flatMap(openConnection(frontOf(profile), session.streams), (connection) => connection.ended)
          : refuseConnection(session.streams, `No client profile is named ${profile} on this device.`);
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
          const { route, profile, readable } = routed.value;
          if (route === "mcp") return yield* serveMcp({ ...duplex, readable }, profile);
          yield* serveRpcUntilStop({ ...duplex, readable });
        }),
      );

    const services = yield* Effect.context<ActionServices>();
    const served: Serve = (duplex) => Effect.provideContext(serve(duplex), services);
    return served;
  });

export const daemonWith = <R, E, P, PE, PR>(toolbox: Effect.Effect<Toolbox, never, R>, target: Endpoint | undefined, fenced: Effect.Effect<void, E, Scope.Scope>, platform: Layer.Layer<P, PE, PR>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const where = target ?? (yield* endpoint);
      const ready = yield* Deferred.make<Serve>();
      const transport = yield* Transport;
      const log = Effect.runForkWith(yield* Effect.context<never>());
      const report = (error: Error) => void log(Effect.logError(error.message));
      const stopping = yield* Deferred.make<void>();
      const listening = yield* Scope.fork(yield* Effect.scope);
      const admitted = yield* FiberSet.make<void>();
      const run = yield* FiberSet.runtime(admitted)<never>();
      yield* Scope.provide(transport.listen(where, (duplex) => void run(Effect.flatMap(Deferred.await(ready), (serve) => serve(duplex))), report), listening);
      yield* fenced;
      yield* Effect.provide(
        Effect.gen(function* () {
          yield* Deferred.succeed(ready, yield* serving(toolbox, stopping, report));
          yield* Effect.logInfo(`listening on ${where.path}`);
          const supervisor = yield* SupervisorChannel;
          yield* supervisor.announce(where.path);
          yield* Effect.logInfo(`stopping on ${yield* Effect.raceFirst(terminated, Effect.as(supervisor.ended, "the end of stdin"))}`);
          yield* Scope.close(listening, Exit.void);
          yield* Deferred.succeed(stopping, undefined);
          yield* Effect.timeoutOption(Effect.andThen(FiberSet.awaitEmpty(admitted), writesSettled), shutdownGrace);
          const abandoned = yield* SubscriptionRef.get(yield* RunningWrites);
          if (abandoned > 0) yield* Effect.logWarning(`writes still running at the stop: ${abandoned}`);
          yield* FiberSet.clear(admitted);
        }),
        platform,
      );
    }),
  );

export const daemon = <R = never, E = never>(toolbox: Effect.Effect<Toolbox, never, R>, target?: Endpoint, fenced: Effect.Effect<void, E, Scope.Scope> = Effect.void) => daemonWith(toolbox, target, fenced, Layer.empty);
