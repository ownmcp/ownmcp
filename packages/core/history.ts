import { Effect } from "effect";
import type { SqlClient } from "effect/sql";

export interface InstallationHistory {
  readonly pairs: number;
  readonly bytes: number;
}

export const installationHistory: InstallationHistory = { pairs: 512, bytes: 1_048_576 };

const utf8 = new TextEncoder();

const bytesOf = (text: string) => utf8.encode(text).length;

export const historyFor = (sql: SqlClient.SqlClient, installation: InstallationHistory, prior: string, next: string) =>
  Effect.map(
    sql<{ readonly pairs: number; readonly bytes: number }>`SELECT COUNT(*) AS pairs, COALESCE(SUM(bytes), 0) AS bytes FROM (
      SELECT octet_length(prior) + octet_length(next) AS bytes FROM limit_pair
      UNION ALL SELECT octet_length(prior) + octet_length(next) FROM schedule_pair)`,
    ([used]): "retained" | "capacity" =>
      used !== undefined && used.pairs < installation.pairs && used.bytes + bytesOf(prior) + bytesOf(next) <= installation.bytes ? "retained" : "capacity",
  );
