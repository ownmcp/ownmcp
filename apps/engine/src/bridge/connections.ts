import path from "node:path";
import { LoginAttemptId } from "@ownmcp.dev/bridge-sdk/attempt";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { StoreRetired } from "@ownmcp.dev/mirror/lifetime";
import { Context, Effect, Layer, Option, Redacted, Scope, Stream } from "effect";
import { AccountSource, type Enrolled, type Recipes } from "../accounts.ts";
import { Mirror } from "../daemon.ts";
import { AccountLease } from "../dispatch.ts";
import { DeviceJournal } from "../platform.ts";
import { type SignInSource, SignInSources } from "../sign-in-steps.ts";
import { isAdmitted } from "./admitted.ts";
import { folderBridgesIn, folderCapabilities } from "./folder-bridge.ts";
import { makeGenerations } from "./generation.ts";
import { BridgeConnections } from "./host.ts";
import type { IntakeOptions } from "./intake-commit.ts";
import { type Declared, Development, OwnBridges } from "./own-bridges.ts";
import { type BridgeAccount, type BridgePool, makePool } from "./pool.ts";
import { privateFolder } from "./private-folder.ts";
import { savedIntake } from "./saved-intake.ts";
import { copyingKeeper, memoryKeeper, SessionClosed, type SessionKeeper } from "./session.ts";
import { type SavedSession, savedKeeper } from "./session-store.ts";
import { Bridges, bridgeStops } from "./stops.ts";

const routeBeforeSignIn = RouteId.make("linked");

const unavailable: CatalogError = { _tag: "SessionUnavailable", signIn: true };

const sideBySide = <A, B, E, F>(browser: Effect.Effect<A, E>, bridge: Effect.Effect<B, F>) => Effect.all([browser, bridge], { concurrency: "unbounded", discard: true });

const portOver = ({ connection, busy, health }: BridgePool): BridgeConnections => ({ connection: (account) => Effect.map(connection(account), (calls) => ({ ...calls, events: Stream.empty })), busy, health });

const leaseOver = (browser: AccountLease["Service"], pool: BridgePool, isOfBridge: (account: string) => Effect.Effect<boolean>): AccountLease["Service"] => ({
  ...browser,
  rest: (account) => sideBySide(browser.rest(account), pool.rest(account)),
  retire: (account) => sideBySide(browser.retire(account), pool.retire(account)),
  renew: (accounts, change, within) => Effect.uninterruptible(sideBySide(browser.renew(accounts, change, within), pool.renew(accounts, undefined, within))),
  forget: (account) => Effect.flatMap(isOfBridge(account), (isBridge) => (isBridge ? pool.forget(account) : browser.forget(account))),
});

const borrowFrom =
  ({ current }: Mirror["Service"]): SavedSession["borrow"] =>
  (account, use) =>
    Effect.flatMap(current, (state) => {
      if (state._tag === "Started") return state.handles.borrow(account, use);
      return Effect.fail(state._tag === "Unavailable" ? state.cause : new StoreRetired({ account, reason: "Disconnected" }));
    });

const undeclared = { deliveries: [], operations: [] };

const signInsIn = (rows: ReadonlyArray<Enrolled>) => new Map(rows.filter(({ paused }) => !paused).map(({ account, connection }) => [account, connection]));

const standingWith = ({ stand }: BridgePool, { changes }: AccountSource["Service"], scope: Scope.Scope) =>
  Effect.gen(function* () {
    let before: ReadonlyMap<string, number> | undefined;
    yield* Stream.runForEach(changes, (rows) => {
      const now = signInsIn(rows);
      const known = before;
      before = now;
      if (known === undefined) return Effect.forkIn(Effect.forEach(now.keys(), stand, { discard: true }), scope);
      return Effect.forEach([...now].filter(([account, connection]) => known.get(account) !== connection), ([account]) => Effect.forkIn(stand(account), scope, { startImmediately: true }), { discard: true });
    });
  });

const withoutFormat: SessionKeeper = { ...memoryKeeper().keeper, opened: Effect.fail(new SessionClosed({ health: { state: "incompatible", symptom: "undeclared_session_format" } })) };

export const layerBridgeList = (installation: string) =>
  Layer.effect(Bridges)(
    Effect.gen(function* () {
      const { lock } = yield* OwnBridges;
      return bridgeStops(lock.mappings, (yield* Development) ? (yield* folderBridgesIn(installation)).keys() : []);
    }),
  );

