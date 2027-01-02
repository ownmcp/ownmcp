import { expect, test } from "bun:test";
import { ChatError } from "@ownmcp.dev/bridge-sdk";
import { WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import { DateTime, Result } from "effect";
import { reconciled } from "./reconcile.ts";

const thread = { platform: "chat", account: "a", id: "c-1" };

const timestamp = DateTime.makeUnsafe("2026-01-02T03:04:05.000Z");

const refused = new ChatError.ChatError({ platform: "chat", op: "findPost", reason: new ChatError.Unauthenticated({}) });

const retired = new WriterRetired();

const unreadable = { _tag: "Failed", error: "unreadable" } as const;

test.each([
  ["a post", Result.succeed({ id: "m-1", thread, timestamp, authorId: null, contentState: "normal" }), { _tag: "Found", value: { request: "w-1", id: "m-1", thread, timestamp: "2026-01-02T03:04:05.000Z" } }],
  ["a post with a field that the contract lacks", Result.succeed({ id: "m-1", thread, timestamp, authorId: null, contentState: "normal", text: "hello" }), { _tag: "Found", value: { request: "w-1", id: "m-1", thread, timestamp: "2026-01-02T03:04:05.000Z" } }],
  ["no post", Result.succeed(null), { _tag: "NotFound" }],
  ["no answer at all", Result.succeed(undefined), unreadable],
  ["a post without an id", Result.succeed({ thread, timestamp, authorId: null, contentState: "normal" }), unreadable],
  ["a post with an empty id", Result.succeed({ id: "", thread, timestamp, authorId: null, contentState: "normal" }), unreadable],
  ["a post without a chat", Result.succeed({ id: "m-1", timestamp, authorId: null, contentState: "normal" }), unreadable],
  ["a post of another account", Result.succeed({ id: "m-1", thread: { ...thread, account: "b" }, timestamp, authorId: null, contentState: "normal" }), unreadable],
  ["a post whose time is text", Result.succeed({ id: "m-1", thread, timestamp: "2026-01-02T03:04:05.000Z", authorId: null, contentState: "normal" }), unreadable],
  ["a refusal of the provider", Result.fail(refused), { _tag: "Failed", error: refused }],
  ["a session store that is retired", Result.fail(retired), { _tag: "Failed", error: retired }],
] as const)("an answer with %s", (_, answer, expected) => {
  expect<unknown>(reconciled({ request: "w-1", account: "a" }, answer)).toEqual(expected);
});
