import { Effect } from "effect";
import type { SqlClient } from "effect/sql";

const tables = ["limit_pair", "limit_change", "limit_setting", "schedule_pair", "schedule_change", "schedule_rule", "schedule"];

export const forgetSettings = (sql: SqlClient.SqlClient, accounts: ReadonlyArray<string>) =>
  accounts.length === 0
    ? Effect.void
    : sql.withTransaction(Effect.forEach(tables, (table) => sql`DELETE FROM ${sql.literal(table)} WHERE account IN (SELECT value FROM json_each(${JSON.stringify(accounts)}))`, { discard: true }));
