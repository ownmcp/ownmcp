import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { traceOf } from "@ownmcp.dev/core/log";
import { Cause, Context, Duration, Effect, Exit, Fiber, Layer, Result } from "effect";
import { TestClock } from "effect/testing";
import { type Candidate, InstalledChromes } from "../../../packages/browser/locator.ts";
import { processTable, type Row } from "../../../packages/browser/processes.ts";
import { accountLayout, writeRecord } from "../../../packages/browser/profile.ts";
import { undeletable } from "../../../packages/browser/test/support.ts";
import { layerNoSource } from "../src/accounts.ts";
import { layerCandidates } from "../src/candidates.ts";
import { AccountLease } from "../src/dispatch.ts";
import { layerChromeLease } from "../src/lease.ts";
import { scratch } from "./harness.ts";
import { chromeEnrolment, enrolled, enrolledOpen, fixtureRecipe, integration, layerFenceOpen, sourceWith } from "./platform-engine.ts";

const services = Layer.mergeAll(BunServices.layer, layerCandidates, layerFenceOpen);

describe("the Chrome lease of an installation without accounts", () => {
  test("E7: lists no processes, starts no Chrome and writes no file when the daemon builds it", async () => {
    const data = scratch("lease-empty");
    const chromesOn = (rows: Effect.Success<ReturnType<typeof processTable>>) => rows.filter((row) => row.args?.includes(data) === true);
    let listings = 0;
    const table = Effect.suspend(() => {
      listings += 1;
      return processTable();
    });
    const observed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(services)));
          return { listings, files: readdirSync(data, { recursive: true }), chromes: chromesOn(yield* processTable()) };
        }),
      ),
    );
    expect(observed).toEqual({ listings: 0, files: [], chromes: [] });
  });

  test("E8: lists the processes once for two recorded profiles and removes both records", async () => {
    const data = scratch("lease-records");
    const layouts = ["a", "b"].map((account) => accountLayout(data, account));
    for (const layout of layouts) await Effect.runPromise(writeRecord(layout, { pid: 2_147_483_646, created: "never", profile: layout.profile }));
    let listings = 0;
    const table = Effect.sync((): ReadonlyArray<Row> => {
      listings += 1;
      return [];
    });
    await Effect.scoped(Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(services)))).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
    expect({ listings, records: layouts.map((layout) => existsSync(layout.record)) }).toEqual({ listings: 1, records: [false, false] });
  });
});

describe("the sign-in window of an account", () => {
  const refusal = (account: string, origin: string) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(chromeEnrolment(scratch("lease-window"), sourceWith([enrolled("a"), enrolledOpen("open-1")])).enrolment);
          return yield* Effect.flip(Context.get(context, AccountLease).window(account, origin));
        }),
      ),
    );

  test("tells an account without a sign-in apart from an account it does not know and an origin the account does not have", async () => {
    const refusals = [await refusal("open-1", "http://127.0.0.1:8787"), await refusal("unknown", "http://127.0.0.1:8787"), await refusal("a", "https://elsewhere.example")];
    expect(refusals.map((refused) => ({ _tag: refused._tag, account: "account" in refused ? refused.account : undefined }))).toEqual([
      { _tag: "NoSignIn", account: "open-1" },
      { _tag: "SessionUnavailable", account: "unknown" },
      { _tag: "SessionUnavailable", account: "a" },
    ]);
  });
});

describe("the sign-in window of an account without a usable Chrome", () => {
  const installed: Readonly<Record<string, ReadonlyArray<Candidate>>> = {
    absent: [],
    version: [{ executable: process.execPath, channel: "stable", version: () => "1.0.0.0" }],
    channel: [{ executable: process.execPath, channel: "beta", version: () => "999.0.0.0" }],
  };

  for (const [reason, chromes] of Object.entries(installed))
    test(`names the missing Chrome with the reason ${reason}, writes no file, and a call gets SessionUnavailable`, async () => {
      const data = scratch("lease-no-chrome");
      const seen = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const lease = Context.get(yield* Layer.build(chromeEnrolment(data, sourceWith([enrolled("a")])).enrolment), AccountLease);
            const window = yield* Effect.flip(lease.window("a", "http://127.0.0.1:8787"));
            const call = yield* Effect.flip(lease.leaseOf("a").acquire("http://127.0.0.1:8787"));
            return { window: { ...window }, call: call._tag, files: readdirSync(data) };
          }),
        ).pipe(Effect.provideService(InstalledChromes, Effect.succeed(chromes))),
      );
      expect(seen).toEqual({ window: expect.objectContaining({ _tag: "ChromeMissing", account: "a", reason }), call: "SessionUnavailable", files: [] });
    });
});

