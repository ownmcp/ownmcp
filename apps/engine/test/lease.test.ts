import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Layer } from "effect";
import { processTable } from "../../../packages/browser/processes.ts";
import { accountLayout, writeRecord } from "../../../packages/browser/profile.ts";
import { layerNoSource } from "../src/accounts.ts";
import { layerChromeLease } from "../src/lease.ts";
import { scratch } from "./harness.ts";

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

  test.skip("E8: lists the processes once for two recorded profiles and removes both records", async () => {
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
