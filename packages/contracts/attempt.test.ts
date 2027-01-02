import { describe, expect, test } from "bun:test";
import { DateTime, Result, Schema } from "effect";
import { AttemptRecord, AttemptRequest, AttemptState, type AttemptWriter, IntentId } from "./attempt.ts";

describe("the attempt contract", () => {
  test("takes intent ids of 1 to 128 ASCII letters, digits, underscores and hyphens", () => {
    const valid = Schema.is(IntentId);
    expect(["a", "A-z_09", "x".repeat(128), "", "x".repeat(129), "é", "a b", "a.b"].map(valid)).toEqual([true, true, true, false, false, false, false, false]);
  });

  test("takes a request by intent or by attempt id, never both and never a part of the other form", () => {
    const valid = (input: unknown) => Result.isSuccess(Schema.decodeUnknownResult(AttemptRequest)(input));
    const intent = { tool: "site_message_send", account: "a1", intentId: "k1" };
    expect({
      intent: valid(intent),
      handle: valid({ attemptId: "0f8b2c1e-5d1a-4c1b-9a51-2f3e4d5c6b7a" }),
      mixed: valid({ ...intent, attemptId: "r-1" }),
      partlyMixed: valid({ attemptId: "r-1", tool: "site_message_send" }),
      emptyHandle: valid({ attemptId: "" }),
    }).toEqual({ intent: true, handle: true, mixed: false, partlyMixed: false, emptyHandle: false });
  });

  test("records a committed attempt with its receipt, value and continuation, and every unsettled state with its retry advice", () => {
    const accepts = Schema.is(AttemptRecord);
    expect({
      committed: accepts({ state: "committed", receipt: "r-1", value: { id: "m-1" }, continuation: { read: "site_messages_list", id: "m-1" } }),
      committedWithoutReceipt: accepts({ state: "committed", value: { id: "m-1" }, continuation: null }),
      notSent: accepts({ state: "not_sent", retry: "as_is" }),
      maybeCommittedAsIs: accepts({ state: "maybe_committed", retry: "as_is" }),
      maybeCommitted: accepts({ state: "maybe_committed", retry: "check_first" }),
      rejectedWithoutAdvice: accepts({ state: "rejected" }),
      absent: accepts({ state: "absent" }),
    }).toEqual({ committed: true, committedWithoutReceipt: false, notSent: true, maybeCommittedAsIs: false, maybeCommitted: true, rejectedWithoutAdvice: false, absent: false });
  });

  test("encodes a committed attempt of the owner, desktop and profiles default, local and local-user as five distinct strict JSON values that decode back", () => {
    const codec = Schema.toCodecJson(AttemptState);
    const strict = { onExcessProperty: "error" } as const;
    const settledAt = DateTime.makeUnsafe("2026-12-10T09:00:00.000Z");
    const writers: ReadonlyArray<AttemptWriter> = [{ entry: "owner" }, { entry: "desktop" }, ...["default", "local", "local-user"].map((profile) => ({ entry: "stdio" as const, profile }))];
    const states = writers.map((principal): AttemptState => ({ state: "committed", receipt: "r-1", value: { id: "m-1" }, continuation: null, principal, settledAt }));
    const encoded = states.map((state) => Schema.encodeSync(codec)(state, strict));
    const decodes = (input: unknown) => Result.isSuccess(Schema.decodeUnknownResult(codec)(input, strict));
    expect({
      distinct: new Set(encoded.map((json) => JSON.stringify(json))).size,
      roundTrip: encoded.map((json) => Schema.decodeUnknownSync(codec)(json, strict)),
      scopeAsProfile: decodes({ state: "committed", receipt: "r-1", value: { id: "m-1" }, continuation: null, principal: { entry: "stdio", profile: "local-user/local" }, settledAt: "2026-12-10T09:00:00.000Z" }),
    }).toEqual({ distinct: 5, roundTrip: states, scopeAsProfile: false });
  });

  test("names the browser of a sent attempt from a closed list, and takes no name on one that was never sent", () => {
    const principal = { entry: "stdio", profile: "default" };
    const settledAt = "2026-12-10T09:00:00.000Z";
    const accepted = (state: object) =>
      ["companion", "desktop", "other"].filter((executor) => Result.isSuccess(Schema.decodeUnknownResult(Schema.toCodecJson(AttemptState))({ ...state, executor }, { onExcessProperty: "error" })));
    const both = ["companion", "desktop"];
    expect({
      pending: accepted({ state: "pending", attemptId: "h1", principal }),
      maybeCommitted: accepted({ state: "maybe_committed", retry: "check_first", attemptId: "h1", until: settledAt, principal, settledAt }),
      committed: accepted({ state: "committed", receipt: "r-1", value: null, continuation: null, principal, settledAt }),
      rejected: accepted({ state: "rejected", retry: "never", principal, settledAt }),
      notSent: accepted({ state: "not_sent", retry: "as_is", principal, settledAt }),
      absent: accepted({ state: "absent" }),
    }).toEqual({ pending: both, maybeCommitted: both, committed: both, rejected: both, notSent: [], absent: [] });
  });

  test("states every recorded attempt with its writer and refuses one without a writer", () => {
    const principal = { entry: "stdio", profile: "default" };
    const settledAt = "2026-12-10T09:00:00.000Z";
    const decodes = (input: unknown) => Result.isSuccess(Schema.decodeUnknownResult(Schema.toCodecJson(AttemptState))(input, { onExcessProperty: "error" }));
    expect({
      pending: decodes({ state: "pending", attemptId: "h1", principal }),
      notSent: decodes({ state: "not_sent", retry: "as_is", principal, settledAt }),
      maybeCommitted: decodes({ state: "maybe_committed", retry: "check_first", attemptId: "h1", until: settledAt, principal, settledAt }),
      committed: decodes({ state: "committed", receipt: "r-1", value: null, continuation: null, principal, settledAt }),
      rejected: decodes({ state: "rejected", retry: "never", principal, settledAt }),
      barePending: decodes({ state: "pending" }),
      committedWithoutTime: decodes({ state: "committed", receipt: "r-1", value: null, continuation: null, principal }),
      absent: decodes({ state: "absent" }),
      absentSince: decodes({ state: "absent", journalSince: settledAt }),
    }).toEqual({ pending: true, notSent: true, maybeCommitted: true, committed: true, rejected: true, barePending: false, committedWithoutTime: false, absent: true, absentSince: true });
  });
});
