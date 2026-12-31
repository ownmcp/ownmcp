import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { optionsOf, tempStore, withStore, write } from "./support.ts";

const [file, journal, phase] = Bun.argv.slice(2);
if (file === undefined || (journal !== "wal" && journal !== "delete") || (phase !== "commit" && phase !== "partial")) {
  process.stderr.write("usage: bun writer.ts <file> <wal|delete> <commit|partial>\n");
  process.exit(2);
}

setInterval(() => undefined, 60_000);

const report = Effect.flatMap(tempStore, (value) => Effect.sync(() => process.stdout.write(`${JSON.stringify({ phase, tempStore: value })}\n`)));

const committed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(write("checkpointed marker"));
  yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
  yield* sql.withTransaction(write("walonly marker"));
  yield* report;
  return yield* Effect.never;
});

const partial = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA cache_size = 8`;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      for (let index = 0; index < 400; index++) yield* write(`partial ${index} ${"x".repeat(200)}`);
      yield* report;
      return yield* Effect.never;
    }),
  );
});

await withStore(optionsOf(file, { journal, generation: phase === "commit" ? "fresh" : "retained" }), phase === "commit" ? committed : partial);
