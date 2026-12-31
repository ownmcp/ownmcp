import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020";
import { casesSchemaFile, recipeSchemaFile, renderCasesSchema, renderRecipeSchema } from "./schema.ts";

const read = (url: URL) => readFileSync(url, "utf8").replaceAll("\r\n", "\n");
const recipe = JSON.parse(read(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url)));
const open = JSON.parse(read(new URL("../../fixtures/site/open/recipe.json", import.meta.url)));
const cases = JSON.parse(read(new URL("../../fixtures/site/recipe/cases.json", import.meta.url)));
const ajv = new Ajv2020({ strict: false, allowUnionTypes: true });
const validateRecipe = ajv.compile(JSON.parse(read(recipeSchemaFile)));
const validateCases = ajv.compile(JSON.parse(read(casesSchemaFile)));

describe("the emitted JSON Schema documents", () => {
  test("recipe.schema.json and cases.schema.json equal the output of bun run generate:recipe-schemas", () => {
    expect({ recipe: read(recipeSchemaFile), cases: read(casesSchemaFile) }).toEqual({ recipe: renderRecipeSchema(), cases: renderCasesSchema() });
  });

  test("let an independent reader accept the fixture recipe and its replay cases", () => {
    expect({ recipe: validateRecipe(recipe), cases: validateCases(cases) }).toEqual({ recipe: true, cases: true });
  });

  test("let an independent reader accept the anonymous open recipe and refuse SignedOut among its auth errors", () => {
    expect([validateRecipe(open), validateRecipe({ ...open, auth: { ...open.auth, errors: [{ status: 401, error: "SignedOut" }] } }), validateRecipe({ ...open, auth: { ...open.auth, kind: "guest" } })]).toEqual([true, false, false]);
  });

  test("let an independent reader refuse another version, an undeclared member and a malformed brand colour", () => {
    expect([validateRecipe({ ...recipe, version: 2 }), validateRecipe({ ...recipe, extra: true }), validateRecipe({ ...recipe, brandColor: "#abc" })]).toEqual([false, false, false]);
    expect([validateCases({ ...cases, version: 2 }), validateCases({ ...cases, cases: [{ ...cases.cases[0], expect: { result: 1, error: "SignedOut" } }] })]).toEqual([false, false]);
  });

  test("let an independent reader refuse a reply with both json and text, and accept one with either or neither", () => {
    const withReply = (reply: object) => ({ ...cases, cases: [{ ...cases.cases[0], exchanges: [{ ...cases.cases[0].exchanges[0], reply }] }] });
    expect([{ status: 200, json: {}, text: "{}" }, { status: 204 }, { status: 200, json: null }, { status: 200, text: "{}" }].map((reply) => validateCases(withReply(reply)))).toEqual([false, true, true, true]);
  });

  test("let an independent reader accept each format mechanism and refuse an undeclared write outcome", () => {
    const extended = structuredClone(recipe);
    extended.auth.origins = { "http://127.0.0.1:8788": { probe: "session", derived: { csrf: { cookie: "csrf", transform: "raw" } } } };
    extended.operations.readConversation.subject = "#/account";
    extended.operations.readConversation.rows = [{ pointer: "#/messages", entity: "message" }];
    extended.operations.sendMessage.request.slots.subject = { from: "binding", value: "subject" };
    extended.operations.sendMessage.outcomes = [{ status: [409, 429], equal: { "#/applied": { from: "const", value: false }, "#/token": { from: "role", role: "token", field: "token" } }, outcome: "zeroEffect" }];
    extended.operations.listConversations.evidence = { scope: "account", filter: [], order: "newestFirst", identity: "id", covered: ["id"], end: "#/end" };
    extended.operations.listConversations.paging = { kind: "nextLink", next: "#/next", values: ["after"] };
    extended.tools.list_conversations.aliases = { size: "limit" };
    extended.tools.send_message.group = "Messages";
    extended.entities.conversation.label = "Conversation";
    Object.assign(extended.entities.message, { legacy: "sentAt", direction: { at: "#/direction", outgoing: "out", incoming: "in" }, author: "#/author/id" });
    const unknown = structuredClone(extended);
    unknown.operations.sendMessage.outcomes[0].outcome = "applied";
    const linkless = structuredClone(extended);
    delete linkless.operations.listConversations.paging.values;
    const ungrouped = structuredClone(extended);
    ungrouped.tools.send_message.group = "";
    expect([validateRecipe(extended), validateRecipe(unknown), validateRecipe(linkless), validateRecipe(ungrouped)]).toEqual([true, false, false, false]);
    const [first] = cases.cases;
    const continued = { ...first, binding: { account: "a", device: "d", generation: 1, subject: "me" }, expect: { result: { id: "me" }, write: "committed" }, then: [{ follow: true, expect: { error: "InputInvalid" } }], coverage: [], exchanges: [{ request: first.exchanges[0].request }] };
    expect([validateCases({ ...cases, cases: [continued] }), validateCases({ ...cases, cases: [{ ...continued, expect: { result: 1, write: "sent" } }] })]).toEqual([true, false]);
  });
});
