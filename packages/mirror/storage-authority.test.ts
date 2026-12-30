import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { type Answer, type GrowthRequest, makeAuthority, type Obligation, type Pool, type Recovered } from "./storage-authority.ts";
import { outcome } from "./test/lifetime-support.ts";
import { scratch } from "./test/support.ts";

const pools: ReadonlyArray<Pool> = [
  { id: "volume-a", limit: "volume", target: "the volume of the mirror", backing: "dev-1" },
  { id: "volume-b", limit: "volume", target: "the volume of the staging", backing: "dev-1" },
  { id: "volume-c", limit: "volume", target: "the volume of the media", backing: "dev-2" },
  { id: "ceiling-a", limit: "pageCeiling", target: "the mirror of account a", backing: "db-a" },
];

const disk = (initial: Readonly<Record<string, number | undefined>>) => {
  const free = new Map(Object.entries(initial));
  return { free, sample: (pool: Pool) => Effect.sync(() => free.get(pool.backing)) };
};

const authorityOf = (free: ReturnType<typeof disk>, recovered: Recovered = { obligations: [], staged: [] }) => makeAuthority({ pools, sample: free.sample, recovered: Effect.succeed(recovered) });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

const request = (operation: string, purpose: Exclude<GrowthRequest["purpose"], "optional">, peak: Readonly<Record<string, number>>): GrowthRequest => ({
  operation,
  purpose,
  peak: Object.entries(peak).map(([pool, bytes]) => ({ pool, bytes })),
});

const optional = (operation: string, peak: Readonly<Record<string, number | undefined>>): GrowthRequest => ({
  operation,
  purpose: "optional",
  peak: Object.entries(peak).map(([pool, bytes]) => ({ pool, bytes })),
});

const tagOf = (answer: Answer | undefined) => (answer === undefined ? "none" : answer._tag);

