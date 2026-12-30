import { Effect, Result } from "effect";
import { makeGenerations } from "../../src/bridge/generation.ts";
import { fetchLibrary } from "../../src/bridge/intake.ts";
import { decodeLock } from "../../src/bridge/lock.ts";
import { bridge, target } from "./library.ts";

const [installation = "", registry = "", lockFile = "", halt] = process.argv.slice(2);
const lock = Result.getOrThrow(decodeLock(await Bun.file(lockFile).text()));

await Effect.runPromise(
  fetchLibrary({ generations: makeGenerations(installation), lock, target, registry, at: (step) => (step === halt ? Effect.andThen(Effect.sync(() => process.kill(process.pid, "SIGKILL")), Effect.never) : Effect.void) }, bridge),
);
