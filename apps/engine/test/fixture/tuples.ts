import { describe, expect, test } from "bun:test";
import { composedBehindFront, field, recipeWithQuery } from "./harness.ts";

describe("query tuples of a signed-in account through its Chrome", () => {
  test("a query tuple of a read reaches the site with raw brackets, colons and commas around its escaped values", async () => {
    const recipe = recipeWithQuery("getConversation", [
      { name: "variables", tuple: { key: "urn:site:(a,{id})", count: "20" } },
      { name: "queryId", value: "conversation.1" },
    ]);
    const seen = await composedBehindFront({ recipe }, async ({ call }, front) => ({ title: field((await call("get_conversation", { id: "c-1" })).result, "title"), requests: front.requests() }));
    expect(seen).toEqual({ title: "Pat and Ada", requests: ["GET /api/conversations/c-1?variables=(key:urn%3Asite%3A%28a%2Cc-1%29,count:20)&queryId=conversation.1"] });
  }, 120_000);
});
