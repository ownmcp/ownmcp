import { readFileSync } from "node:fs";
import { Effect, Logger, Result } from "effect";
import { decodeLock } from "../../src/bridge/lock.ts";
import { startWorker } from "../../src/bridge/supervisor.ts";
import { placeAt } from "./worker.ts";

const [installation = "", lockFile = ""] = process.argv.slice(2);
const lock = Result.getOrThrow(decodeLock(readFileSync(lockFile, "utf8")));

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const { pid, ready } = yield* startWorker(placeAt(installation, { lock }).worker);
      yield* ready;
      console.log(JSON.stringify({ pid }));
      return yield* Effect.never;
    }),
  ).pipe(Effect.provide(Logger.layer([Logger.make(({ message, cause }) => console.error(`${String(message)} ${cause.reasons.length}`))]))),
);
