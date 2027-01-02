import { describe, expect, test } from "bun:test";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { DateTime, Result, Schema } from "effect";
import { type CatalogTool, failureText, fits, inputFor, listedIn, mayHaveArrived, places } from "./catalog.ts";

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
  test("an answer that was too big does not ask for the same run again", () => {
    expect(failureText({ _tag: "ResultTooLarge" }, places.runTool)).not.toContain(places.runTool.again);
  });

  test("a request that was too big to send counts as not sent", () => {
    expect(mayHaveArrived({ _tag: "RequestTooLarge" })).toBe(false);
  });

  test("a page in another language names the one that works and counts as not sent", () => {
    const refused: CatalogError = { _tag: "LanguageUnsupported", language: "en" };
    expect(mayHaveArrived(refused)).toBe(false);
    expect(failureText(refused, places.runTool)).toBe('This tool did not finish running. This tool works only while the site shows your account in English, so OwnMCP changed nothing. Change the language in your settings on the site. You can select "Run" to try again.');
  });

  test.each([
    ["several", "Two buttons on the page fit the one that submits the form, so OwnMCP sent nothing. Updating OwnMCP can help if this stays."],
    ["draft", "OwnMCP sent nothing, but the site may have kept a draft. Look for it on the site first."],
  ] as const)("a form that was not submitted because of %s says so and counts as not sent", (page, text) => {
    const refused: CatalogError = { _tag: "UpstreamChanged", page };
    expect(mayHaveArrived(refused)).toBe(false);
    expect(mayHaveArrived({ _tag: "UpstreamChanged" })).toBe(true);
    expect(failureText(refused, places.runTool)).toBe(`This tool did not finish running. ${text} You can select "Run" to try again.`);
  });

  test("names the shown fields that the tool refused, and no other part of the refusal", () => {
    const paths = ["/input/text", "/input/tag~1name/0", "/input/hidden"];
    const refused: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "Expected a string" }, { origin: "caller", text: "acct-7" }], paths };
    expect(failureText(refused, places.runTool, ["conversation", "text", "tag/name"])).toBe('This tool did not finish running. Check what you entered for missing or unusable values: text, tag/name. You can select "Run" to try again.');
    expect(failureText({ ...refused, paths: ["/input"] }, places.runTool, ["text"])).toBe('This tool did not finish running. OwnMCP could not use what you entered or asked for. You can select "Run" to try again.');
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
    expect(errors.map((error) => failureText(error, places.runTool)).filter((text) => text.includes("hidden"))).toEqual([]);
  });

  test("ends a sentence that a view shares with the next try of the place", () => {
    expect(failureText({ _tag: "StoreLocked", keyringLocked: true }, places.saveAccess)).toBe('Saving your access changes did not finish. Your device\'s keychain or keyring is locked, so unlock it first. Your changes are still here, so select "Save" to try again.');
    expect(failureText({ _tag: "NetworkUnavailable" }, places.accounts)).toBe("Your accounts could not be loaded. OwnMCP could not connect, so check your internet connection first. This page loads again every minute and when you return to the window.");
  });

  test("tells an absent, an old and a preview Chrome apart, and a store whose key is gone or broken, a damaged store, an unreadable installation file, a store of a newer version and one that does not fit", () => {
    const errors: ReadonlyArray<CatalogError> = [...(["absent", "version", "channel"] as const).map((reason) => ({ _tag: "BrowserMissing" as const, reason })), { _tag: "StoreRefused" }, ...(["key_missing", "key_malformed", "unreadable", "newer_version", "installation_unreadable"] as const).map((reason) => ({ _tag: "StoreRefused" as const, reason }))];
    expect(new Set(errors.map((error) => failureText(error, places.storage))).size).toBe(errors.length);
  });

  test("gives the time of the next try, with the day unless it is today", () => {
    const wait = (at: Date) => failureText({ _tag: "Cooldown", until: DateTime.fromDateUnsafe(at), untilOrigin: "provider" }, places.runTool);
    const today = new Date();
    today.setHours(23, 59, 0, 0);
    expect(wait(today)).toEndWith("You can try this again at 23:59.");
    expect(wait(new Date(2099, 11, 24, 14, 5))).toEndWith("You can try this again at 14:05 on 24 Dec.");
  });

  test("asks for a look at the site before the next try only when the site slowed the change itself down", () => {
    const until = DateTime.fromDateUnsafe(new Date(2099, 11, 24, 14, 5));
    const slowed = failureText({ _tag: "Cooldown", until, untilOrigin: "provider", attempted: true }, places.runTool);
    expect(slowed).toEndWith("check there whether your change arrived. If it is missing, you can try again at 14:05 on 24 Dec.");
    expect(failureText({ _tag: "Cooldown", until, untilOrigin: "provider" }, places.runTool)).not.toContain("arrived");
  });
});
