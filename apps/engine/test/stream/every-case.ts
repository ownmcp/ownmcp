import path from "node:path";
import { Effect } from "effect";
import { runMirror } from "../../../../packages/mirror/test/mirror-support.ts";
import { scratch } from "../harness.ts";
import { caseOf, everyCase } from "./cases.ts";
import { crossedAt } from "./crossed.ts";

const [part = 0, parts = 1] = process.argv.slice(2).map(Number);

const mine = everyCase().filter((_, index) => index % parts === part);

const shown = 20;

const wrong = await runMirror(
  Effect.gen(function* () {
    const run = yield* crossedAt(path.join(scratch("every-case"), "a.db"));
    let found = 0;
    for (const [index, dims] of mine.entries()) {
      const made = caseOf(dims);
      const [first] = yield* run(made);
      if (first !== undefined && (found += 1) <= shown) console.log(`FAIL ${made.label}: ${first}`);
      if ((index + 1) % 500 === 0) console.log(`${index + 1} of ${mine.length} cases, ${found} wrong`);
    }
    return found;
  }),
);

console.log(`part ${part} of ${parts}: ${mine.length} cases, ${wrong} wrong`);
process.exit(wrong === 0 ? 0 : 1);