describe("forgetting an account whose Chrome does not run", () => {
  const forgotten = (data: string, account: string) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lease = Context.get(yield* Layer.build(chromeEnrolment(data, sourceWith([enrolled("a")])).enrolment), AccountLease);
          return Result.match(yield* Effect.result(lease.forget(account)), { onSuccess: () => "forgotten", onFailure: ({ _tag }) => _tag });
        }),
      ),
    );

  const signedIn = (data: string, account: string) => {
    const { root, profile } = accountLayout(data, account);
    const folder = path.join(profile, "Default");
    mkdirSync(folder, { recursive: true });
    const cookies = path.join(folder, "Cookies");
    writeFileSync(cookies, `session of ${account}`);
    return { root, cookies };
  };

  test("removes the folder of a, leaves the folder of b, and refuses an account the engine does not know", async () => {
    const data = scratch("lease-forget");
    const [a, b] = [signedIn(data, "a"), signedIn(data, "b")];
    const outcomes = [await forgotten(data, "b"), await forgotten(data, "a"), await forgotten(data, "a")];
    expect({ outcomes, a: existsSync(a.root), b: readFileSync(b.cookies, "utf8") }).toEqual({ outcomes: ["SessionUnavailable", "forgotten", "forgotten"], a: false, b: "session of b" });
  });

  test.skipIf(process.getuid?.() === 0)("fails with FolderKept while a file of a cannot be deleted, and removes the rest at the next try", async () => {
    const data = scratch("lease-forget-held");
    const { root, cookies } = signedIn(data, "a");
    const release = await undeletable(cookies);
    const refused = await forgotten(data, "a").finally(release);
    expect({ refused, next: await forgotten(data, "a"), left: existsSync(root) }).toEqual({ refused: "FolderKept", next: "forgotten", left: false });
  });

  test("removes the folder of a although its caller goes away in the middle", async () => {
    const data = scratch("lease-forget-cancelled");
    const { root } = signedIn(data, "a");
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holds = false;
    const table = Effect.promise(async (): Promise<ReadonlyArray<Row>> => {
      if (!holds) return [];
      reached.resolve();
      await release.promise;
      return [];
    });
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lease = Context.get(yield* Layer.build(chromeEnrolment(data, sourceWith([enrolled("a")]), undefined, undefined, undefined, table).enrolment), AccountLease);
          holds = true;
          const caller = yield* Effect.forkChild(lease.forget("a"));
          yield* Effect.promise(() => reached.promise);
          yield* Fiber.interrupt(caller);
          const before = existsSync(root);
          release.resolve();
          for (const deadline = Date.now() + 5_000; existsSync(root) && Date.now() < deadline; ) yield* Effect.sleep("20 millis");
          return { before, after: existsSync(root) };
        }),
      ),
    );
    expect(seen).toEqual({ before: true, after: false });
  });
});

test("a recipe whose probe cannot be built leaves the class of the failure in the log text, and neither the operation nor the origin", async () => {
  const unbuilt = { ...fixtureRecipe, origins: new Map([...fixtureRecipe.origins].map(([origin, held]) => [origin, { ...held, probe: "getConversation" }])) };
  const [origin = ""] = fixtureRecipe.origins.keys();
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(chromeEnrolment(scratch("lease-unbuilt"), sourceWith([enrolled("a")]), undefined, new Map([[integration, unbuilt]])).enrolment);
        yield* Context.get(context, AccountLease).leaseOf("a").acquire(origin);
      }),
    ),
  );
  expect(Exit.isFailure(exit) && traceOf(Cause.squash(exit.cause))).toBe("The recipe does not compile, caused by ProbeUnbuilt");
});

