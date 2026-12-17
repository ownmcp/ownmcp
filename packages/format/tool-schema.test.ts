import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result } from "effect";
import { type CompiledRecipe, validateRecipe } from "./document.ts";
import { importAuthorSchema } from "./profile.ts";
import { toolSchemasOf } from "./tool-schema.ts";

type Node = { [name: string]: unknown };

const recipeSource = readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url));
const recipe = Result.getOrThrow(validateRecipe(recipeSource));
const at = (node: Node, ...path: ReadonlyArray<string>) => path.reduce<Node>((current, key) => current[key] as Node, node);
const compiled = (edit: (document: Node) => void) => {
  const document = JSON.parse(recipeSource.toString()) as Node;
  edit(document);
  return Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
};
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

  test("refuses a single tool whose operation returns an array, at the tool's task", () => {
    const listing = compiled((document) => {
      at(document, "tools", "whoami", "task").operation = "listConversations";
    });
    expect({ before: refusalsOf(recipe, "whoami"), after: refusalsOf(listing, "whoami") }).toEqual({
      before: [],
      after: [{ declaration: "tools.whoami", field: "task", pointer: "/tools/whoami/task", reason: "the result of a tool is an object" }],
    });
  });
});
