import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { Message, Post, resemblingCoreTypes } from "./core.ts";

const accepts = (schema: Schema.Codec<unknown, unknown>, value: unknown) => Result.isSuccess(Schema.decodeUnknownResult(schema)(value, { onExcessProperty: "error" }));

const at = "2026-12-01T10:00:00Z";

describe("core@1 Message", () => {
  test("carries content in the normal state alone", () => {
    expect(accepts(Message, { id: "m1", sentAt: at, contentState: "normal", text: "hello", attachments: [{ id: "a1", mediaType: "image/png" }] })).toBe(true);
    for (const contentState of ["expiring", "view_once", "withheld"]) {
      expect({ contentState, bare: accepts(Message, { id: "m1", sentAt: at, contentState }), withText: accepts(Message, { id: "m1", sentAt: at, contentState, text: "hidden" }) }).toEqual({ contentState, bare: true, withText: false });
    }
  });

  test("takes the conversation of a message in every state, and a message without one", () => {
    const content = { normal: { text: "hello" }, expiring: { expiresAt: at }, view_once: {}, withheld: {} };
    for (const [contentState, rest] of Object.entries(content)) {
      const message = { id: "m1", sentAt: at, contentState, ...rest };
      expect({ contentState, named: accepts(Message, { ...message, conversationId: "c1" }), unnamed: accepts(Message, message), empty: accepts(Message, { ...message, conversationId: "" }) }).toEqual({ contentState, named: true, unnamed: true, empty: false });
    }
  });

  test("lets an expiring message alone carry expiresAt and refuses an unknown state", () => {
    expect(accepts(Message, { id: "m1", sentAt: at, contentState: "expiring", expiresAt: at })).toBe(true);
    expect(accepts(Message, { id: "m1", sentAt: at, contentState: "view_once", expiresAt: at })).toBe(false);
    expect(accepts(Message, { id: "m1", sentAt: at, contentState: "deleted" })).toBe(false);
  });

  test("decodes a Post with its timestamp", () => {
    expect(accepts(Post, { id: "p1", text: "launch", publishedAt: at })).toBe(true);
    expect(accepts(Post, { id: "p1", text: "launch", publishedAt: "yesterday" })).toBe(false);
  });
});

describe("resemblingCoreTypes", () => {
  test("names each shared type whose signature fields an entity declares", () => {
    expect(resemblingCoreTypes(["id", "sentAt", "text", "thread"])).toEqual(["Message"]);
    expect(resemblingCoreTypes(["id", "name"])).toEqual(["Person"]);
    expect(resemblingCoreTypes(["id", "title"])).toEqual([]);
  });
});
