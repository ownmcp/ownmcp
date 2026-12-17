import { Duration, Effect } from "effect";
import { processTable } from "../processes.ts";
import { legacyLayout } from "../profile.ts";
import { generation } from "../supervisor.ts";
import { run } from "./support.ts";

const [executable, data, stall] = process.argv.slice(2);
if (executable === undefined || data === undefined) process.exit(2);
const table = stall === undefined ? processTable() : Effect.andThen(Effect.sleep(Duration.millis(Number(stall))), processTable());
await run(
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* generation({ executable, layout: legacyLayout(data), admission: Effect.void, table });
      console.log(JSON.stringify({ pid: started.pid }));
      return yield* Effect.never;
    }),
  ),
);
