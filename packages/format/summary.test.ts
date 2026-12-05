import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result } from "effect";
import { validateRecipe } from "./document.ts";
import { summarizeTool, type Policy } from "./summary.ts";

const source = readFileSync(new URL("./fixture-recipe.json", import.meta.url));
const recipe = Result.getOrThrow(validateRecipe(source));
const withCap = (cap: number) => {
  const document = JSON.parse(source.toString());
  document.tools.list_conversation_details.task.cap = cap;
  return Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
};
const summaryOf = (tool: string, policy?: Policy) => {
  const summary = summarizeTool(recipe, tool, policy);
  if (summary === undefined) throw new Error(`no tool ${tool}`);
  return summary;
};

describe("summarizeTool", () => {
  test("bounds a single read and one requested page at one send", () => {
    for (const tool of ["whoami", "list_conversations"]) expect({ tool, sends: summaryOf(tool).maxOriginRequests, handoffs: summaryOf(tool).maxHandoffs }).toEqual({ tool, sends: 1, handoffs: 1 });
  });

  test("bounds listThenDetail with the detail cap D at 1 + D", () => {
    const summary = summaryOf("list_conversation_details");
    expect(summary.roles.map(({ role, multiplicity, maxOriginRequests }) => ({ role, multiplicity, maxOriginRequests }))).toEqual([
      { role: "list", multiplicity: 1, maxOriginRequests: 1 },
      { role: "detail", multiplicity: 2, maxOriginRequests: 2 },
    ]);
    expect(summary.maxOriginRequests).toBe(3);
    expect(summarizeTool(withCap(5), "list_conversation_details")?.maxOriginRequests).toBe(6);
  });

  test("bounds lookupThenRead at two sends, and at four with two retries of the read", () => {
    expect(summaryOf("read_conversation").maxOriginRequests).toBe(2);
    expect(summaryOf("read_conversation", { retries: { read: 2 } }).maxOriginRequests).toBe(4);
    expect(summaryOf("read_conversation", { retries: { read: 2 } }).maxHandoffs).toBe(4);
  });

  test("counts transport retries on the route in the origin bound and not in the handoffs", () => {
    const summary = summaryOf("read_conversation", { transportRetries: { api: 1 } });
    expect({ handoffs: summary.maxHandoffs, sends: summary.maxOriginRequests }).toEqual({ handoffs: 2, sends: 4 });
  });

  test("bounds the write at two prerequisite reads and one mutation, with its weighted cost", () => {
    const summary = summaryOf("send_message");
    expect(summary.roles.map(({ role, operation, effect }) => ({ role, operation, effect }))).toEqual([
      { role: "probe", operation: "session", effect: "read" },
      { role: "token", operation: "composeToken", effect: "read" },
      { role: "write", operation: "sendMessage", effect: "write" },
    ]);
    expect({ effect: summary.effect, sends: summary.maxOriginRequests, mutations: summary.maxMutationHandoffs, cost: summary.cost }).toEqual({
      effect: "write",
      sends: 3,
      mutations: 1,
      cost: { classes: { read: 1, message: 2 }, routes: { api: 3 }, day: 3 },
    });
  });

  test("names the reachable operations, normalized origins, methods and route templates", () => {
    const summary = summaryOf("read_conversation");
    expect({ operations: summary.operations, origins: summary.origins, methods: summary.methods, routeTemplates: summary.routeTemplates, effect: summary.effect }).toEqual({
      operations: ["findConversation", "readConversation"],
      origins: ["http://127.0.0.1:8787"],
      methods: ["POST", "GET"],
      routeTemplates: ["/api/conversations/search", "/api/conversations/{id}"],
      effect: "read",
    });
  });
});
