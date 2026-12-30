import { rmSync, statSync } from "node:fs";
import path from "node:path";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Array as Arr, Effect, Exit, Order, Schema, type Scope, Semaphore } from "effect";
import { type SqlClient, SqlError } from "effect/sql";
import { ExportIoFailed } from "./snapshot.ts";
import { availableAt, isKnown } from "./storage.ts";
import { codedLimitOf, exportDiagnosed, fileLimitOf } from "./storage-limit.ts";

export type StorageFull = Extract<CatalogError, { readonly _tag: "StorageFull" }>;

export const storageFull = (store: string, limit: StorageFull["limit"]): StorageFull => ({ _tag: "StorageFull", store, limit });

export const fullOf = (store: string, directory: string, cause: unknown): StorageFull | undefined => {
  const limit = codedLimitOf(cause, directory);
  return limit === undefined ? undefined : storageFull(store, limit);
};

export type PoolLimit = Exclude<StorageFull["limit"], "cannotGrow">;

export interface Pool {
  readonly id: string;
  readonly limit: PoolLimit;
  readonly target: string;
  readonly backing: string;
  readonly at?: string;
}

export const purposes = ["settlement", "appRecord", "externalMutation", "observation", "optional"] as const;
export type Purpose = (typeof purposes)[number];

export type GrowthRequest =
  | { readonly operation: string; readonly purpose: Exclude<Purpose, "optional">; readonly peak: ReadonlyArray<{ readonly pool: string; readonly bytes: number }> }
  | { readonly operation: string; readonly purpose: "optional"; readonly peak: ReadonlyArray<{ readonly pool: string; readonly bytes: number | undefined }> };

export interface Obligation {
  readonly id: string;
  readonly pool: string;
  readonly bytes: number;
}

export interface Recovered {
  readonly obligations: ReadonlyArray<Obligation>;
  readonly staged: ReadonlyArray<string>;
}

export class GrowthDeferred extends Schema.TaggedError<GrowthDeferred>()("GrowthDeferred", {
  operation: Schema.String,
  reason: Schema.Literals(["NoCapacity", "UnknownCapacity", "UnknownPeak"]),
}) {}

export class BoundReached extends Schema.TaggedError<BoundReached>()("BoundReached", { operation: Schema.String, pool: Schema.String, bound: Schema.Number }) {}

export const purposeOrder: Order.Order<GrowthRequest> = Order.mapInput(Order.Number, (request: GrowthRequest) => purposes.indexOf(request.purpose));

export interface Reservation {
  readonly _tag: "Reservation";
  readonly operation: string;
  readonly grew: (pool: string, bytes: number) => Effect.Effect<void, BoundReached>;
  readonly output: (file: string) => Effect.Effect<void>;
}

export type Answer = Reservation | StorageFull | GrowthDeferred;

export interface AuthorityOptions {
  readonly pools: ReadonlyArray<Pool>;
  readonly sample: (pool: Pool) => Effect.Effect<number | undefined>;
  readonly recovered: Effect.Effect<Recovered>;
}

interface Active {
  readonly request: GrowthRequest;
  readonly bound: ReadonlyMap<string, number>;
  readonly remaining: Map<string, number>;
  readonly outputs: Array<string>;
}

const isActive = (answer: Active | StorageFull | GrowthDeferred): answer is Active => !("_tag" in answer);

const sumBy = <A>(values: Iterable<A>, bytes: (value: A) => number) => {
  let total = 0;
  for (const value of values) total += bytes(value);
  return total;
};

