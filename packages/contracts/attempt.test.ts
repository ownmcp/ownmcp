import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { AttemptRequest, AttemptState, IntentId } from "./attempt.ts";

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

  test("states a committed attempt with its receipt, value and continuation, and every unsettled state with its retry advice", () => {
    const accepts = Schema.is(AttemptState);
    expect({
      committed: accepts({ state: "committed", receipt: "r-1", value: { id: "m-1" }, continuation: { read: "site_messages_list", id: "m-1" } }),
      committedWithoutReceipt: accepts({ state: "committed", value: { id: "m-1" }, continuation: null }),
      notSent: accepts({ state: "not_sent", retry: "as_is" }),
      maybeCommittedAsIs: accepts({ state: "maybe_committed", retry: "as_is" }),
      maybeCommitted: accepts({ state: "maybe_committed", retry: "check_first" }),
      rejectedWithoutAdvice: accepts({ state: "rejected" }),
      absent: accepts({ state: "absent" }),
    }).toEqual({ committed: true, committedWithoutReceipt: false, notSent: true, maybeCommittedAsIs: false, maybeCommitted: true, rejectedWithoutAdvice: false, absent: true });
  });
});
