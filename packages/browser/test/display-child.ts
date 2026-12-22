import { Effect } from "effect";
import { privateDisplay } from "../display.ts";
import { accountLayout } from "../profile.ts";
import { run } from "./support.ts";

const [data, account] = process.argv.slice(2);
if (data === undefined || account === undefined) process.exit(2);
await run(
  Effect.scoped(
    Effect.gen(function* () {
      console.log(JSON.stringify(yield* privateDisplay(accountLayout(data, account))));
      return yield* Effect.never;
    }),
  ),
);
