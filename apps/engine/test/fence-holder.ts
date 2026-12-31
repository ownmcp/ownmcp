import { Effect } from "effect";
import { engineFence } from "../src/fence-file.ts";

const data = process.argv[2] ?? "";

setInterval(() => undefined, 60_000);

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const fence = yield* engineFence(data);
      process.stdout.write(`${fence._tag}\n`);
      return yield* Effect.never;
    }),
  ),
);
