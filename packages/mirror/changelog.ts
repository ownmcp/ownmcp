import { Effect } from "effect";
import type { SqlClient } from "effect/sql";

export const makeNumbers = (sql: SqlClient.SqlClient) => {
  const next = Effect.flatMap(sql<{ readonly sequence: number }>`UPDATE change_log SET sequence = sequence + 1 RETURNING sequence`, ([row]) =>
    row === undefined ? Effect.die(new Error("the store holds no change log")) : Effect.succeed(row.sequence),
  );

  const started = (generation: number) => Effect.asVoid(sql`UPDATE change_log SET generation = ${generation} WHERE generation IS NULL`);

  return { next, started };
};
