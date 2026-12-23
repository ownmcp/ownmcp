import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Context, Duration, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { processTable, type Row } from "../../../packages/browser/processes.ts";
import { accountLayout, writeRecord } from "../../../packages/browser/profile.ts";
import { layerNoSource } from "../src/accounts.ts";
import { AccountLease } from "../src/dispatch.ts";
import { layerChromeLease } from "../src/lease.ts";
import { scratch } from "./harness.ts";
import { chromeEnrolment, enrolled, enrolledOpen, sourceWith } from "./platform-engine.ts";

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
          yield* Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(BunServices.layer)));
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
    const table = Effect.suspend(() => {
      listings += 1;
      return processTable();
    });
    await Effect.runPromise(Effect.scoped(Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(BunServices.layer)))));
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
    expect(refusals.map(({ _tag, account }) => ({ _tag, account }))).toEqual([
      { _tag: "NoSignIn", account: "open-1" },
      { _tag: "SessionUnavailable", account: "unknown" },
      { _tag: "SessionUnavailable", account: "a" },
    ]);
  });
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
        const fiber = yield* Effect.forkChild(Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(BunServices.layer))));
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
    await Effect.runPromise(Effect.scoped(Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(BunServices.layer)))));
    expect({ withinTime: performance.now() - started < 1_500, listings, record: existsSync(layout.record) }).toEqual({ withinTime: true, listings: 2, record: true });
  }, 60_000);

  test("E13: waits past 1 s for a recorded holder that ends slowly after its end, and recovers it within 25 s", async () => {
    const data = scratch("lease-slow-end");
    const layout = accountLayout(data, "a");
    const holder: Row = { pid: 2_147_483_600, name: undefined, owner: undefined, parent: 1, group: 2_147_483_600, created: "1", zombie: false, args: ["chrome", `--user-data-dir=${layout.profile}`] };
    await Effect.runPromise(writeRecord(layout, { pid: holder.pid, created: "1", profile: layout.profile }));
    const started = performance.now();
    const table = Effect.sync((): ReadonlyArray<Row> => (performance.now() - started < 2_000 ? [holder] : []));
    await Effect.runPromise(Effect.scoped(Layer.build(layerChromeLease(data, undefined, table).pipe(Layer.provideMerge(layerNoSource), Layer.provide(BunServices.layer)))));
    const elapsed = performance.now() - started;
    expect({ pastOneSecond: elapsed >= 2_000, withinDeadline: elapsed < 25_000, record: existsSync(layout.record) }).toEqual({ pastOneSecond: true, withinDeadline: true, record: false });
  }, 60_000);
});
