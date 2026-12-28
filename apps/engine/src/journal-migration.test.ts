import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { journalMigrations } from "@ownmcp/core/journal";
import { Carrier } from "@ownmcp/mirror/carrier";
import { open } from "@ownmcp/mirror/store";
import { Effect, Result } from "effect";
import { Reactivity } from "effect/reactivity";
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
  const key = new Uint8Array(fs.readFileSync(keyFile(root, { purpose: "journal", account: "dispatch", generation: "0" })));
  const older = Effect.flatMap(open({ path: journalFile(root), key, identity: "dispatch", generation: "retained", migrations: journalMigrations }), (sql) =>
    Effect.forEach(["DROP INDEX claim_running", "DROP INDEX claim_waiting", "DROP TABLE author_action", "DROP TABLE author_session", "DELETE FROM effect_sql_migrations WHERE migration_id >= 10", "VACUUM"], (statement) => sql.unsafe(statement), { discard: true }),
  );
  return Effect.runPromise(older.pipe(Effect.scoped, Effect.provideService(Carrier, nativeCarrier), Effect.provide(Reactivity.layer)));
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
