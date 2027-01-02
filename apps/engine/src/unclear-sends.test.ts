import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { journalMigrations } from "@ownmcp.dev/core/journal";
import { Carrier } from "@ownmcp.dev/mirror/carrier";
import { open } from "@ownmcp.dev/mirror/store";
import { type Clock, Effect } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { fixedPorts } from "../../../fixtures/site/site.ts";
import { type ConnectEngine, connectedAs, connectEngineAt, heldClock, type ScriptedBrowser, scriptedBrowser } from "../test/connect-engine.ts";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { scratch } from "../test/harness.ts";
import { keyFile, nativeCarrier } from "../test/mirror-start.ts";
import { actionOver, callAction, integration, json } from "../test/platform-engine.ts";
import { answerOf } from "../test/registered-accounts.ts";
import { journalFile } from "./platform.ts";

const origin = `http://127.0.0.1:${fixedPorts.origin}`;
const text = { type: "string" };
const input = (...names: ReadonlyArray<string>) => ({ type: "object", properties: Object.fromEntries(names.map((name) => [name, text])), required: names });
const person = { from: "input", field: "person" };

const recipe = siteRecipeWith({
  "operations.personNow": {
    origin, method: "GET", path: "/changing/people/{person}", input: input("person"), request: { slots: { person } },
    projection: { id: "#/id", name: "#/name" }, output: { schema: input("id", "name") }, effect: "read", class: "read", weight: 1, route: "api",
  },
  "operations.sendNow": {
    origin, method: "POST", path: "/changing/messages", input: input("person", "name", "text"),
    request: { body: { kind: "json", value: { to: "{to}", text: "{text}", token: "{token}" } }, slots: { to: { from: "role", role: "live", field: "id" }, text: { from: "input", field: "text" }, token: { from: "unique", as: "uuid" } } },
    projection: { id: "#/id" }, output: { schema: input("id") }, effect: "write", class: "changes", weight: 1, route: "send", condition: "exclusive_session",
    outcomes: [{ status: 201, equal: { "#/to": { from: "role", role: "live", field: "id" } }, outcome: "committed" }],
  },
  "tools.send_now": { description: "Sends a message to a person.", task: { kind: "write", live: { operation: "personNow", targets: [{ compare: [{ field: "id", input: "person" }, { field: "name", input: "name" }], to: "id" }] }, write: "sendNow", message: { text: "text", read: "list_messages" } } },
  "limits.classes.changes": { window: "utcDay", recommended: 100, maximum: 200 },
});

const hello = { person: "pat", name: "Pat Ray", text: "Lunch-at-noon" };
const stopping: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stopping.splice(0).reverse()) await stop();
});

const inJournal = <A, E>(root: string, use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) => {
  const key = new Uint8Array(fs.readFileSync(keyFile(root, { purpose: "journal", account: "dispatch", generation: "0" })));
  const opened = Effect.flatMap(open({ path: journalFile(root), key, identity: "dispatch", generation: "retained", migrations: journalMigrations }), use);
  return Effect.runPromise(Effect.scoped(opened).pipe(Effect.provideService(Carrier, nativeCarrier), Effect.provide(Reactivity.layer)));
};

const marksIn = (root: string) => inJournal(root, (sql) => Effect.map(sql<{ readonly content: string }>`SELECT content FROM claim WHERE content IS NOT NULL`, (rows) => rows.map(({ content }) => content)));

const started = async (root: string, browser: ScriptedBrowser, clock?: Clock.Clock) => {
  const engine = await connectEngineAt(root, browser, { recipes: new Map([[integration, recipe]]), ...(clock === undefined ? {} : { clock }) });
  stopping.push(engine.stop);
  return engine;
};

const sends = async (engine: ConnectEngine, account: string) => {
  const reply = await answerOf(actionOver(engine.target, "tool call", { tool: "send_now", account, input: hello, intentId: crypto.randomUUID() }));
  return typeof reply === "string" || Array.isArray(reply) ? reply : "sent";
};

const day = 86_400_000;

const siteOf = (root: string, ...statuses: Array<number>) =>
  scriptedBrowser(root, (request) => {
    if (request.operation === "personNow") return json(200, { account: request.account, id: "pat", name: "Pat Ray" });
    return request.operation === "sendNow" ? json(statuses.shift() ?? 201, { account: request.account, id: "x-1", to: "pat" }) : undefined;
  });

const deletedAfterSending = async (engine: ConnectEngine, browser: ScriptedBrowser) => {
  const account = await connectedAs(engine, browser, "ann");
  const sent = await sends(engine, account);
  await callAction(engine.target, "account disconnect", { account });
  await callAction(engine.target, "account delete-data", { account, classes: ["mirror", "browser"] });
  return sent;
};

const sentAgain = async (label: string, firstStatus: number, later?: number) => {
  const root = scratch(`unclear-sends-${label}`);
  const browser = siteOf(root, firstStatus);
  const first = await started(root, browser);
  const before = await deletedAfterSending(first, browser);
  await first.stop();
  const kept = await marksIn(root);
  if (later !== undefined) await inJournal(root, (sql) => sql`UPDATE deleted_account SET at = at - ${later}`);
  const second = await started(root, browser);
  const after = await sends(second, await connectedAs(second, browser, "ann"));
  return { before, after, kept: kept.length, marks: kept };
};

test.each([
  ["asks the person if nobody knows whether it arrived", 500, undefined, "OutcomeUnknown", "AttemptOpen", 1],
  ["still asks 29 days after the deletion", 500, 29 * day, "OutcomeUnknown", "AttemptOpen", 1],
  ["goes out 30 days after the deletion", 500, 30 * day, "OutcomeUnknown", "sent", 1],
  ["goes out if the first one arrived", 201, undefined, "sent", "sent", 0],
] as const)("the same message from an account that was deleted and connected again %s", async (label, status, later, before, after, kept) => {
  expect(await sentAgain(label.replaceAll(/\W/gu, "-"), status, later)).toMatchObject({ before, after, kept });
});

test("what stays of an unclear message needs the key of the record to compare it", async () => {
  const { marks } = await sentAgain("keyed", 500);
  const plain = createHash("sha256").update(JSON.stringify({ content: { text: hello.text, to: hello.person } })).digest("hex");
  expect(marks).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/u)]);
  expect(marks).not.toContain(plain);
});

test("nothing stays of an unclear message 30 days after the deletion while OwnMCP keeps running", async () => {
  const root = scratch("unclear-sends-running");
  const browser = siteOf(root, 500);
  const { clock, pass } = heldClock();
  const engine = await started(root, browser, clock);
  expect(await deletedAfterSending(engine, browser)).toBe("OutcomeUnknown");
  await pass((30 * day) / 1_000);
  await engine.stop();
  expect(await marksIn(root)).toEqual([]);
});