export const withBridges = <R>(installation: string, enrolment: Layer.Layer<AccountSource | Recipes | AccountLease, never, R>) =>
  Layer.fromBuild((memoMap, scope) =>
    Effect.gen(function* () {
      const { lock, target, declared, ...options } = yield* OwnBridges;
      const isDevelopment = yield* Development;
      const given = yield* SignInSources;
      const mirror = yield* Mirror;
      const borrow = borrowFrom(mirror);
      const device = yield* DeviceJournal;
      const journal: IntakeOptions["journal"] = { fenceOf: (account, entity) => device.use(({ fenceOf }) => fenceOf(account, entity)) };
      const stops = yield* Bridges;
      const folderBridges = yield* folderBridgesIn(installation);
      const locked = new Set(lock.mappings.map(({ id }) => id));
      const ends = yield* Scope.fork(scope, "parallel");
      const enrolled = yield* Layer.buildWithMemoMap(enrolment, memoMap, yield* Scope.fork(ends, "sequential"));
      const source = Context.get(enrolled, AccountSource);
      const developmentOf = (bridge: string) => (locked.has(bridge) ? undefined : folderBridges.get(bridge));

      const declaredOf = (bridge: string): Effect.Effect<Declared | undefined> => {
        const development = developmentOf(bridge);
        return development === undefined ? Effect.succeed(declared[bridge]) : folderCapabilities(development);
      };

      const placeOf = (bridge: string, folder: string) => {
        const development = developmentOf(bridge);
        return {
          bridge,
          route: routeBeforeSignIn,
          folders: { directory: privateFolder(installation, folder), assets: path.join(development ?? path.join(installation, "bridges", bridge), "assets") },
          ...(development === undefined ? {} : { development }),
        };
      };

      const accountOf = (account: string): Effect.Effect<BridgeAccount | undefined> =>
        Effect.gen(function* () {
          const known = (yield* source.current).find((held) => held.account === account);
          if (known?.folder === undefined) return undefined;
          const { integration: bridge, folder, paused } = known;
          if (!locked.has(bridge) && !folderBridges.has(bridge)) return undefined;
          const found = yield* declaredOf(bridge);
          const intake = savedIntake({ borrow, journal, account: { platform: found?.descriptor.platform ?? bridge, id: account, capabilities: found ?? undeclared } });
          const isStanding = (found?.deliveries.length ?? 0) > 0;
          return { ...placeOf(bridge, folder), intake, isStanding, isPaused: paused, keeper: found === undefined ? withoutFormat : savedKeeper({ borrow, account, folder, formats: found.state }) };
        });

      const pool = yield* Scope.provide(
        makePool({ ...options, library: { generations: makeGenerations(installation), lock, target }, workingFolders: path.join(installation, "bridge-working"), accountOf, isStopped: stops.isStopped, isDevelopment }),
        yield* Scope.fork(ends, "sequential"),
      );
      yield* Effect.forkIn(Effect.andThen(mirror.opened, standingWith(pool, source, scope)), scope);
      yield* Effect.forkIn(Effect.andThen(mirror.opened, pool.lapsing(Effect.map(source.current, (rows) => rows.map(({ account }) => account)))), scope);
      const signInOf = (bridge: string, { accounts, signIn }: Declared): SignInSource => ({
        accounts,
        places: signIn,
        handlers: { Browser: () => Effect.fail(unavailable) },
        away: pool.away,
        begin: ({ attempt, site, account, folder }) =>
          Effect.gen(function* () {
            const formats = (yield* declaredOf(bridge))?.state;
            if (formats === undefined) return yield* Effect.fail(unavailable);
            const at = site === undefined ? {} : { site };
            const known = (yield* source.current).find((row) => row.account === account)?.folder;
            const { keeper, held } = account === undefined || known === undefined ? memoryKeeper() : copyingKeeper(savedKeeper({ borrow, account, folder: known, formats, ...at }));
            const signingIn = pool.signIn(account ?? folder, LoginAttemptId.make(attempt), { ...placeOf(bridge, folder), ...at, keeper });
            const running = yield* Effect.mapError(signingIn, () => unavailable);
            return { ...running, session: () => Redacted.make({ format: formats.writes, site, folder, held: held() }) };
          }),
      });
      const { admits = isAdmitted } = options;
      const offered = new Set([...[...locked].filter(admits), ...(isDevelopment ? [...folderBridges.keys()].filter((id) => !locked.has(id)) : [])]);
      const signIns = new Map((yield* Effect.forEach(offered, (id) => Effect.map(declaredOf(id), (found) => (found === undefined ? [] : [[id, signInOf(id, found)] as const])))).flat());
      const isOfBridge = (account: string) => Effect.map(accountOf(account), (found) => found !== undefined);
      return enrolled.pipe(
        Context.add(AccountLease, leaseOver(Context.get(enrolled, AccountLease), pool, isOfBridge)),
        Context.add(BridgeConnections, portOver(pool)),
        Context.add(SignInSources, { of: (integration) => Option.orElse(given.of(integration), () => Option.fromUndefinedOr(signIns.get(integration))) }),
      );
    }),
  );
