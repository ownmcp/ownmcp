import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { DateTime } from "effect";
import type { ExecutorFailure } from "./executor.ts";
import type { AttemptHeld, CoolingDown, IntentConflict, LimitReached, Outcome, RepeatInvalid, RepeatOpen, ShareExpired } from "./journal.ts";

export type JournalRefusal = LimitReached | ShareExpired | CoolingDown | IntentConflict | RepeatInvalid | RepeatOpen | AttemptHeld;

const instant = (millis: number) => DateTime.makeUnsafe(millis);

export const catalogErrorOf = (failure: JournalRefusal | ExecutorFailure): ToolResultError => {
  switch (failure._tag) {
    case "LimitReached":
      return { _tag: "RateLimited", until: instant(failure.resetAt), untilOrigin: "core" };
    case "ShareExpired":
      return { _tag: "RateLimited", reason: "shareExpired" };
    case "CoolingDown":
      return { _tag: "Cooldown", until: instant(failure.until), untilOrigin: failure.untilOrigin, ...(failure.attempted === true ? { attempted: true } : {}) };
    case "IntentConflict":
      return { _tag: "InputInvalid", details: [{ origin: "core", text: "The intent id already names a call with other content." }], reason: "intentConflict" };
    case "RepeatInvalid":
      return { _tag: "InputInvalid", details: [{ origin: "core", text: "The repeated call names no earlier write of this account and action with the same content." }] };
    case "RepeatOpen":
      return { _tag: "AttemptOpen", attempt: failure.repeatOf, ...(failure.until === undefined ? {} : { until: instant(failure.until) }) };
    case "AttemptHeld": {
      const { attempt, reason, at, until, another } = failure;
      return { _tag: "AttemptHeld", attempt, reason, ...(at === undefined ? {} : { at: instant(at) }), ...(until === undefined ? {} : { until: instant(until) }), ...(another ? { another: true } : {}) };
    }
    case "ReplyLost":
      return { _tag: "OutcomeUnknown" };
    case "SessionChanged":
    case "ConnectionReplaced":
      return { _tag: "SessionChanged" };
    case "SessionUnavailable":
      return failure.reason === undefined ? { _tag: "SessionUnavailable" } : { _tag: "SessionUnavailable", reason: failure.reason };
    case "AccountPaused":
      return { _tag: "AccountPaused" };
    case "AccountMarked":
      return { _tag: failure.mark };
    case "RecipeWithdrawn":
      return { _tag: "RecipeRemoved" };
    case "Throttled":
      return { _tag: "Cooldown", until: instant(failure.until), untilOrigin: failure.untilOrigin };
    case "CeilingReached":
      return { _tag: "ResultTooLarge" };
    case "OriginDenied":
      return { _tag: "OriginDenied" };
    case "RequestTooLarge":
      return { _tag: "RequestTooLarge" };
    case "Redirected":
      return { _tag: "Redirected" };
    case "Unwanted":
      return { _tag: "NetworkUnavailable" };
    case "UpstreamChanged":
      return { _tag: "UpstreamChanged", ...(failure.derived === undefined ? {} : { derived: failure.derived }), ...(failure.page === undefined ? {} : { page: failure.page }) };
    case "ProofFailed":
      return failure.failure._tag === "Rejected" ? { _tag: failure.failure.error } : catalogErrorOf(failure.failure);
  }
};

export const outcomeErrorOf = (outcome: Outcome): ToolResultError | undefined => (outcome === "maybe_committed" ? { _tag: "OutcomeUnknown" } : undefined);
