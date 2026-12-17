import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Layer } from "effect";
import { processTable } from "../../../packages/browser/processes.ts";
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
});
