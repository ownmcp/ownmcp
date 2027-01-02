import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { LoginAttempt } from "./attempt.ts";
import { BridgeEvent } from "./connect.ts";
import { HistoryAnswer, HistoryRequest } from "./history.ts";
import { ChatError } from "./index.ts";
import { DownloadRequest } from "./media.ts";
import { DeleteRequest, EditRequest, PostUpdate, WriteOutcome } from "./post.ts";

const at = "2026-12-01T10:00:00.000Z";

const thread = { platform: "fixture", account: "account-1", id: "thread-1" };

const place = { device: "other_device", destination: "Linked devices", action: "Scan the code", outcome: "This window closes by itself" };

const message = { id: "message-1", thread, timestamp: at, contentState: "withheld" };

const later = "2026-12-01T10:00:00.001Z";

const covering = (times: object) => ({ _tag: "Page", rows: [message], more: "unknown", coverage: { from: "p-1", to: "p-9", ...times, covered: ["text"] } });

type Known = Schema.Codec<unknown, unknown>;

const returned = (schema: Known, value: unknown): unknown => {
  const codec = Schema.toCodecJson(schema);
  return JSON.parse(JSON.stringify(Schema.encodeUnknownSync(codec)(Schema.decodeUnknownSync(codec)(value, { onExcessProperty: "error" }))));
};

const accepts = (schema: Known, value: unknown) => Result.isSuccess(Schema.decodeUnknownResult(Schema.toCodecJson(schema))(value, { onExcessProperty: "error" }));

const update = (change: object) => ({ _tag: "Batch", source: "live", changes: [change] });

const step = (data: object) => ({ attempt: "attempt-1", stepId: "step-1", step: data });

const ways = [{ id: "number", label: "Use a phone number instead" }];

const fields = [{ name: "password", label: "Password", secret: true }];

const asking = (field: object) => step({ _tag: "Input", place, fields: [{ name: "field", label: "Field", secret: false, ...field }] });