describe("the installation growth authority", () => {
  test("a vector that one limit cannot fund is refused whole and leaves zero reservation on every limit", () =>
    run(
      Effect.gen(function* () {
        const authority = yield* authorityOf(disk({ "dev-1": 10_000, "dev-2": 10_000, "db-a": 500 }));
        const refused = yield* Effect.flip(authority.reserve(request("write", "externalMutation", { "volume-a": 800, "ceiling-a": 800 })));
        expect(refused).toEqual({ _tag: "StorageFull", store: "the mirror of account a", limit: "pageCeiling" });
        expect({ volume: yield* authority.reserved("volume-a"), ceiling: yield* authority.reserved("ceiling-a") }).toEqual({ volume: 0, ceiling: 0 });
      }),
    ));

  test("an active reservation is deducted from the next grant, and closing its scope returns the remainder", () =>
    run(
      Effect.gen(function* () {
        const authority = yield* authorityOf(disk({ "dev-1": 1_000, "dev-2": 1_000, "db-a": 1_000 }));
        const scope = yield* Scope.make();
        yield* authority.reserve(request("first", "observation", { "volume-a": 700 })).pipe(Scope.provide(scope));
        const second = yield* Effect.flip(authority.reserve(request("second", "observation", { "volume-a": 400 })));
        expect(second).toEqual({ _tag: "StorageFull", store: "the volume of the mirror", limit: "volume" });
        const fits = yield* Effect.scoped(Effect.map(authority.reserve(request("fits", "observation", { "volume-a": 300 })), ({ operation }) => operation));
        expect(fits).toBe("fits");
        yield* Scope.close(scope, Exit.void);
        expect(yield* authority.reserved("volume-a")).toBe(0);
        const third = yield* authority.reserve(request("third", "observation", { "volume-a": 400 }));
        expect(third.operation).toBe("third");
      }),
    ));

  test("the settlement headroom of admitted journal entries is kept from other work and open to settlements", () =>
    run(
      Effect.gen(function* () {
        const authority = yield* authorityOf(disk({ "dev-1": 1_000, "dev-2": 1_000, "db-a": 1_000 }));
        yield* authority.oblige({ id: "entry-1", pool: "volume-a", bytes: 600 });
        const record = yield* Effect.flip(authority.reserve(request("app record", "appRecord", { "volume-a": 500 })));
        expect(record).toEqual({ _tag: "StorageFull", store: "the volume of the mirror", limit: "volume" });
        const fits = yield* Effect.scoped(Effect.map(authority.reserve(request("app record", "appRecord", { "volume-a": 400 })), ({ operation }) => operation));
        expect(fits).toBe("app record");
        const settlement = yield* authority.reserve(request("settle entry-1", "settlement", { "volume-a": 900 }));
        expect(settlement.operation).toBe("settle entry-1");
      }),
    ));

  test("live requests for the same space are granted in purpose order, whatever their submission order", () =>
    run(
      Effect.gen(function* () {
        const authority = yield* authorityOf(disk({ "dev-1": 1_000, "dev-2": 1_000, "db-a": 1_000 }));
        const answers = yield* authority.round([
          optional("backfill", { "volume-a": 600 }),
          request("observation", "observation", { "volume-a": 600 }),
          request("mutation", "externalMutation", { "volume-a": 600 }),
          request("record", "appRecord", { "volume-a": 600 }),
          request("settlement", "settlement", { "volume-a": 600 }),
        ]);
        expect(answers.map(tagOf)).toEqual(["GrowthDeferred", "StorageFull", "StorageFull", "StorageFull", "Reservation"]);
      }),
    ));

  test("concurrent requests over two pools never grant more than the sampled space", () =>
    run(
      Effect.gen(function* () {
        const free = disk({ "dev-1": 1_000, "dev-2": 1_000, "db-a": 1_000 });
        const gate = yield* Deferred.make<void>();
        const slowed = { ...free, sample: (pool: Pool) => Effect.andThen(Effect.yieldNow, free.sample(pool)) };
        const authority = yield* authorityOf(slowed);
        const fibers = yield* Effect.forEach(Array.from({ length: 10 }, (_, index) => index), (index) =>
          Effect.forkChild(Effect.andThen(Deferred.await(gate), Effect.exit(authority.reserve(request(`write-${index}`, "observation", { "volume-a": 300, "volume-c": 1 }))))),
        );
        yield* Deferred.succeed(gate, undefined);
        const exits = yield* Effect.forEach(fibers, Fiber.join);
        expect(exits.filter(Exit.isSuccess).length).toBe(3);
        expect(yield* authority.reserved("volume-a")).toBe(900);
      }),
    ));

  test("bytes an operation reports as allocated leave its reservation, so a fresh sample counts them once", () =>
    run(
      Effect.gen(function* () {
        const free = disk({ "dev-1": 1_000, "dev-2": 1_000, "db-a": 1_000 });
        const authority = yield* authorityOf(free);
        const growing = yield* authority.reserve(request("write", "observation", { "volume-a": 600 }));
        free.free.set("dev-1", 600);
        yield* growing.grew("volume-a", 400);
        const next = yield* authority.reserve(request("next", "observation", { "volume-a": 400 }));
        expect({ next: next.operation, reserved: yield* authority.reserved("volume-a") }).toEqual({ next: "next", reserved: 600 });
      }),
    ));

  test("optional work stops at its bound and retires only its own incomplete output", () =>
    scratch((directory) =>
      run(
        Effect.gen(function* () {
          const authority = yield* authorityOf(disk({ "dev-1": 10_000, "dev-2": 10_000, "db-a": 10_000 }));
          const own = path.join(directory, "rebuild.partial");
          const kept = path.join(directory, "download.part");
          const other = path.join(directory, "unrelated.part");
          for (const file of [own, kept, other]) writeFileSync(file, "partial");
          const stopped = yield* Effect.exit(
            Effect.scoped(
              Effect.gen(function* () {
                const reservation = yield* authority.reserve(optional("rebuild", { "volume-a": 500 }));
                yield* reservation.output(own);
                yield* reservation.grew("volume-a", 400);
                yield* reservation.grew("volume-a", 200);
              }),
            ),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const reservation = yield* authority.reserve(optional("download", { "volume-a": 500 }));
              yield* reservation.output(kept);
              yield* reservation.grew("volume-a", 500);
            }),
          );
          expect({ stopped: outcome(stopped), own: existsSync(own), kept: existsSync(kept), other: existsSync(other) }).toEqual({ stopped: "BoundReached", own: false, kept: true, other: true });
        }),
      ),
    ));

  test("optional work with an unknown peak or an unknown capacity is deferred", () =>
    run(
      Effect.gen(function* () {
        const authority = yield* authorityOf(disk({ "dev-1": 10_000, "dev-2": undefined, "db-a": 10_000 }));
        const unknownPeak = yield* Effect.flip(authority.reserve(optional("backfill", { "volume-a": undefined })));
        const unknownCapacity = yield* Effect.flip(authority.reserve(optional("download", { "volume-c": 10 })));
        expect([unknownPeak, unknownCapacity]).toMatchObject([
          { _tag: "GrowthDeferred", reason: "UnknownPeak" },
          { _tag: "GrowthDeferred", reason: "UnknownCapacity" },
        ]);
      }),
    ));

  test("optional work on a pool that the authority does not know is deferred", () =>
    run(
      Effect.gen(function* () {
        const authority = yield* authorityOf(disk({ "dev-1": 1_000, "dev-2": 1_000, "db-a": 1_000 }));
        expect(yield* Effect.flip(authority.reserve(optional("file", { "volume-new": 100 })))).toMatchObject({ _tag: "GrowthDeferred", reason: "UnknownCapacity" });
      }),
    ));

  test("after a restart the authority restores journal obligations and removes surviving optional output before it admits work", () =>
    scratch((directory) =>
      run(
        Effect.gen(function* () {
          const staged = path.join(directory, "index-rebuild.partial");
          const unrelated = path.join(directory, "mirror.db");
          writeFileSync(staged, "partial");
          writeFileSync(unrelated, "store");
          const obligations: ReadonlyArray<Obligation> = [{ id: "entry-7", pool: "volume-a", bytes: 700 }];
          const authority = yield* authorityOf(disk({ "dev-1": 1_000, "dev-2": 1_000, "db-a": 1_000 }), { obligations, staged: [staged] });
          const deferred = yield* Effect.flip(authority.reserve(optional("rebuild", { "volume-a": 400 })));
          const settled = yield* authority.reserve(request("settle entry-7", "settlement", { "volume-a": 700 }));
          expect({ deferred: deferred._tag, settled: settled.operation, staged: existsSync(staged), unrelated: existsSync(unrelated) }).toEqual({ deferred: "GrowthDeferred", settled: "settle entry-7", staged: false, unrelated: true });
        }),
      ),
    ));

  test("limits that share one backing pool add their peaks against one sample", () =>
    run(
      Effect.gen(function* () {
        const authority = yield* authorityOf(disk({ "dev-1": 1_000, "dev-2": 1_000, "db-a": 1_000 }));
        const shared = yield* Effect.flip(authority.reserve(request("copy", "observation", { "volume-a": 600, "volume-b": 600 })));
        const apart = yield* authority.reserve(request("copy", "observation", { "volume-a": 600, "volume-c": 600 }));
        expect({ shared: shared._tag, apart: apart._tag }).toEqual({ shared: "StorageFull", apart: "Reservation" });
      }),
    ));
});
