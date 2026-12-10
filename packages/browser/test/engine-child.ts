import { Effect } from "effect";
import { layoutIn } from "../profile.ts";
import { generation } from "../supervisor.ts";
import { run } from "./support.ts";

const [executable, data] = process.argv.slice(2);
if (executable === undefined || data === undefined) process.exit(2);
await run(
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* generation({ executable, layout: layoutIn(data), admission: Effect.void });
      console.log(JSON.stringify({ pid: started.pid }));
      return yield* Effect.never;
    }),
  ),
);