describe("what crosses between the engine and a bridge comes back unchanged from JSON", () => {
  test.each([
    ["a password step after a wrong password", LoginAttempt, step({ _tag: "Input", place, fields, refused: true })],
    ["the PIN of a locked session", LoginAttempt, step({ _tag: "Unlock", place, fields })],
    ["a page that returns to an app scheme", LoginAttempt, step({ _tag: "Browser", place, address: "https://school.example/launch", scheme: "moodlemobile" })],
    ["a page whose site decides the app scheme", LoginAttempt, step({ _tag: "Browser", place, address: "https://school.example/launch", scheme: "site" })],
    ["a consent page", LoginAttempt, step({ _tag: "OAuth", place, address: "https://site.example/authorize" })],
    ["a code to scan, with the end that the provider gives and the one of the engine", LoginAttempt, { ...step({ _tag: "Display", place, code: { qr: "2@abc", text: "ABCD-1234" }, open: "tg://login?token=abc", expiresAt: at }), cutoff: at }],
    ["the largest code to scan", LoginAttempt, step({ _tag: "Display", place, code: { qr: "a".repeat(2953) } })],
    ["the longest code to type", LoginAttempt, step({ _tag: "Display", place, code: { text: "1".repeat(16) } })],
    ["a PIN to type on the phone", LoginAttempt, step({ _tag: "Display", place, code: { text: "123456" } })],
    ["a code to scan with the other ways to sign in", LoginAttempt, step({ _tag: "Display", place, code: { qr: "2@abc" }, ways })],
    ["a number to type with the way back to the code", LoginAttempt, step({ _tag: "Input", place, fields, ways })],
    ["a phone number to type", LoginAttempt, step({ _tag: "Input", place, fields: [{ name: "number", label: "Phone number", secret: false, kind: "phone" }] })],
    ["a user name and its password", LoginAttempt, step({ _tag: "Input", place, fields: [{ name: "username", label: "User name", secret: false, kind: "user_name" }, { ...fields[0], kind: "password" }] })],
    ["a code of 4 digits", LoginAttempt, asking({ kind: "code", length: 4 })],
    ["a code of 8 digits", LoginAttempt, asking({ kind: "code", length: 8 })],
    ["a code of unknown length with the end that the provider gives", LoginAttempt, step({ _tag: "Input", place, fields: [{ name: "code", label: "Code", secret: false, kind: "code" }], expiresAt: at })],
    ["a field of a kind that only a later version knows", LoginAttempt, step({ _tag: "Input", place, fields: [{ name: "extension", label: "Extension", secret: false, kind: "extension" }] })],
    ["the end of a sign-in", LoginAttempt, step({ _tag: "Complete", identity: { authority: "fixture", subject: "person-1", displayName: "Zoë" } })],
    ["a page with its coverage", HistoryAnswer, { _tag: "Page", rows: [message], reached: "p-1", more: "unknown", coverage: { from: "p-1", to: "p-9", covered: ["text"] } }],
    ["a page whose coverage names a time", HistoryAnswer, covering({ since: at, until: later })],
    ["a page whose coverage names one moment", HistoryAnswer, covering({ since: at, until: at })],
    ["an empty last page", HistoryAnswer, { _tag: "Page", rows: [], reached: "p-9", more: "no" }],
    ["a history that comes later", HistoryAnswer, { _tag: "Pending", request: "history-1" }],
    ["a request for what is older than a known message", HistoryRequest, { id: "history-1", thread, direction: "backward", from: { messageId: "message-1", timestamp: at, isSelf: false }, limit: 50 }],
    ["a request that goes on from a page", HistoryRequest, { id: "history-1", thread, direction: "backward", from: "p-1", limit: 50 }],
    ["the end of a history that nobody asked for", BridgeEvent, { _tag: "HistoryDone", more: "unknown" }],
    ["a sent write", WriteOutcome, { _tag: "Submitted", request: "write-1", reference: "pending-7" }],
    ["a refused write", WriteOutcome, { _tag: "Rejected", request: "write-1", reason: { _tag: "TooLarge", subject: "text" } }],
    ["a write that the provider refuses for 30 seconds", WriteOutcome, { _tag: "Rejected", request: "write-1", reason: { _tag: "RateLimited", retryAfter: { _tag: "Millis", value: 30_000 } } }],
    ["a write with an unknown end", WriteOutcome, { _tag: "Unknown", request: "write-1" }],
    ["a deletion for one side", DeleteRequest, { id: "write-1", thread, messageId: "message-1", authorId: "person-2", isSelf: false, scope: "self" }],
    ["a deletion of a message whose author nobody knows", DeleteRequest, { id: "write-1", thread, messageId: "message-1", authorId: null, isSelf: null, scope: "everyone" }],
    ["a receipt of one recipient", PostUpdate, { state: "read", recipient: "person-2", timestamp: at, request: "write-1", messageId: "message-1", thread }],
    ["a receipt for a message from the phone", PostUpdate, { state: "delivered", messageId: "message-1", thread }],
    ["a receipt for a message and all before it", PostUpdate, { state: "read", recipient: "person-2", messageId: "message-1", thread, upTo: true }],
    ["an edit that names no time of the message", BridgeEvent, update({ _tag: "MessageEdited", thread, messageId: "message-1", timestamp: at, content: { text: "new", mentions: [] } })],
    ["an edit that names the author of the message", BridgeEvent, update({ _tag: "MessageEdited", thread, messageId: "message-1", authorId: "person-2", content: { text: "new", mentions: [] } })],
    ["a deletion that names the author of the message", BridgeEvent, update({ _tag: "MessageDeleted", thread, messageId: "message-1", authorId: "person-2" })],
    ["a reaction", BridgeEvent, update({ _tag: "ReactionAdded", thread, messageId: "message-1", userId: "person-2", emoji: "👍" })],
    ["a removal of every reaction of a person", BridgeEvent, update({ _tag: "ReactionRemoved", thread, messageId: "message-1", userId: "person-2" })],
    ["a batch with its checkpoint", BridgeEvent, { _tag: "Batch", source: "live", changes: [{ _tag: "MessageCreated", occurrence: "event-1", message }, { _tag: "RowObserved", entity: "course", key: "42", row: { name: "Algorithms" } }], checkpoint: { scope: "account", epoch: "e1", after: null, value: "c1" } }],
    ["a gap with both ends", BridgeEvent, { _tag: "SyncGap", source: "repair", thread, changeKinds: ["MessageCreated"], range: { from: "p-1", to: "p-9" } }],
    ["a deletion that names no thread", BridgeEvent, update({ _tag: "MessageDeleted", messageId: "message-1" })],
    ["a chat that is emptied up to a message", BridgeEvent, update({ _tag: "ThreadCleared", thread, timestamp: at, lastMessageAt: at })],
    ["a chat that is emptied without its starred messages", BridgeEvent, update({ _tag: "ThreadCleared", thread, keepsStarred: true })],
    ["a chat that is gone", BridgeEvent, update({ _tag: "ThreadDeleted", thread })],
    ["a course with a file", BridgeEvent, update({ _tag: "RowObserved", entity: "course", key: "42", row: { name: "Algorithms" }, attachments: [{ id: "file-1" }] })],
    ["a course that the person left", BridgeEvent, update({ _tag: "RowRemoved", entity: "course", key: "42" })],
    ["a file of a message", DownloadRequest, { source: { thread, messageId: "message-1" }, attachment: { id: "file-1" }, maxBytes: 100 }],
    ["the rest of a file from byte 40 on", DownloadRequest, { source: { thread, messageId: "message-1" }, attachment: { id: "file-1" }, maxBytes: 100, resume: { from: 40, version: "v1" } }],
    ["a file of a course", DownloadRequest, { source: { entity: "course", key: "42" }, attachment: { id: "file-1" }, maxBytes: 100 }],
    ["a file with its locator", DownloadRequest, { source: { thread, messageId: "message-1" }, attachment: { id: "file-1", locator: "invented-key" }, maxBytes: 100 }],
    ["a course with a file and its locator", BridgeEvent, update({ _tag: "RowObserved", entity: "course", key: "42", row: { name: "Algorithms" }, attachments: [{ id: "file-1", locator: "invented-key" }] })],
    ["an edit with a file and its locator", BridgeEvent, update({ _tag: "MessageEdited", thread, messageId: "message-1", content: { text: "new", mentions: [], attachments: [{ id: "file-1", locator: "invented-key" }] } })],
    ["a second id of one person", BridgeEvent, { _tag: "AliasFound", alias: { kind: "person", from: "phone-1", to: "lid-1", evidence: "event" } }],
    ["the message of a write", BridgeEvent, { _tag: "PostLinked", request: "write-1", posted: { id: "message-1", thread, timestamp: at } }],
  ] as ReadonlyArray<readonly [string, Known, unknown]>)("%s", (_, schema, value) => {
    expect(returned(schema, value)).toEqual(value);
  });

  test.each(["ready", "disconnected", "locked", "signed_out", "rate_limited", "replaced", "outdated", "incompatible"])("the state %s of a connection", (state) => {
    const health = { _tag: "Health", state, until: at, symptom: "phone_away" };
    expect(returned(BridgeEvent, health)).toEqual(health);
  });

  test.each(["accepted", "refused", "delivered", "read"])("the state %s of a message at one recipient", (state) => {
    const known = { state, recipient: "person-2", request: "write-1", thread };
    expect(returned(PostUpdate, known)).toEqual(known);
  });
});

