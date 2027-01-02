import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { journalMigrations } from "@ownmcp.dev/core/journal";
import { Carrier } from "@ownmcp.dev/mirror/carrier";
import { open } from "@ownmcp.dev/mirror/store";
import { Effect } from "effect";
import { Reactivity } from "effect/reactivity";
import { type ConnectEngine, connectedAs, connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { keyFile, nativeCarrier } from "../test/mirror-start.ts";
import { actionOver, callAction } from "../test/platform-engine.ts";
import { answerOf } from "../test/registered-accounts.ts";
import { journalFile } from "./platform.ts";

const stopping: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stopping.splice(0).reverse()) await stop();
});

const told = { text: "Lunch-at-noon", conversation: "c-lunch" };
const kept = { text: "Dinner-at-six", conversation: "c-dinner" };

const cellsWith = (root: string, { text, conversation }: typeof told) => {
  const key = new Uint8Array(fs.readFileSync(keyFile(root, { purpose: "journal", account: "dispatch", generation: "0" })));
  const read = Effect.gen(function* () {
    const sql = yield* open({ path: journalFile(root), key, identity: "dispatch", generation: "retained", migrations: journalMigrations });
    const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`;
    const cells = yield* Effect.forEach(tables, ({ name }) =>
      Effect.map(sql.unsafe<Readonly<Record<string, unknown>>>(`SELECT * FROM "${name}"`), (rows) => rows.flatMap((row) => Object.entries(row).flatMap(([column, value]) => ([text, conversation].some((word) => String(value).includes(word)) ? [`${name}.${column}`] : [])))),
    );
    return [...new Set(cells.flat())].toSorted();
  });
  return Effect.runPromise(Effect.scoped(read).pipe(Effect.provideService(Carrier, nativeCarrier), Effect.provide(Reactivity.layer)));
};

const unable: Carrier["Service"] = {
  ...nativeCarrier,
  prepare: (handle, statement) => {
    if (/^\s*UPDATE claim SET identity/u.test(statement)) throw new Error("the record cannot be emptied");
    return nativeCarrier.prepare(handle, statement);
  },
};

test.each([["at once", nativeCarrier, false], ["with the next start, when the engine could not do it at the deletion", unable, true]] as const)("the record of what was sent keeps neither text nor recipient of a deleted account, %s, and keeps those of a disconnected one", async (_, carrier, later) => {
  const root = scratch("journal-deletion");
  const browser = scriptedBrowser(root);
  const engine = await connectEngineAt(root, browser, { fixture: { carrier } });
  stopping.push(engine.stop);
  const sentAs = async (name: string, message: typeof told) => {
    const account = await connectedAs(engine, browser, name);
    await answerOf(actionOver(engine.target, "tool call", { tool: "send_message", account, input: message, intentId: `say-${message.conversation}` }));
    await callAction(engine.target, "account disconnect", { account });
    return account;
  };
  await sentAs("ben", kept);
  const account = await sentAs("ann", told);
  const before = await cellsWith(root, kept);
  await callAction(engine.target, "account delete-data", { account, classes: ["mirror", "browser"] });
  await engine.stop();
  const left = (await cellsWith(root, told)).length > 0;
  if (later) await (await connectEngineAt(root, browser)).stop();
  expect({ messages: browser.site.mutations(), left, told: await cellsWith(root, told), kept: await cellsWith(root, kept) }).toEqual({ messages: 2, left: later, told: [], kept: before });
  expect(before.length).toBeGreaterThan(0);
});
