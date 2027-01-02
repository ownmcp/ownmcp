import { describe, expect, test } from "bun:test";
import { errorMeta, type ToolResultError, toToolResult } from "@ownmcp.dev/contracts/errors";
import { CeilingReached, ConnectionReplaced, ProofFailed, Redirected, Rejected, ReplyLost, RequestTooLarge, SessionChanged, SessionUnavailable, Throttled, UpstreamChanged } from "./executor.ts";
import { CoolingDown, IntentConflict, LimitReached, RepeatInvalid, RepeatOpen, ShareExpired } from "./journal.ts";
import { catalogErrorOf, outcomeErrorOf } from "./refusals.ts";

const at = Date.parse("2026-12-10T12:00:00.000Z");

const observed = (error: ToolResultError | undefined) => {
  if (error === undefined) return undefined;
  const result = toToolResult(error);
  return { meta: result._meta[errorMeta], headline: result.content[0].text.split("\n")[0] };
};

describe("a journal or executor refusal as the caller sees it", () => {
  test("a reached class, route or day limit waits until the window the engine computed ends", () => {
    expect((["class", "route", "day"] as const).map((key) => observed(catalogErrorOf(new LimitReached({ key, resetAt: at, share: key === "route" }))))).toEqual(
      [0, 1, 2].map(() => ({
        meta: { class: "RateLimited", code: "rate_limited", nextAction: { kind: "wait_until", until: "2026-12-10T12:00:00.000Z", untilOrigin: "core" } },
        headline: "RateLimited (rate_limited): The call reached a limit of its action class.",
      })),
    );
  });

  test("an expired share of a limit asks the user", () => {
    expect(observed(catalogErrorOf(new ShareExpired({ key: "class" })))).toEqual({
      meta: { class: "RateLimited", code: "rate_limited", nextAction: { kind: "ask_the_user" } },
      headline: "RateLimited (rate_limited): The call reached a limit of its action class.",
    });
  });

  test("a cooldown waits until the time the site asked for", () => {
    expect(observed(catalogErrorOf(new CoolingDown({ until: at, untilOrigin: "provider" })))).toEqual({
      meta: { class: "Cooldown", code: "cooldown", nextAction: { kind: "wait_until", until: "2026-12-10T12:00:00.000Z", untilOrigin: "provider" } },
      headline: "Cooldown (cooldown): The site asked the device to slow down.",
    });
  });

  test("a reply throttled by the site waits until the time the site asked for", () => {
    expect(observed(catalogErrorOf(new Throttled({ operation: "conversation.read", until: at, untilOrigin: "provider", zeroEffect: true })))).toEqual({
      meta: { class: "Cooldown", code: "cooldown", nextAction: { kind: "wait_until", until: "2026-12-10T12:00:00.000Z", untilOrigin: "provider" } },
      headline: "Cooldown (cooldown): The site asked the device to slow down.",
    });
  });

  test("a reached request or body ceiling asks for a narrower input", () => {
    expect((["requests", "body"] as const).map((ceiling) => observed(catalogErrorOf(new CeilingReached({ operation: "conversation.read", ceiling }))))).toEqual(
      [0, 1].map(() => ({
        meta: { class: "ResultTooLarge", code: "result_too_large", nextAction: { kind: "correct_input" } },
        headline: "ResultTooLarge (result_too_large): The result is larger than the ceiling.",
      })),
    );
  });

  test("a request that is too large asks for a corrected input under a new intent id, and says that it was not sent", () => {
    expect(observed(catalogErrorOf(new RequestTooLarge({ operation: "message.send" })))).toEqual({
      meta: { class: "RequestTooLarge", code: "request_too_large", nextAction: { kind: "correct_input" } },
      headline: "RequestTooLarge (request_too_large): The request is larger than OwnMCP can send to the site. This request was not sent. A write with corrected input needs a new intentId.",
    });
  });

  test("an intent id reused with other content asks for a corrected input and names the conflict", () => {
    expect(observed(catalogErrorOf(new IntentConflict({ claim: "claim-1" })))).toEqual({
      meta: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: [], reason: "intentConflict" } },
      headline: "InputInvalid (input_invalid): The input is invalid.",
    });
  });

  test("a repeat of no matching earlier write asks for a corrected input", () => {
    expect(observed(catalogErrorOf(new RepeatInvalid({ repeatOf: "claim-1" })))).toEqual({
      meta: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: ["/repeatOf"] } },
      headline: "InputInvalid (input_invalid): The input is invalid.",
    });
  });

  test("a repeat of an open attempt asks before a new attempt", () => {
    expect(observed(catalogErrorOf(new RepeatOpen({ repeatOf: "claim-1" })))).toEqual({
      meta: { class: "AttemptOpen", code: "attempt_open", nextAction: { kind: "ask_before_new_attempt", repeatOf: "claim-1" } },
      headline: "AttemptOpen (attempt_open): An earlier attempt at this write is still open.",
    });
  });

  test("a lost reply and a maybe committed outcome tell the caller to check the outcome first", () => {
    const unknown = {
      meta: { class: "OutcomeUnknown", code: "outcome_unknown", nextAction: { kind: "check_outcome" } },
      headline: "OutcomeUnknown (outcome_unknown): The call may have taken effect, but its result is not available.",
    } as const;
    expect({ lost: observed(catalogErrorOf(new ReplyLost({ operation: "message.send" }))), maybe: observed(outcomeErrorOf("maybe_committed")) }).toEqual({ lost: unknown, maybe: unknown });
  });

  test("a committed, rejected or unsent outcome carries no catalog error", () => {
    expect((["committed", "rejected", "not_sent"] as const).map((outcome) => outcomeErrorOf(outcome))).toEqual([undefined, undefined, undefined]);
  });

  test.each([new SessionChanged({ account: "account-a" }), new ConnectionReplaced({ account: "account-a" })])("a changed browser session and a replaced connection ask the user: $_tag", (failure) => {
    expect(observed(catalogErrorOf(failure))).toEqual({
      meta: { class: "SessionChanged", code: "session_changed", nextAction: { kind: "ask_the_user" } },
      headline: "SessionChanged (session_changed): The browser session no longer matches this call.",
    });
  });

  test("an unreachable browser session asks the user", () => {
    expect(observed(catalogErrorOf(new SessionUnavailable({ account: "account-a" })))).toEqual({
      meta: { class: "SessionUnavailable", code: "session_unavailable", nextAction: { kind: "ask_the_user" } },
      headline: "SessionUnavailable (session_unavailable): No browser session of this account can be reached.",
    });
  });

  test("a Chrome that did not answer lets the caller call again", () => {
    expect(observed(catalogErrorOf(new SessionUnavailable({ account: "account-a", reason: "chromeSilent" })))).toEqual({
      meta: { class: "SessionUnavailable", code: "session_unavailable", nextAction: { kind: "call_again" } },
      headline: "SessionUnavailable (session_unavailable): No browser session of this account can be reached.",
    });
  });

  test("a failed session proof reaches the caller as the class the proof found, with the derived header and the cooldown deadline", () => {
    const proofs = [
      new Rejected({ operation: "session", error: "SignedOut" }),
      new Rejected({ operation: "session", error: "AccountCheckpoint" }),
      new Rejected({ operation: "session", error: "RequestDenied" }),
      new Redirected({ operation: "session" }),
      new UpstreamChanged({ operation: "session", derived: "x-csrf-token" }),
      new Throttled({ operation: "session", until: at, untilOrigin: "provider", zeroEffect: true }),
    ].map((failure) => catalogErrorOf(new ProofFailed({ failure })));
    expect(proofs).toEqual([
      { _tag: "SignedOut" },
      { _tag: "AccountCheckpoint" },
      { _tag: "RequestDenied" },
      { _tag: "Redirected" },
      { _tag: "UpstreamChanged", derived: "x-csrf-token" },
      catalogErrorOf(new Throttled({ operation: "session", until: at, untilOrigin: "provider", zeroEffect: false })),
    ]);
  });
});
