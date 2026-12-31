import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { type Mention, Message, validMentions } from "./message.ts";

const mention = (start: number, end: number, id = `${start}-${end}`): Mention => ({ kind: "user", id, start, end, isSelf: false });

const idsOf = (text: string, ...mentions: ReadonlyArray<Mention>) => validMentions(text, mentions).map(({ id }) => id);

describe("validMentions", () => {
  test("counts UTF-16 units, so a mention after an emoji and a decomposed letter keeps its text", () => {
    const text = "👋 é @Zoë";
    const start = text.indexOf("@");
    expect(idsOf(text, mention(start, text.length, "zoë"))).toEqual(["zoë"]);
    expect(text.slice(start, text.length)).toBe("@Zoë");
  });

  test("leaves out a range that cuts an emoji in half, at its start or at its end", () => {
    expect(idsOf("a👋b", mention(2, 4), mention(0, 2), mention(1, 3))).toEqual(["1-3"]);
  });

  test("leaves out an empty, a reversed and an outside range", () => {
    expect(idsOf("hello", mention(1, 1), mention(3, 2), mention(-1, 2), mention(4, 6), mention(0, 5))).toEqual(["0-5"]);
  });

  test("leaves out a range that starts or ends between two units", () => {
    expect(idsOf("hello", mention(0.5, 2), mention(3, 4.5), mention(2, 3))).toEqual(["2-3"]);
  });

  test("leaves out both of two ranges that overlap, and keeps two that touch", () => {
    expect(idsOf("hello world", mention(0, 5), mention(4, 8), mention(8, 9), mention(9, 11))).toEqual(["8-9", "9-11"]);
  });

  test("leaves out each range inside of a longer one, in any order, and keeps the order that it got", () => {
    expect(idsOf("hello world", mention(9, 11), mention(3, 4), mention(0, 6), mention(1, 2), mention(6, 8))).toEqual(["9-11", "6-8"]);
    expect(idsOf("hello", mention(0, 5, "a"), mention(0, 5, "b"))).toEqual([]);
  });
});

const thread = { platform: "fixture", account: "account-1", id: "thread-1" };

const shown = { id: "message-1", thread, timestamp: "2026-12-01T10:00:00.000Z" };

const normal = { ...shown, contentState: "normal", author: { id: "person-1", isSelf: false }, text: "👋 @Zoë", mentions: [{ kind: "user", id: "person-2", start: 3, end: 7, isSelf: true }], attachments: [{ id: "file-1", name: "a.pdf", contentType: "application/pdf", size: 12 }] };

const accepts = (value: unknown) => Result.isSuccess(Schema.decodeUnknownResult(Message)(value, { onExcessProperty: "error" }));

describe("Message", () => {
  test.each([
    ["a normal one", normal],
    ["a reply by an unknown author", { ...normal, author: { id: null, isSelf: null }, replyTo: { messageId: "message-0" } }],
    ["one that expires", { ...shown, contentState: "expiring", expiresAt: "2026-12-02T10:00:00.000Z" }],
    ["one that can be opened once", { ...shown, contentState: "view_once" }],
    ["one that the bridge cannot show", { ...shown, contentState: "withheld" }],
    ["one that expires and names its author", { ...shown, authorId: "person-2", contentState: "expiring" }],
    ["one that can be opened once and names its author", { ...shown, authorId: "person-2", contentState: "view_once" }],
    ["one that the bridge cannot show and names its author", { ...shown, authorId: "person-2", contentState: "withheld" }],
  ])("comes back unchanged from JSON: %s", (_, message) => {
    expect(Schema.encodeSync(Message)(Schema.decodeUnknownSync(Message)(message, { onExcessProperty: "error" }))).toEqual(message as typeof Message.Encoded);
  });

  test("names its thread in every state", () => {
    for (const contentState of ["expiring", "view_once", "withheld"]) expect({ contentState, accepted: accepts({ id: "message-1", timestamp: shown.timestamp, contentState }) }).toEqual({ contentState, accepted: false });
  });

  test("shows no text in a state that hides it", () => {
    for (const contentState of ["expiring", "view_once", "withheld"]) expect({ contentState, accepted: accepts({ ...shown, contentState, text: "hidden" }) }).toEqual({ contentState, accepted: false });
  });

  test("refuses a mention that cuts an emoji in half", () => {
    expect(accepts({ ...normal, mentions: [{ kind: "user", id: "person-2", start: 1, end: 7, isSelf: true }] })).toBe(false);
  });
});
