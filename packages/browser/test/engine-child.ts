import { existsSync } from "node:fs";
import { Effect } from "effect";
import { processTable } from "../processes.ts";
import { legacyLayout } from "../profile.ts";
import { generation } from "../supervisor.ts";
import { run } from "./support.ts";

const [executable, data, hold] = process.argv.slice(2);
if (executable === undefined || data === undefined) process.exit(2);
const layout = legacyLayout(data);
const heldOnceRecorded = Effect.suspend(() => {
  if (!existsSync(layout.record)) return processTable();
  console.log(JSON.stringify({ held: true }));
  return Effect.never;
});
const table = hold === "hold-once-recorded" ? heldOnceRecorded : processTable();
await run(
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* generation({ executable, layout, admission: Effect.void, table });
      console.log(JSON.stringify({ pid: started.pid }));
      return yield* Effect.never;
    }),
  ),
);
