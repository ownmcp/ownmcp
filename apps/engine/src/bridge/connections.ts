import path from "node:path";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { Context, Effect, Layer, Scope, Stream } from "effect";
import { AccountSource, type Recipes } from "../accounts.ts";
import { Candidates } from "../candidates.ts";
import { AccountLease } from "../dispatch.ts";
import { folderBridgesIn } from "./folder-bridge.ts";
import { makeGenerations } from "./generation.ts";
import { BridgeConnections } from "./host.ts";
import { Development, OwnBridges } from "./own-bridges.ts";
import { type BridgeAccount, type BridgePool, makePool } from "./pool.ts";
import type { SessionKeeper } from "./session.ts";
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

export const withBridges = <R>(installation: string, enrolment: Layer.Layer<AccountSource | Recipes | AccountLease, never, R>) =>
  Layer.fromBuild((memoMap, scope) =>
    Effect.gen(function* () {
      const { lock, target, openSession, ...options } = yield* OwnBridges;
      const isDevelopment = yield* Development;
      const candidates = yield* Candidates;
      const folderBridges = yield* folderBridgesIn(installation);
      const locked = new Set(lock.mappings.map(({ id }) => id));
      const stops = bridgeStops(lock.mappings);
      const ends = yield* Scope.fork(scope, "parallel");
      const enrolled = yield* Layer.buildWithMemoMap(Layer.provide(enrolment, Layer.succeed(Bridges)(stops)), memoMap, yield* Scope.fork(ends, "sequential"));
      const source = Context.get(enrolled, AccountSource);
      const sessions = new Map<string, SessionKeeper>();

      const keeperOf = (account: string) => {
        const keeper = sessions.get(account) ?? openSession(account);
        sessions.set(account, keeper);
        return keeper;
      };

      const accountOf = (account: string): Effect.Effect<BridgeAccount | undefined> =>
        Effect.gen(function* () {
          const isIt = (held: { readonly account: string }) => held.account === account;
          const known = (yield* source.current).find(isIt) ?? (yield* candidates.current).find(isIt);
          if (known?.folder === undefined) return undefined;
          const { integration: bridge, folder } = known;
          const development = locked.has(bridge) ? undefined : folderBridges.get(bridge);
          if (development === undefined && !locked.has(bridge)) return undefined;
          const own = path.join(installation, "bridges", bridge);
          return {
            bridge,
            route: routeBeforeSignIn,
            folders: { directory: path.join(installation, "bridge-accounts", nameOf(folder)), assets: path.join(development ?? own, "assets") },
            keeper: keeperOf(account),
            ...(development === undefined ? {} : { development }),
          };
        });

      const pool = yield* Scope.provide(
        makePool({ ...options, library: { generations: makeGenerations(installation), lock, target }, workingFolders: path.join(installation, "bridge-working"), accountOf, isStopped: stops.isStopped, isDevelopment }),
        yield* Scope.fork(ends, "sequential"),
      );
      const isOfBridge = (account: string) => Effect.map(accountOf(account), (found) => found !== undefined);
      return enrolled.pipe(
        Context.add(AccountLease, leaseOver(Context.get(enrolled, AccountLease), pool, isOfBridge, (account) => void sessions.delete(account))),
        Context.add(BridgeConnections, portOver(pool)),
      );
    }),
  );
