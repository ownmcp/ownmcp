import path from "node:path";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { StoreRetired } from "@ownmcp.dev/mirror/lifetime";
import { Context, Effect, Layer, Scope, Stream } from "effect";
import { AccountSource, type Recipes } from "../accounts.ts";
import { Candidates } from "../candidates.ts";
import { Mirror } from "../daemon.ts";
import { AccountLease } from "../dispatch.ts";
import { folderBridgesIn, folderFormats } from "./folder-bridge.ts";
import { makeGenerations } from "./generation.ts";
import { BridgeConnections } from "./host.ts";
import { Development, OwnBridges } from "./own-bridges.ts";
import { type BridgeAccount, type BridgePool, makePool } from "./pool.ts";
import { memoryKeeper, SessionClosed, type SessionKeeper } from "./session.ts";
import { type SavedSession, savedKeeper } from "./session-store.ts";
import { Bridges, bridgeStops } from "./stops.ts";

const routeBeforeSignIn = RouteId.make("linked");

const nameOf = (folder: string) => Buffer.from(folder, "utf8").toString("hex");

const sideBySide = <A, B, E, F>(browser: Effect.Effect<A, E>, bridge: Effect.Effect<B, F>) => Effect.all([browser, bridge], { concurrency: "unbounded", discard: true });

const portOver = ({ connection, busy, health }: BridgePool): BridgeConnections => ({ connection: (account) => Effect.map(connection(account), (calls) => ({ ...calls, events: Stream.empty })), busy, health });

const leaseOver = (browser: AccountLease["Service"], pool: BridgePool, isOfBridge: (account: string) => Effect.Effect<boolean>, forgetSession: (account: string) => void): AccountLease["Service"] => ({
  ...browser,
  rest: (account) => sideBySide(browser.rest(account), pool.rest(account)),
  retire: (account) => sideBySide(browser.retire(account), pool.retire(account)),
  renew: (accounts, change, within) => Effect.uninterruptible(sideBySide(browser.renew(accounts, change, within), pool.renew(accounts, undefined, within))),
  forget: (account) => Effect.flatMap(isOfBridge(account), (isBridge) => (isBridge ? Effect.tap(pool.forget(account), () => Effect.sync(() => forgetSession(account))) : browser.forget(account))),
});

const borrowFrom =
  ({ current }: Mirror["Service"]): SavedSession["borrow"] =>
  (account, use) =>
    Effect.flatMap(current, (state) => {
      if (state._tag === "Started") return state.handles.borrow(account, use);
      return Effect.fail(state._tag === "Unavailable" ? state.cause : new StoreRetired({ account, reason: "Disconnected" }));
    });

const withoutFormat: SessionKeeper = { ...memoryKeeper().keeper, opened: Effect.fail(new SessionClosed({ health: { state: "incompatible", symptom: "undeclared_session_format" } })) };

export const layerBridgeList = (installation: string) =>
  Layer.effect(Bridges)(Effect.map(Effect.all([OwnBridges, folderBridgesIn(installation)]), ([{ lock }, folderBridges]) => bridgeStops(lock.mappings, folderBridges.keys())));

export const withBridges = <R>(installation: string, enrolment: Layer.Layer<AccountSource | Recipes | AccountLease, never, R>) =>
  Layer.fromBuild((memoMap, scope) =>
    Effect.gen(function* () {
      const { lock, target, formats, ...options } = yield* OwnBridges;
      const isDevelopment = yield* Development;
      const candidates = yield* Candidates;
      const borrow = borrowFrom(yield* Mirror);
      const stops = yield* Bridges;
      const folderBridges = yield* folderBridgesIn(installation);
      const locked = new Set(lock.mappings.map(({ id }) => id));
      const ends = yield* Scope.fork(scope, "parallel");
      const enrolled = yield* Layer.buildWithMemoMap(enrolment, memoMap, yield* Scope.fork(ends, "sequential"));
      const source = Context.get(enrolled, AccountSource);
      const signingIn = new Map<string, SessionKeeper>();

      const keptInMemory = (account: string) => {
        const keeper = signingIn.get(account) ?? memoryKeeper().keeper;
        signingIn.set(account, keeper);
        return keeper;
      };

      const accountOf = (account: string): Effect.Effect<BridgeAccount | undefined> =>
        Effect.gen(function* () {
          const isIt = (held: { readonly account: string }) => held.account === account;
          const connected = (yield* source.current).find(isIt);
          const known = connected ?? (yield* candidates.current).find(isIt);
          if (known?.folder === undefined) return undefined;
          const { integration: bridge, folder } = known;
          const development = locked.has(bridge) ? undefined : folderBridges.get(bridge);
          if (development === undefined && !locked.has(bridge)) return undefined;
          const own = path.join(installation, "bridges", bridge);
          const readable = development === undefined ? formats[bridge] : yield* folderFormats(development);
          return {
            bridge,
            route: routeBeforeSignIn,
            folders: { directory: path.join(installation, "bridge-accounts", nameOf(folder)), assets: path.join(development ?? own, "assets") },
            keeper: readable === undefined ? withoutFormat : connected === undefined ? keptInMemory(account) : savedKeeper({ borrow, account, formats: readable }),
            ...(development === undefined ? {} : { development }),
          };
        });

      const pool = yield* Scope.provide(
        makePool({ ...options, library: { generations: makeGenerations(installation), lock, target }, workingFolders: path.join(installation, "bridge-working"), accountOf, isStopped: stops.isStopped, isDevelopment }),
        yield* Scope.fork(ends, "sequential"),
      );
      const isOfBridge = (account: string) => Effect.map(accountOf(account), (found) => found !== undefined);
      return enrolled.pipe(
        Context.add(AccountLease, leaseOver(Context.get(enrolled, AccountLease), pool, isOfBridge, (account) => void signingIn.delete(account))),
        Context.add(BridgeConnections, portOver(pool)),
      );
    }),
  );
