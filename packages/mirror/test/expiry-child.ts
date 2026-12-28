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

const { "0003_entity_expiry": expiry, "0004_fence_epoch": epoch, "0005_coverage_entity": entity, "0006_coverage_kind": kind, "0007_answer_digest": digest, ...before } = mirrorMigrations;

const kill = (label: string) =>
  Effect.sync(() => {
    process.stdout.write(`killed-${label}\n`);
    process.kill(process.pid, "SIGKILL");
  });

await runMirror(
  Effect.gen(function* () {
    if (step === "seed") {
      const { mirror, sql } = yield* mirrorAt(file, "fresh", { ...before, "0004_fence_epoch": epoch, "0007_answer_digest": digest });
      yield* mirror.put(observation("c1", "alphatoken copy", { retention: cache(1_000) }));
      yield* mirror.put(observation("c2", "bravotoken copy", { retention: cache(3_000) }));
      yield* mirror.put(observation("c3", "charlietoken copy", { retention: cache(10_000) }));
      yield* mirror.put(observation("l1", "deltatoken entry"));
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id IN (4, 7)`;
      return;
    }
    if (step === "kill-inside") {
      yield* open({ path: file, key: keyOf(5), identity: "account", generation: "retained", migrations: { ...before, "0003_entity_expiry": Effect.andThen(expiry, kill("inside")) } });
      return;
    }
    yield* open({ path: file, key: keyOf(5), identity: "account", generation: "retained", migrations: { ...before, "0003_entity_expiry": expiry, "0004_fence_epoch": Effect.void, "0005_coverage_entity": entity, "0006_coverage_kind": kind, "0007_answer_digest": Effect.void } });
    yield* kill("after");
  }),
);
