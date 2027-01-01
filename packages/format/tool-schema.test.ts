import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result } from "effect";
import { type CompiledRecipe, rolesOf, validateRecipe } from "./document.ts";
import { importAuthorSchema } from "./profile.ts";
import { toolSchemasOf } from "./tool-schema.ts";

type Node = { [name: string]: unknown };

const recipeSource = readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url));
const recipe = Result.getOrThrow(validateRecipe(recipeSource));
const at = (node: Node, ...path: ReadonlyArray<string>) => path.reduce<Node>((current, key) => current[key] as Node, node);
const validated = (edit: (document: Node) => void) => {
  const document = JSON.parse(recipeSource.toString()) as Node;
  edit(document);
  return validateRecipe(new TextEncoder().encode(JSON.stringify(document)));
};
const compiled = (edit: (document: Node) => void) => Result.getOrThrow(validated(edit));
const refusedWith = (edit: (document: Node) => void) => Result.match(validated(edit), { onFailure: (refusals) => refusals, onSuccess: () => [] });
const refusalsOf = (compiledRecipe: CompiledRecipe, name: string) => {
  const tool = compiledRecipe.document.tools[name];
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Result.match(toolSchemasOf(compiledRecipe, name, tool), { onFailure: (refusals) => refusals, onSuccess: () => [] });
};

describe("toolSchemasOf", () => {
  test("refuses two roles of one task that declare one input field with different schemas, at the field of the later role", () => {
    const token = recipe.operations.get("composeToken");
    if (token === undefined) throw new Error("no operation composeToken");
    const narrowed = { type: "object", properties: { conversation: { type: "string", minLength: 2 } }, required: ["conversation"] };
    const input = Result.getOrThrow(importAuthorSchema("operations.composeToken.input", "call", narrowed));
    const changed: CompiledRecipe = { ...recipe, operations: new Map([...recipe.operations, ["composeToken", { ...token, input }]]) };
    const refusal = {
      declaration: "operations.composeToken.input",
      field: "conversation",
      pointer: "/operations/composeToken/input/properties/conversation",
      reason: "the input field conversation differs from the field of an earlier role",
    };
    expect({ send: refusalsOf(recipe, "send_message"), changed: refusalsOf(changed, "send_message"), alias: refusalsOf(changed, "post_message") }).toEqual({
      send: [],
      changed: [refusal],
      alias: [refusal],
    });
  });

  test("takes one input field with the same contract in two roles, also with a description in one role or a reference in the other", () => {
    const conversation = (document: Node) => at(document, "operations", "composeToken", "input");
    const described = compiled((document) => {
      at(conversation(document), "properties", "conversation").description = "The conversation to write to.";
    });
    const referenced = compiled((document) => {
      conversation(document).$defs = { Conversation: { type: "string" } };
      at(conversation(document), "properties").conversation = { $ref: "#/$defs/Conversation" };
    });
    expect({ described: refusalsOf(described, "send_message"), referenced: refusalsOf(referenced, "send_message") }).toEqual({ described: [], referenced: [] });
  });

  test("publishes the declaration of the first role that declares an input field", () => {
    const tool = recipe.document.tools["send_message"];
    if (tool === undefined) throw new Error("no tool send_message");
    const [first, ...later] = rolesOf(tool.task).map(([, id]) => id).filter((id) => {
        const properties = recipe.operations.get(id)?.input.document["properties"];
        return typeof properties === "object" && properties !== null && "conversation" in properties;
      });
    if (first === undefined || later.length === 0) throw new Error("send_message declares conversation in one role");
    const described = compiled((document) => {
      at(document, "operations", first, "input", "properties", "conversation").description = "The first role's conversation.";
      for (const id of later) at(document, "operations", id, "input", "properties", "conversation").description = "A later role's conversation.";
    });
    const published = Result.getOrThrow(toolSchemasOf(described, "send_message", tool)).input.document;
    expect(published["properties"]).toMatchObject({ conversation: { description: "The first role's conversation." } });
  });

  test("C14: refuses a published input field account, at the operation field or at the alias that declares it", () => {
    const field = refusedWith((document) => {
      const operation = at(document, "operations", "getConversation");
      at(operation, "input").properties = { id: { type: "string" }, account: { type: "string" } };
      at(operation, "input").required = ["id", "account"];
    });
    const alias = refusedWith((document) => {
      at(document, "tools", "post_message").aliases = { account: "conversation", body: "text" };
    });
    expect({ field, alias }).toEqual({
      field: [{ declaration: "operations.getConversation.input", field: "account", pointer: "/operations/getConversation/input/properties/account", reason: "the input field account names the account of a call" }],
      alias: [{ declaration: "tools.post_message.aliases", field: "account", pointer: "/tools/post_message/aliases/account", reason: "the input field account names the account of a call" }],
    });
  });

  test("refuses a single tool whose operation returns an array, at the tool's task", () => {
    const after = refusedWith((document) => {
      at(document, "tools", "whoami", "task").operation = "listConversations";
      delete at(document, "operations", "listConversations", "output").entity;
      delete at(document, "operations", "listConversations").evidence;
    });
    expect({ before: refusalsOf(recipe, "whoami"), after }).toEqual({
      before: [],
      after: [{ declaration: "tools.whoami", field: "task", pointer: "/tools/whoami/task", reason: "the result of a tool is an object" }],
    });
  });
});
