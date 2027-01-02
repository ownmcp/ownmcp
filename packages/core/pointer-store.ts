import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

export const pointerMigrations = {
  "4_pointer": Effect.flatMap(SqlClient.SqlClient, (sql) => Effect.asVoid(sql`CREATE TABLE pointer (id INTEGER PRIMARY KEY CHECK (id = 1), used TEXT NOT NULL)`)),
};

const remembered = 1_000;

const Used = Schema.fromJsonString(Schema.Struct({ collection: Schema.String, used: Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))) }));

const usedOf = Schema.decodeUnknownOption(Used);

type Chosen = { readonly movement?: number };

export const withUsed = <A extends Chosen>(sql: SqlClient.SqlClient, collection: string, choose: (used: readonly number[]) => A) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* sql<{ readonly used: unknown }>`SELECT used FROM pointer WHERE id = 1`;
      const used = Option.match(usedOf(row?.used), { onNone: (): readonly number[] => [], onSome: (held) => (held.collection === collection ? held.used : []) });
      const chosen = choose(used);
      if (chosen.movement === undefined) return chosen;
      const next = JSON.stringify({ collection, used: [...used.filter((movement) => movement !== chosen.movement), chosen.movement].slice(-remembered) });
      yield* sql`INSERT INTO pointer (id, used) VALUES (1, ${next}) ON CONFLICT (id) DO UPDATE SET used = excluded.used`;
      return chosen;
    }),
  );