describe("the contract refuses", () => {
  test.each([
    ["a code of 3 digits", LoginAttempt, asking({ kind: "code", length: 3 })],
    ["a code of 9 digits", LoginAttempt, asking({ kind: "code", length: 9 })],
    ["a code of 4.5 digits", LoginAttempt, asking({ kind: "code", length: 4.5 })],
    ["a password with a length", LoginAttempt, asking({ kind: "password", length: 6 })],
    ["a field without a kind that has a length", LoginAttempt, asking({ length: 6 })],
    ["a coverage with a start of its time and no end", HistoryAnswer, covering({ since: at })],
    ["a coverage with an end of its time and no start", HistoryAnswer, covering({ until: at })],
    ["a coverage whose time starts after its end", HistoryAnswer, covering({ since: later, until: at })],
    ["a gap with one end", BridgeEvent, { _tag: "SyncGap", source: "live", changeKinds: ["MessageCreated"], range: { from: "p-1" } }],
    ["a gap that names no kind of change", BridgeEvent, { _tag: "SyncGap", source: "live", changeKinds: [] }],
    ["a receipt for no message and no write", PostUpdate, { state: "read", thread }],
    ["a receipt for all messages before a write", PostUpdate, { state: "read", request: "write-1", thread, upTo: true }],
    ["an edit with a mention outside of its text", BridgeEvent, update({ _tag: "MessageEdited", thread, messageId: "message-1", content: { text: "new", mentions: [{ kind: "user", id: "person-2", start: 0, end: 9, isSelf: false }] } })],
    ["a new reaction without a sign", BridgeEvent, update({ _tag: "ReactionAdded", thread, messageId: "message-1", userId: "person-2" })],
    ["a rejection after a lost answer", WriteOutcome, { _tag: "Rejected", request: "write-1", reason: { _tag: "Transport", retry: "uncertain" } }],
    ["a rejection after an error of the server", WriteOutcome, { _tag: "Rejected", request: "write-1", reason: { _tag: "PlatformUnavailable", retry: "retry" } }],
    ["a rejection after a lost answer that is not to be repeated", WriteOutcome, { _tag: "Rejected", request: "write-1", reason: { _tag: "Transport", retry: "denied" } }],
    ["a rejection after an answer that nobody can read", WriteOutcome, { _tag: "Rejected", request: "write-1", reason: { _tag: "InvalidResponse" } }],
    ["a rejection without a known reason", WriteOutcome, { _tag: "Rejected", request: "write-1", reason: { _tag: "Unknown" } }],
    ["a code to scan of 2,954 bytes", LoginAttempt, step({ _tag: "Display", place, code: { qr: "a".repeat(2954) } })],
    ["a code to scan of 1,477 letters with 2 bytes each", LoginAttempt, step({ _tag: "Display", place, code: { qr: "\u00e4".repeat(1477) } })],
    ["a code to type of 17 characters", LoginAttempt, step({ _tag: "Display", place, code: { text: "1".repeat(17) } })],
    ["a code to type of 17 characters beside one to scan", LoginAttempt, step({ _tag: "Display", place, code: { qr: "2@abc", text: "1".repeat(17) } })],
    ["a display with nothing to show", LoginAttempt, step({ _tag: "Display", place, code: { text: "" } })],
    ["a page that is no web address", LoginAttempt, step({ _tag: "Browser", place, address: "file:///etc/passwd", scheme: "moodlemobile" })],
    ["a page with a name and a password in its address", LoginAttempt, step({ _tag: "OAuth", place, address: "https://person:secret@site.example/authorize" })],
    ["a link that runs a script", LoginAttempt, step({ _tag: "Display", place, code: { text: "123456" }, open: "javascript:alert(1)" })],
    ["a link with the word that leaves the scheme to the site", LoginAttempt, step({ _tag: "Display", place, code: { text: "123456" }, open: "site:x" })],
    ["a checkpoint without the one before it", BridgeEvent, { _tag: "Batch", source: "live", changes: [], checkpoint: { scope: "account", epoch: "e1", value: "c2" } }],
    ["a list of other ways without one", LoginAttempt, step({ _tag: "Display", place, code: { text: "123456" }, ways: [] })],
    ["another way without words for the person", LoginAttempt, step({ _tag: "Display", place, code: { text: "123456" }, ways: [{ id: "number", label: "" }] })],
    ["another way with an id of 65 characters", LoginAttempt, step({ _tag: "Display", place, code: { text: "123456" }, ways: [{ id: "n".repeat(65), label: "Use a phone number instead" }] })],
    ["a sign-in step without a field", LoginAttempt, step({ _tag: "Input", place, fields: [] })],
    ...["about", "blob", "data", "file", "ftp", "http", "https", "javascript", "ws", "wss", "https://school.example"].map((scheme) => [`the app scheme ${scheme}`, LoginAttempt, step({ _tag: "Browser", place, address: "https://school.example/launch", scheme })] as const),
    ["the rest of a file from byte 0 on", DownloadRequest, { source: { entity: "course", key: "42" }, attachment: { id: "file-1" }, maxBytes: 100, resume: { from: 0, version: "v1" } }],
    ["the rest of a file without its version", DownloadRequest, { source: { entity: "course", key: "42" }, attachment: { id: "file-1" }, maxBytes: 100, resume: { from: 40 } }],
    ["a history request for no message", HistoryRequest, { id: "history-1", thread, direction: "backward", limit: 0 }],
  ] as ReadonlyArray<readonly [string, Known, unknown]>)("%s", (_, schema, value) => {
    expect(accepts(schema, value)).toBe(false);
  });
});

