import { readFileSync } from "node:fs";
import { Effect, Logger, Result } from "effect";
import { decodeLock } from "../../src/bridge/lock.ts";
import { LoginAttemptId } from "@ownmcp.dev/bridge-sdk/attempt";
import { startSignIn, startWorker } from "../../src/bridge/supervisor.ts";
import { placeAt, programWith } from "./worker.ts";

const [installation = "", lockFile = "", starts] = process.argv.slice(2);
const lock = Result.getOrThrow(decodeLock(readFileSync(lockFile, "utf8")));

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      if (starts !== undefined) {
        const { worker } = placeAt(installation, { lock }, { program: programWith({ bridge: "signing", starts }) });
        const { next } = yield* startSignIn({ ...worker, attempt: LoginAttemptId.make("shows") });
        console.log(JSON.stringify((yield* next())._tag));
        return yield* Effect.never;
      }
      const { pid, ready } = yield* startWorker(placeAt(installation, { lock }).worker);
      yield* ready;
      console.log(JSON.stringify({ pid }));
      return yield* Effect.never;
    }),
  ).pipe(Effect.provide(Logger.layer([Logger.make(({ message, cause }) => console.error(`${String(message)} ${cause.reasons.length}`))]))),
);
