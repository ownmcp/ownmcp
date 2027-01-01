import { expect, onTestFinished } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Binding, RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { Effect, Exit, Logger, Scope } from "effect";
import { type BridgeAccount, makePool, type PoolOptions } from "../../src/bridge/pool.ts";
import type { BridgeCalls } from "../../src/bridge/remote.ts";
import type { BridgeNews } from "../../src/bridge/intake-commit.ts";
import { memoryKeeper } from "../../src/bridge/session.ts";
import { scratch } from "../harness.ts";
import { intakeWith } from "./intakes.ts";
import { bridge } from "./library.ts";
import { appOf, type EntryOptions, isAlive, linesOf, placeOf, programWith } from "./worker.ts";

export type Takes = (from: Pick<Binding, "account" | "generation">, news: BridgeNews) => Effect.Effect<void>;

export const pooled = async ({ takes = () => Effect.void, ...options }: Partial<PoolOptions> & { readonly takes?: Takes } = {}, change: (account: BridgeAccount) => BridgeAccount = (account) => account, entry: EntryOptions = {}, saved: ReadonlyMap<string, Uint8Array> = new Map()) => {
  let starts = "";
  const pids = () => linesOf(starts).map(Number);
  let close = () => Promise.resolve();
  onTestFinished(async () => {
    await close();
    expect(pids().filter(isAlive)).toEqual([]);
  });
  const place = await placeOf([appOf("export default () => null;")]);
  const folder = scratch("pool");
  const mark = path.join(folder, "mark");
  starts = path.join(folder, "starts");
  const keepers = new Map<string, ReturnType<typeof memoryKeeper>>();
  const keeperOf = (account: string) => {
    const held = keepers.get(account) ?? memoryKeeper(saved);
    keepers.set(account, held);
    return held;
  };
  const generations = new Map<string, number>();
  const intakeOf = (account: string) => {
    let generation = 0;
    const begins = Effect.sync(() => {
      generation = (generations.get(account) ?? 0) + 1;
      generations.set(account, generation);
      return [];
    });
    return intakeWith((news) => Effect.suspend(() => takes({ account, generation }, news)), { begins });
  };
  const directoryOf = (account: string) => path.join(folder, account);
  const plant = (account: string, name: string) => {
    mkdirSync(directoryOf(account), { recursive: true });
    writeFileSync(path.join(directoryOf(account), name), "");
  };
  const logs: string[] = [];
  const logger = Logger.layer([Logger.make(({ message, cause }) => void logs.push(`${String(message)}${cause.reasons.length === 0 ? "" : JSON.stringify(cause)}`))]);
  const scope = Scope.makeUnsafe();
  const pool = await Effect.runPromise(
    Scope.provide(
      makePool({
        library: place.worker.library,
        workingFolders: path.join(folder, "working"),
        program: programWith({ bridge: "probe", mark, starts, ...entry }),
        admits: (id) => id === bridge,
        restartMillis: 20,
        accountOf: (account) => Effect.sync(() => change({ bridge, route: RouteId.make("linked"), folders: { directory: directoryOf(account), assets: folder }, keeper: keeperOf(account).keeper, intake: intakeOf(account) })),
        ...options,
      }),
      scope,
    ),
  );
  close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  const use = <A, E>(account: string, call: (connection: BridgeCalls) => Effect.Effect<A, E>) => Effect.scoped(Effect.flatMap(pool.connection(account), call)).pipe(Effect.provide(logger));
  const healthOf = async (account: string) => {
    const { state, until } = await Effect.runPromise(pool.health(account));
    return { state, isDue: until !== undefined };
  };
  return { place, logs, pool, use, close, plant, directoryOf, healthOf, sessionOf: (account: string) => keeperOf(account).held(), starts: (account: string) => linesOf(mark).filter((line) => line === `start ${account}`).length, pids, beside: () => linesOf(`${starts}-beside`), keeperOf: (account: string) => keeperOf(account).keeper, notes: () => linesOf(mark) };
};
