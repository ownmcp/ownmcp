import { Effect } from "effect";
import { mirrorMigrations } from "../mirror.ts";
import { open } from "../store.ts";
import { cache, mirrorAt, observation, runMirror } from "./mirror-support.ts";
import { keyOf } from "./support.ts";

const [file, step] = Bun.argv.slice(2);
if (file === undefined || (step !== "seed" && step !== "kill-inside" && step !== "kill-after")) {
  process.stderr.write("usage: bun expiry-child.ts <file> seed|kill-inside|kill-after\n");
  process.exit(2);
}

const { "0003_entity_expiry": expiry, ...before } = mirrorMigrations;

const kill = (label: string) =>
  Effect.sync(() => {
    process.stdout.write(`killed-${label}\n`);
    process.kill(process.pid, "SIGKILL");
  });

await runMirror(
  Effect.gen(function* () {
    if (step === "seed") {
      const { mirror } = yield* mirrorAt(file, "fresh", before);
      yield* mirror.put(observation("c1", "alphatoken copy", { retention: cache(1_000) }));
      yield* mirror.put(observation("c2", "bravotoken copy", { retention: cache(3_000) }));
      yield* mirror.put(observation("c3", "charlietoken copy", { retention: cache(10_000) }));
      yield* mirror.put(observation("l1", "deltatoken entry"));
      return;
    }
    if (step === "kill-inside") {
      yield* open({ path: file, key: keyOf(5), identity: "account", generation: "retained", migrations: { ...before, "0003_entity_expiry": Effect.andThen(expiry, kill("inside")) } });
      return;
    }
    yield* open({ path: file, key: keyOf(5), identity: "account", generation: "retained", migrations: mirrorMigrations });
    yield* kill("after");
  }),
);