test("an edit has no files, also for a reader that ignores other fields", () => {
  const read = Schema.decodeUnknownResult(Schema.toCodecJson(EditRequest));
  const edit = { id: "write-1", thread, messageId: "message-1", content: { text: "new" } };
  expect([edit, { ...edit, note: "ignored" }, { ...edit, content: { text: "new", files: [] } }].map((value) => Result.isSuccess(read(value)))).toEqual([true, true, false]);
});

describe("the names taken from effect/chat", () => {
  test("a failure has its platform, its operation and one of twelve reasons", () => {
    const reasons = {
      RateLimited: {},
      Unsupported: { capability: "history" },
      Transport: { retry: "uncertain" },
      PlatformUnavailable: { retry: "retry" },
      NoAdapter: {},
      Unauthenticated: {},
      Forbidden: {},
      NotFound: {},
      TooLarge: { subject: "files" },
      InvalidRequest: {},
      InvalidResponse: {},
      Unknown: {},
    };
    const names = Object.entries(reasons).map(([_tag, data]) => {
      const failure = Schema.decodeUnknownSync(ChatError.ChatError)({ _tag: "ChatError", platform: "fixture", op: "history", reason: JSON.parse(JSON.stringify({ _tag, ...data })) });
      return [failure.platform, failure.op, failure.reason._tag];
    });
    expect(names).toEqual(Object.keys(reasons).map((name) => ["fixture", "history", name]));
    expect(accepts(ChatError.ChatErrorReason, { _tag: "Locked" })).toBe(false);
  });
});
