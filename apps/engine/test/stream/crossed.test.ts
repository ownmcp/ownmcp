import { expect, test } from "bun:test";
import path from "node:path";
import { Effect } from "effect";
import { runMirror } from "../../../../packages/mirror/test/mirror-support.ts";
import { scratch } from "../harness.ts";
import { allValues, caseOf, type Dims, everyCase, valuesIn } from "./cases.ts";
import { crossedAt } from "./crossed.ts";

const stride = 973;

const isAtTheLimit = ({ body, before, filter, trailing, end, between, target, follow, ceiling }: Dims) =>
  body === "boundary" && before === "none" && filter === "target" && !trailing && end === "open" && !between && target === "row" && follow !== "none" && ceiling === "none";

const sample = everyCase().filter((dims, index) => index % stride === 0 || isAtTheLimit(dims));

test("the sample holds each value of each axis", () => {
  expect({ all: everyCase().length, values: valuesIn(sample) }).toEqual({ all: 22_400, values: Object.fromEntries(Object.entries(allValues).map(([axis, values]) => [axis, expect.arrayContaining([...values])])) });
});

test("in each sampled order of writes, pages and gaps every page is the expected one, and each reader ends with the stored state", async () => {
  const wrong = await runMirror(
    Effect.gen(function* () {
      const run = yield* crossedAt(path.join(scratch("crossed"), "a.db"));
      const found: Array<string> = [];
      for (const dims of sample) {
        const made = caseOf(dims);
        const [first] = yield* run(made);
        if (first !== undefined) found.push(`${made.label}: ${first}`);
      }
      return found;
    }),
  );
  expect(wrong).toEqual([]);
}, 240_000);