export const makeAuthority = (options: AuthorityOptions) =>
  Effect.gen(function* () {
    const pools = new Map(options.pools.map((pool) => [pool.id, pool]));
    const lock = yield* Semaphore.make(1);
    const active = new Set<Active>();
    const obligations = new Map<string, Obligation>();

    const poolOf = (id: string) => {
      const pool = pools.get(id);
      if (pool === undefined) throw new Error(`no storage pool ${id}`);
      return pool;
    };
    const backingOf = (id: string) => poolOf(id).backing;

    const recovered = yield* options.recovered;
    for (const obligation of recovered.obligations) obligations.set(obligation.id, obligation);
    yield* Effect.sync(() => {
      for (const file of recovered.staged) rmSync(file, { force: true });
    });

    const reservedOn = (backing: string) => sumBy(active, (entry) => sumBy(entry.remaining, ([pool, bytes]) => (backingOf(pool) === backing ? bytes : 0)));
    const owedOn = (backing: string) => sumBy(obligations.values(), (obligation) => (backingOf(obligation.pool) === backing ? obligation.bytes : 0));

    const decided = (request: GrowthRequest): Effect.Effect<Active, StorageFull | GrowthDeferred> =>
      Effect.gen(function* () {
        const optional = request.purpose === "optional";
        const peaks = new Map<string, number>();
        for (const { pool, bytes } of request.peak) {
          if (bytes === undefined) return yield* new GrowthDeferred({ operation: request.operation, reason: "UnknownPeak" });
          if (optional && !pools.has(pool)) return yield* new GrowthDeferred({ operation: request.operation, reason: "UnknownCapacity" });
          poolOf(pool);
          peaks.set(pool, (peaks.get(pool) ?? 0) + bytes);
        }
        const needed = new Map<string, number>();
        for (const [pool, bytes] of peaks) needed.set(backingOf(pool), (needed.get(backingOf(pool)) ?? 0) + bytes);
        for (const [backing, bytes] of needed) {
          const members = [...pools.values()].filter((pool) => pool.backing === backing);
          const samples = yield* Effect.forEach(members, (pool) => Effect.map(options.sample(pool), (available) => ({ pool, available })));
          if (samples.some(({ available }) => available === undefined)) {
            if (optional) return yield* new GrowthDeferred({ operation: request.operation, reason: "UnknownCapacity" });
            continue;
          }
          const tightest = samples.reduce((least, sample) => ((sample.available ?? 0) < (least.available ?? 0) ? sample : least));
          const free = (tightest.available ?? 0) - reservedOn(backing) - (request.purpose === "settlement" ? 0 : owedOn(backing));
          if (bytes > free) {
            if (optional) return yield* new GrowthDeferred({ operation: request.operation, reason: "NoCapacity" });
            return yield* Effect.fail(storageFull(tightest.pool.target, tightest.pool.limit));
          }
        }
        const entry: Active = { request, bound: new Map(peaks), remaining: new Map(peaks), outputs: [] };
        active.add(entry);
        return entry;
      });

    const reservationOf = (entry: Active): Reservation => ({
      _tag: "Reservation",
      operation: entry.request.operation,
      grew: (pool, bytes) =>
        lock.withPermits(1)(
          Effect.suspend(() => {
            const left = (entry.remaining.get(pool) ?? 0) - bytes;
            if (left < 0 && entry.request.purpose === "optional") return Effect.fail(new BoundReached({ operation: entry.request.operation, pool, bound: entry.bound.get(pool) ?? 0 }));
            entry.remaining.set(pool, Math.max(0, left));
            return Effect.void;
          }),
        ),
      output: (file) => Effect.sync(() => void entry.outputs.push(file)),
    });

    const released = (entries: ReadonlyArray<Active>, exit: Exit.Exit<unknown, unknown>) =>
      lock.withPermits(1)(
        Effect.sync(() => {
          for (const entry of entries) {
            active.delete(entry);
            if (entry.request.purpose === "optional" && Exit.isFailure(exit)) for (const file of entry.outputs) rmSync(file, { force: true });
          }
        }),
      );

    const round = (requests: ReadonlyArray<GrowthRequest>) =>
      Effect.map(
        Effect.acquireRelease(
          lock.withPermits(1)(
            Effect.gen(function* () {
              const ranked = Arr.sort(
                requests.map((request, index) => ({ request, index })),
                Order.mapInput(purposeOrder, (entry: { readonly request: GrowthRequest }) => entry.request),
              );
              const answered: Array<{ readonly index: number; readonly answer: Active | StorageFull | GrowthDeferred }> = [];
              for (const { request, index } of ranked) answered.push({ index, answer: yield* Effect.catch(decided(request), Effect.succeed) });
              return Arr.sort(answered, Order.mapInput(Order.Number, (entry: { readonly index: number }) => entry.index)).map(({ answer }) => answer);
            }),
          ),
          (answers, exit) => released(answers.filter(isActive), exit),
        ),
        (answers): ReadonlyArray<Answer> => answers.map((answer) => (isActive(answer) ? reservationOf(answer) : answer)),
      );

    const reserve = (request: GrowthRequest) => Effect.map(Effect.acquireRelease(lock.withPermits(1)(decided(request)), (entry, exit) => released([entry], exit)), reservationOf);

    const oblige = (obligation: Obligation) => lock.withPermits(1)(Effect.sync(() => void obligations.set(obligation.id, obligation)));
    const discharge = (id: string) => lock.withPermits(1)(Effect.sync(() => void obligations.delete(id)));
    const reserved = (pool: string) => lock.withPermits(1)(Effect.sync(() => sumBy(active, (entry) => entry.remaining.get(pool) ?? 0)));

    return { round, reserve, oblige, discharge, reserved };
  });

export type Authority = Effect.Success<ReturnType<typeof makeAuthority>>;

export interface Growth {
  readonly reserve: (request: GrowthRequest) => Effect.Effect<Reservation, StorageFull | GrowthDeferred, Scope.Scope>;
  readonly poolOf: (file: string) => string;
  readonly exhausted: (store: string, sql: SqlClient.SqlClient, file: string) => <A, E>(write: Effect.Effect<A, E>) => Effect.Effect<A, E | StorageFull>;
}

const exhausted =
  (store: string, sql: SqlClient.SqlClient, file: string) =>
  <A, E>(write: Effect.Effect<A, E>): Effect.Effect<A, E | StorageFull> =>
    Effect.catch(write, (error: E): Effect.Effect<never, E | StorageFull> => {
      const limit = error instanceof SqlError.SqlError ? exportDiagnosed(sql, file, error) : Effect.succeed(error instanceof ExportIoFailed ? fileLimitOf(error.code) : undefined);
      return Effect.flatMap(limit, (found) => Effect.fail(found === undefined ? error : storageFull(store, found)));
    });

const deviceOf = (directory: string) => String(statSync(directory).dev);

export const volumePool = (directory: string): Pool => {
  const device = deviceOf(directory);
  return { id: `volume:${device}`, limit: "volume", target: "the volume of the mirror stores", backing: device, at: directory };
};

export const volumeSample = (pool: Pool) => (pool.at === undefined ? Effect.succeed(undefined) : Effect.map(availableAt(pool.at), ({ available }) => (isKnown(available) ? available : undefined)));

export const growthOf = (authority: Pick<Authority, "reserve">): Growth => ({ reserve: authority.reserve, poolOf: (file) => `volume:${deviceOf(path.dirname(file))}`, exhausted });

export const volumeGrowth = (directories: ReadonlyArray<string>) =>
  Effect.map(makeAuthority({ pools: directories.map(volumePool), sample: volumeSample, recovered: Effect.succeed({ obligations: [], staged: [] }) }), growthOf);
