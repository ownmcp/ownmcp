import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { forgetSettings } from "./forgotten-settings.ts";
import { makeScheduleStore } from "./schedule-store.ts";
import { runAt } from "./test/journal-store.ts";
import { limitsOf, settingsMigrations, withSettings } from "./test/limit-store.ts";
import { owner, ruleOf, shape } from "./test/schedule-store.ts";

const rowsIn = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`;
    const rows = yield* Effect.forEach(tables, ({ name }) => Effect.map(sql.unsafe<object>(`SELECT * FROM "${name}"`), (found) => found.map((row) => `${name} ${JSON.stringify(row)}`)));
    return rows.flat();
  });

const settled = (sql: SqlClient.SqlClient, account: string) =>
  Effect.gen(function* () {
    const limits = limitsOf(sql);
    const target = { account, key: "class", name: "message" } as const;
    yield* limits.set({ ...target, limit: 10, expectedRevision: (yield* limits.show(target)).revision }, owner);
    const schedule = makeScheduleStore(sql, shape, { pairLimit: 32 });
    yield* schedule.replace({ account, on: true, closedDates: [], rules: [{ rule: ruleOf() }], expectedRevision: (yield* schedule.show(account)).revision }, owner);
    const [first] = (yield* schedule.show(account)).rules;
    if (first !== undefined) yield* schedule.setRule({ account, ruleId: first.id, rule: ruleOf({ end: "17:00" }), expectedRevision: first.revision }, owner);
  });

test("a deleted account leaves no row of its own times, its own limits and their history, and another account keeps every row", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-forgotten-settings-"));
  try {
    const seen = await runAt(
      withSettings(path.join(directory, "settings.sqlite"), settingsMigrations, "fresh", (sql) =>
        Effect.gen(function* () {
          for (const account of ["account-a", "account-b"]) yield* settled(sql, account);
          const before = yield* rowsIn(sql);
          yield* forgetSettings(sql, ["account-a"]);
          const after = yield* rowsIn(sql);
          const gone = before.filter((row) => row.includes("account-a"));
          return { tables: new Set(gone.map((row) => row.split(" ")[0])).size, same: Bun.deepEquals(after, before.filter((row) => !gone.includes(row))) };
        }),
      ),
    );
    expect(seen).toEqual({ tables: 7, same: true });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
