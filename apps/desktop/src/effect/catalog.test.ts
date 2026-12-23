import { describe, expect, test } from "bun:test";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { DateTime, Result, Schema } from "effect";
import { type CatalogTool, failureText, fits, inputFor, listedIn, places } from "./catalog.ts";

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
    expect(Result.isFailure(refused) && refused.failure._tag === "InputInvalid" ? refused.failure.paths : undefined).toEqual(["/input/text"]);
  });
});

describe("the text of an error", () => {
  const first = "Check there before selecting \"Run\" again, because a second run can send it twice.";

  test.each<CatalogError>([{ _tag: "OutcomeUnknown" }, { _tag: "UpstreamChanged" }, { _tag: "Redirected" }, { _tag: "ResultTooLarge" }])("$_tag after a write asks to look at the site first, and after a read it does not", (error) => {
    expect(failureText(error, places.runWrite)).toEndWith(first);
    expect(failureText(error, places.runWrite)).not.toContain(places.runWrite.again);
    expect(failureText(error, places.runRead)).not.toContain(first);
  });

  test("an answer that was too big does not ask for the same run again", () => {
    expect(failureText({ _tag: "ResultTooLarge" }, places.runRead)).not.toContain(places.runRead.again);
  });

  test("names the shown fields that the tool refused, and no other part of the refusal", () => {
    const paths = ["/input/text", "/input/tag~1name/0", "/input/hidden"];
    const refused: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "Expected a string" }, { origin: "caller", text: "acct-7" }], paths };
    expect(failureText(refused, places.runRead, ["conversation", "text", "tag/name"])).toBe('This tool did not finish running. Check what you entered for missing or unusable values: text, tag/name. You can select "Run" to try again.');
    expect(failureText({ ...refused, paths: ["/input"] }, places.runRead, ["text"])).toBe('This tool did not finish running. OwnMCP could not use what you entered or asked for. You can select "Run" to try again.');
  });

  test("leaves out the ids, paths and names that come with an error", () => {
    const errors: ReadonlyArray<CatalogError> = [
      { _tag: "AccountRequired", choices: ["hidden"] },
      { _tag: "ClientRegistrationChanged", receipt: "hidden" },
      { _tag: "ClientRegistrationBusy", operation: "hidden" },
      { _tag: "StorageFull", store: "hidden", limit: "volume" },
      { _tag: "SettingRefused", setting: "hidden" },
      { _tag: "UpstreamChanged", derived: "hidden" },
      { _tag: "InputInvalid", details: [{ origin: "core", text: "hidden" }] },
    ];
    expect(errors.map((error) => failureText(error, places.runWrite)).filter((text) => text.includes("hidden"))).toEqual([]);
  });

  test("gives the time of the next try, with the day unless it is today", () => {
    const wait = (at: Date) => failureText({ _tag: "Cooldown", until: DateTime.fromDateUnsafe(at), untilOrigin: "provider" }, places.runRead);
    const today = new Date();
    today.setHours(23, 59, 0, 0);
    expect(wait(today)).toEndWith("You can try this again at 23:59.");
    expect(wait(new Date(2099, 11, 24, 14, 5))).toEndWith("You can try this again at 14:05 on 24 Dec.");
  });
});
