import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { journalMigrations } from "@ownmcp.dev/core/journal";
import { Carrier } from "@ownmcp.dev/mirror/carrier";
import { migrationsTable, open } from "@ownmcp.dev/mirror/store";
import { Effect, Result } from "effect";
import { Reactivity } from "effect/reactivity";
import type { SqlClient } from "effect/sql";
import { connectedAs, connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { keyFile, nativeCarrier } from "../test/mirror-start.ts";
import { actionOver } from "../test/platform-engine.ts";
import { journalFile } from "./platform.ts";

const stopping: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stopping.splice(0).reverse()) await stop();
});

const beforeTheIndexes = (root: string) => {
  const file = journalFile(root);
  const older = `${file}.older`;
  const key = new Uint8Array(fs.readFileSync(keyFile(root, { purpose: "journal", account: "dispatch", generation: "0" })));
  const all = Object.entries(journalMigrations);
  const before = Object.fromEntries(all.slice(0, all.findIndex(([name]) => name === "10_open_calls")));
  const tablesOf = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name <> ${migrationsTable}`, (tables) => tables.map(({ name }) => name));
  const copied = Effect.gen(function* () {
    const newest = yield* open({ path: file, key, identity: "dispatch", generation: "retained", migrations: journalMigrations });
    const old = yield* open({ path: older, key, identity: "dispatch", generation: "fresh", migrations: before });
    const kept = yield* tablesOf(newest);
    for (const table of (yield* tablesOf(old)).filter((name) => kept.includes(name))) {
      const columns = (yield* old<{ readonly name: string }>`SELECT name FROM pragma_table_info(${table})`).map(({ name }) => name);
      for (const row of yield* newest<Record<string, unknown>>`SELECT * FROM ${newest(table)}`)
        yield* old`INSERT OR REPLACE INTO ${old(table)} ${old.insert(Object.fromEntries(Object.entries(row).filter(([column]) => columns.includes(column))))}`;
    }
    yield* old`VACUUM`;
  });
  const replaced = Effect.andThen(Effect.scoped(copied), Effect.sync(() => fs.renameSync(older, file)));
  return Effect.runPromise(replaced.pipe(Effect.provideService(Carrier, nativeCarrier), Effect.provide(Reactivity.layer)));
};

test("a disk that gets full while the journal gets its indexes answers StorageFull, sends nothing, and the same message goes out once there is space, in the same run", async () => {
  const root = scratch("journal-indexes");
  const browser = scriptedBrowser(root);
  const engineOn = async (carrier: Carrier["Service"]) => {
    const engine = await connectEngineAt(root, browser, { fixture: { carrier } });
    stopping.push(engine.stop);
    return engine;
  };
  const first = await engineOn(nativeCarrier);
  const account = await connectedAs(first, browser, "ann");
  const asked = (target: typeof first.target) => async (intentId: string) => {
    const answer = await actionOver(target, "tool call", { tool: "send_message", account, input: { conversation: "c-1", text: intentId }, intentId });
    return Result.isSuccess(answer) ? answer.success : answer.failure;
  };
  await asked(first.target)("i-1");
  await first.stop();
  await beforeTheIndexes(root);
  let full = true;
  const next = await engineOn({
    ...nativeCarrier,
    openExisting: (file, key) => {
      const connection = nativeCarrier.openExisting(file, key);
      if (!full || file !== journalFile(root)) return connection;
      const value = (query: string) => {
        const statement = nativeCarrier.prepare(connection, query);
        try {
          return Number(nativeCarrier.values(statement)[0]?.[0]);
        } finally {
          nativeCarrier.finalize(statement);
        }
      };
      value(`PRAGMA max_page_count = ${value("PRAGMA page_count") + 1}`);
      return connection;
    },
  });
  const send = asked(next.target);
  const refused = { answer: await send("i-2"), messages: browser.site.mutations() };
  full = false;
  const receipt = { result: { duplicateOf: expect.any(String), outcome: "committed" } };
  const answers = [await send("i-1"), await send("i-2"), await send("i-2")];
  expect({ refused, answers, messages: browser.site.mutations() }).toEqual({ refused: { answer: expect.objectContaining({ _tag: "StorageFull" }), messages: 1 }, answers: [receipt, expect.objectContaining({ result: expect.anything() }), receipt], messages: 2 });
});