describe("the Chrome lease while a Chrome process of a recorded profile exits", () => {
  const exiting: Row = { pid: 4242, name: undefined, owner: undefined, parent: 1, group: 4242, created: undefined, zombie: false, args: undefined };

  const recovery = async (unreadableReads: number, steps: ReadonlyArray<Duration.Duration>, stalled = false) => {
    const data = scratch("lease-exiting");
    const layout = accountLayout(data, "a");
    await Effect.runPromise(writeRecord(layout, { pid: 2_147_483_646, created: "never", profile: layout.profile }));
    let listings = 0;
    const table = stalled ? Effect.never : Effect.sync((): ReadonlyArray<Row> => (listings++ < unreadableReads ? [exiting] : []));
    return Effect.scoped(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(services))));
        const seen: Array<{ readonly built: boolean; readonly record: boolean }> = [];
        for (const step of steps) {
          yield* TestClock.adjust(step);
          seen.push({ built: fiber.pollUnsafe() !== undefined, record: existsSync(layout.record) });
        }
        yield* Fiber.interrupt(fiber);
        return { listings, seen };
      }),
    ).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
  };

  test("E9: lists again while the row is unreadable and removes the record once it leaves", async () => {
    expect(await recovery(3, [Duration.millis(350)])).toEqual({ listings: 4, seen: [{ built: true, record: false }] });
  });

  test("E10: keeps the record of a row that stays unreadable and finishes recovery once 1 s ends, and not before", async () => {
    const { seen } = await recovery(Number.POSITIVE_INFINITY, [Duration.millis(850), Duration.millis(200)]);
    expect(seen).toEqual([
      { built: false, record: true },
      { built: true, record: true },
    ]);
  });

  test("E11: keeps the record when the first listing stalls and finishes recovery once 1 s ends, and not before", async () => {
    const { seen } = await recovery(0, [Duration.millis(950), Duration.millis(100)], true);
    expect(seen).toEqual([
      { built: false, record: true },
      { built: true, record: true },
    ]);
  });

  test("E12: finishes recovery within 1 s of its start when the listings before the end of a recorded holder stall", async () => {
    const data = scratch("lease-stalled");
    const layout = accountLayout(data, "a");
    await Effect.runPromise(writeRecord(layout, { pid: 2_147_483_600, created: "1", profile: layout.profile }));
    let listings = 0;
    const table = Effect.suspend((): Effect.Effect<ReadonlyArray<Row>> => (listings++ === 0 ? Effect.succeed([exiting]) : Effect.never));
    const started = performance.now();
    await Effect.runPromise(Effect.scoped(Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(services)))));
    expect({ withinTime: performance.now() - started < 1_500, listings, record: existsSync(layout.record) }).toEqual({ withinTime: true, listings: 2, record: true });
  }, 60_000);

  test("E13: waits past 1 s for a recorded holder that ends slowly after its end, and recovers it within 25 s", async () => {
    const data = scratch("lease-slow-end");
    const layout = accountLayout(data, "a");
    const holder: Row = { pid: 2_147_483_600, name: undefined, owner: undefined, parent: 1, group: 2_147_483_600, created: "1", zombie: false, args: ["chrome", `--user-data-dir=${layout.profile}`] };
    await Effect.runPromise(writeRecord(layout, { pid: holder.pid, created: "1", profile: layout.profile }));
    const started = performance.now();
    const table = Effect.sync((): ReadonlyArray<Row> => (performance.now() - started < 2_000 ? [holder] : []));
    await Effect.runPromise(Effect.scoped(Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(services)))));
    const elapsed = performance.now() - started;
    expect({ pastOneSecond: elapsed >= 2_000, withinDeadline: elapsed < 25_000, record: existsSync(layout.record) }).toEqual({ pastOneSecond: true, withinDeadline: true, record: false });
  }, 60_000);

  test("K3: recovers the leftover of b although the processes of a take 2 s to end", async () => {
    const data = scratch("lease-slow-neighbour");
    const holders = ["a", "b"].map((account, index) => {
      const { profile } = accountLayout(data, account);
      const pid = 2_147_483_600 + index;
      return { pid, name: undefined, owner: undefined, parent: 1, group: pid, created: "1", zombie: false, args: ["chrome", `--user-data-dir=${profile}`] } satisfies Row;
    });
    const layouts = ["a", "b"].map((account) => accountLayout(data, account));
    for (const [index, layout] of layouts.entries()) await Effect.runPromise(writeRecord(layout, { pid: 2_147_483_600 + index, created: "1", profile: layout.profile }));
    const started = performance.now();
    const table = Effect.sync((): ReadonlyArray<Row> => (performance.now() - started < 2_000 ? holders : []));
    await Effect.runPromise(Effect.scoped(Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(services)))));
    expect(layouts.map((layout) => existsSync(layout.record))).toEqual([false, false]);
  }, 60_000);
});
