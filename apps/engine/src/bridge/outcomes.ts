import { ChatError } from "@ownmcp.dev/bridge-sdk";
import type { BridgeEvent } from "@ownmcp.dev/bridge-sdk/connect";
import { WriteOutcome } from "@ownmcp.dev/bridge-sdk/post";
import { KeyUnread, SessionLocked, WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import { type Cooldown, type ExecutorFailure, type HostWriteFailure, ProofFailed, Rejected, ReplyLost, SessionUnavailable, Throttled, UpstreamChanged } from "@ownmcp.dev/core/executor";
import { retryFallback } from "@ownmcp.dev/core/kernel";
import { DateTime, Duration, Result, Schema } from "effect";

export type Health = Extract<BridgeEvent, { readonly _tag: "Health" }>;

export type Called = { readonly operation: string; readonly account: string; readonly now: number };

const longestWait = 86_400_000;

const waitOf = (now: number, millis: number | undefined): Cooldown =>
  millis !== undefined && millis > 0 ? { until: now + Math.min(millis, longestWait), untilOrigin: "provider" } : { until: now + retryFallback, untilOrigin: "core" };

type Reason = ChatError.ChatErrorReason;

const meanings = {
  Unauthenticated: "signedOut",
  RateLimited: "paused",
  Forbidden: "denied",
  NotFound: "denied",
  InvalidRequest: "denied",
  TooLarge: "denied",
  Unsupported: "denied",
  NoAdapter: "denied",
  Transport: "unreached",
  PlatformUnavailable: "unreached",
  InvalidResponse: "unclear",
  Unknown: "unclear",
} as const satisfies Record<Reason["_tag"], string>;

const meaningOf = ({ _tag }: Reason) => (Object.hasOwn(meanings, _tag) ? meanings[_tag] : "unclear");

const askedWait = (reason: Reason) => (reason._tag === "RateLimited" && reason.retryAfter !== undefined ? Duration.toMillis(reason.retryAfter) : undefined);

const isStoreError = (error: unknown) => error instanceof WriterRetired || error instanceof SessionLocked || error instanceof KeyUnread;

export const deniedBeforeCall = (operation: string) => new Rejected({ operation, error: "RequestDenied" });

export const readFailureOf = (error: unknown, { operation, account, now }: Called): ExecutorFailure => {
  if (isStoreError(error)) return new SessionUnavailable({ account });
  if (!ChatError.isChatError(error)) return new UpstreamChanged({ operation });
  const { reason } = error;
  switch (meaningOf(reason)) {
    case "signedOut":
      return new ProofFailed({ failure: new Rejected({ operation, error: "SignedOut" }) });
    case "paused":
      return new Throttled({ operation, ...waitOf(now, askedWait(reason)), zeroEffect: false });
    case "denied":
      return new ProofFailed({ failure: new Rejected({ operation, error: "RequestDenied" }) });
    case "unreached":
      return new ReplyLost({ operation });
    case "unclear":
      return new UpstreamChanged({ operation });
  }
};

const isOutcome = Schema.is(WriteOutcome);

export type Heard = { readonly before: Health | undefined; readonly after: Health | undefined };

const instantOf = (health: Health | undefined) => (health?.until === undefined ? undefined : DateTime.toEpochMillis(health.until));

const pausedMeanwhile = ({ before, after }: Heard) => (after?.state === "rate_limited" && (before?.state !== "rate_limited" || instantOf(before) !== instantOf(after)) ? after : undefined);

export const unclearEnd = ({ operation, now }: Called, heard: Heard): HostWriteFailure => {
  const paused = pausedMeanwhile(heard);
  if (paused === undefined) return new ReplyLost({ operation });
  const until = instantOf(paused);
  return new Throttled({ operation, ...waitOf(now, until === undefined ? undefined : until - now), zeroEffect: false });
};

export const Written = Schema.Struct({ request: Schema.String, reference: Schema.optionalKey(Schema.String) });

const neverLeft = (reason: Reason) => reason._tag === "Transport" && reason.retry === "retry";

const refusalOf = (reason: Reason, called: Called, heard: Heard): HostWriteFailure => {
  const { operation, now } = called;
  switch (meaningOf(reason)) {
    case "signedOut":
      return new Rejected({ operation, error: "SignedOut" });
    case "paused":
      return new Throttled({ operation, ...waitOf(now, askedWait(reason)), zeroEffect: true });
    case "denied":
      return new Rejected({ operation, error: "RequestDenied" });
    case "unreached":
      return neverLeft(reason) ? new Rejected({ operation, error: "RequestDenied" }) : unclearEnd(called, heard);
    case "unclear":
      return unclearEnd(called, heard);
  }
};

export const writtenOf = (outcome: unknown, request: string, called: Called, heard: Heard): Result.Result<Schema.Json, HostWriteFailure> => {
  if (!isOutcome(outcome) || outcome.request !== request) return Result.fail(unclearEnd(called, heard));
  switch (outcome._tag) {
    case "Submitted":
      return Result.succeed({ request, ...(outcome.reference === undefined ? {} : { reference: outcome.reference }) });
    case "Rejected":
      return Result.fail(refusalOf(outcome.reason, called, heard));
    case "Unknown":
      return Result.fail(unclearEnd(called, heard));
  }
};
