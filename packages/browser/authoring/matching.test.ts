import { expect, test } from "bun:test";
import { establish, memoryCustodian } from "@ownmcp.dev/core/redact";
import { pictureSecret } from "@ownmcp.dev/fixture-site";
import { Effect } from "effect";
import { workOf } from "../test/turns.ts";
import { makeMatching } from "./matching.ts";

test("20,000 equal credentials are found in less than 3 times the work of as many in parts of 2,500", async () => {
  const comparison = await Effect.runPromise(establish(["accounts"], [memoryCustodian("accounts", [{ value: pictureSecret, identified: true }])]));
  const { inNeighbours } = await Effect.runPromise(makeMatching({ comparison, page: Effect.succeed, rows: () => new Map() }, Effect.void));
  const found = async (count: number) => (await Effect.runPromise(inNeighbours(Array.from({ length: count }, () => pictureSecret)))).size;
  const [part, whole, repeats] = [2_500, 20_000, 8];
  const foundIn = async (count: number) => {
    let sum = 0;
    while (sum < whole * repeats) sum += await found(count);
  };
  expect([await found(part), await found(whole)]).toEqual([part, whole]);
  const [inParts, atOnce] = [await workOf(() => foundIn(part)), await workOf(() => foundIn(whole))];
  expect(atOnce / inParts).toBeLessThan(3);
});
