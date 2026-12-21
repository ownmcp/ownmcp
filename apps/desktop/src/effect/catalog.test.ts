import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { type CatalogTool, fits, inputFor, listedIn } from "./catalog.ts";

const listConversations: CatalogTool = {
  name: "list_conversations",
  integration: "site",
  description: "Lists conversations.",
  effect: "read",
  input: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50 }, continuation: { type: "string" } }, additionalProperties: false },
};

const sendMessage: CatalogTool = {
  name: "send_message",
  integration: "site",
  description: "Sends a message to a conversation.",
  effect: "write",
  input: { type: "object", properties: { conversation: { type: "string" }, text: { type: "string", minLength: 1 } }, required: ["conversation", "text"], additionalProperties: false },
};

const { schema: tagged } = Schema.toJsonSchemaDocument(Schema.Struct({ tag: Schema.Array(Schema.String) }), { onExcessProperty: "error" });

const tagMessages: CatalogTool = { name: "tag_messages", integration: "site", description: "Tags messages.", effect: "write", input: Schema.decodeUnknownSync(Schema.JsonObject)(tagged) };

describe("a tool link's fields", () => {
  test("fit a listed tool when each field decodes against its input, required fields aside", () => {
    expect(fits(sendMessage, [["text", "hi"]])).toBe(true);
    expect(fits(listConversations, [["limit", "5"]])).toBe(true);
    expect(fits(listConversations, [])).toBe(true);
  });

  test("fit no tool when a field is excess, out of range, mistyped or repeated for one value", () => {
    expect(fits(sendMessage, [["extra", "1"]])).toBe(false);
    expect(fits(sendMessage, [["text", "hi"], ["extra", ""]])).toBe(false);
    expect(fits(listConversations, [["limit", "51"]])).toBe(false);
    expect(fits(listConversations, [["limit", "five"]])).toBe(false);
    expect(fits(sendMessage, [["text", "a"], ["text", "b"]])).toBe(false);
  });

  test("keep repeated fields of a list in their order, and one value as a list of one", () => {
    expect(fits(tagMessages, [["tag", "a"]])).toBe(true);
    expect(inputFor(tagMessages, [["tag", "b"], ["tag", "a"]])).toEqual(Result.succeed({ tag: ["b", "a"] }));
  });

  test("list a link only for the integration and tool that catalog list names", () => {
    const listed = listedIn([sendMessage]);
    expect(listed({ integration: "site", name: "send_message", inputs: [["conversation", "c-1"]] })).toBe(true);
    expect(listed({ integration: "other", name: "send_message", inputs: [] })).toBe(false);
    expect(listed({ integration: "site", name: "list_conversations", inputs: [] })).toBe(false);
  });
});

describe("the input of a press", () => {
  test("takes the typed value of each field and leaves out an empty field", () => {
    expect(inputFor(listConversations, [["limit", "5"], ["continuation", ""]])).toEqual(Result.succeed({ limit: 5 }));
    expect(inputFor(listConversations, [["limit", ""]])).toEqual(Result.succeed({}));
  });

  test("refuses a press without a required field and names its path", () => {
    const refused = inputFor(sendMessage, [["conversation", "c-1"]]);
    expect(Result.isFailure(refused) && refused.failure._tag === "InputInvalid" ? refused.failure.paths : undefined).toEqual(["/text"]);
  });
});
