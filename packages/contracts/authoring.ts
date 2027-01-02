import { Schema } from "effect";
import { AttemptId } from "./attempt.ts";
import { Origin } from "./errors.ts";

const absent = Schema.optionalKey(Schema.Never);

const named = (longest: number) => Schema.NonEmptyString.check(Schema.isMaxLength(longest));

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const bySelector = Schema.Struct({ selector: named(4096), role: absent, name: absent, ref: absent });

const byName = Schema.Struct({ role: named(64), name: named(4096), selector: absent, ref: absent });

export const AuthorTarget = Schema.Union([bySelector, byName, Schema.Struct({ ref: named(16), selector: absent, role: absent, name: absent })]);

export type AuthorTarget = typeof AuthorTarget.Type;

export const AwaitedTarget = Schema.Union([bySelector, byName]);

export type AwaitedTarget = typeof AwaitedTarget.Type;

export const ScrollDirection = Schema.Literals(["down", "up"]);

export type ScrollDirection = typeof ScrollDirection.Type;

export const AuthorKey = Schema.Literals(["Enter", "Tab", "Escape", "Backspace", "Delete", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);

export type AuthorKey = typeof AuthorKey.Type;

export const longestWait = 30_000;

export const AuthorInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("snapshot"), after: absent }),
  Schema.Struct({ action: Schema.Literal("navigate"), after: AttemptId, address: named(8192) }),
  Schema.Struct({ action: Schema.Literal("click"), after: AttemptId, target: AuthorTarget }),
  Schema.Struct({ action: Schema.Literal("hover"), after: AttemptId, target: AuthorTarget }),
  Schema.Struct({ action: Schema.Literal("scroll"), after: AttemptId, target: Schema.optionalKey(AuthorTarget), direction: ScrollDirection }),
  Schema.Struct({ action: Schema.Literal("type"), after: AttemptId, target: AuthorTarget, text: named(32_768) }),
  Schema.Struct({ action: Schema.Literal("press"), after: AttemptId, key: AuthorKey }),
  Schema.Struct({ action: Schema.Literal("wait"), after: absent, target: Schema.optionalKey(AwaitedTarget), upTo: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: longestWait })) }),
]).pipe(Schema.toTaggedUnion("action"));

export type AuthorInput = typeof AuthorInput.Type;

export type ChangingInput = Extract<AuthorInput, { readonly after: string }>;

export type ChangingAction = ChangingInput["action"];

export const DispatchState = Schema.Literals(["not-started", "sent", "unknown"]);

export type DispatchState = typeof DispatchState.Type;

export const CaptureCause = Schema.Literals(["locked", "keyMissing", "unreadable", "storeFull", "diskFull"]);

export type CaptureCause = typeof CaptureCause.Type;

export const AuthorNext = Schema.Struct({
  kind: Schema.Literals(["continue", "look_first", "look_then_open_session", "look_then_call_without_repeat", "call_again", "correct_input", "check_outcome", "wait_until", "sign_in_again", "repair_integration", "ask_the_user", "open_session"]),
  after: Schema.optionalKey(AttemptId),
  until: Schema.optionalKey(Schema.DateTimeUtcFromString),
  read: Schema.optionalKey(Schema.Literal("storage show")),
});

export type AuthorNext = typeof AuthorNext.Type;

export const AuthorCause = Schema.TaggedUnion({
  GrantDenied: {},
  ActionWithheld: {},
  AccountPaused: {},
  CoolingDown: { until: Schema.DateTimeUtcFromString, untilOrigin: Origin },
  OriginDenied: {},
  SessionChanged: {},
  SessionUnavailable: {},
  SignedOut: {},
  TargetMissing: { found: count },
  TargetCovered: {},
  PasswordField: {},
  CaptureUnavailable: { cause: CaptureCause },
  StorageFull: { cause: Schema.Literal("diskFull") },
  StoreLocked: { cause: Schema.Literal("locked") },
  StoreRefused: { cause: Schema.Literal("unreadable") },
  PredecessorTaken: { winner: AttemptId },
  PredecessorRunning: {},
  PredecessorUnknown: {},
  AttemptOpen: { attempt: AttemptId },
  SessionEnded: {},
  OutcomeUnknown: {},
  TooManyDialogs: {},
});

export type AuthorCause = typeof AuthorCause.Type;

export const PageStructure = Schema.Struct({
  elements: Schema.Array(Schema.Struct({ depth: count, role: Schema.String, name: Schema.optionalKey(Schema.String), ref: Schema.optionalKey(Schema.String) })),
  cut: Schema.Boolean,
});

export type PageStructure = typeof PageStructure.Type;

export const AuthorStanding = Schema.Literals(["signedIn", "signedOut", "unknown", "none"]);

export type AuthorStanding = typeof AuthorStanding.Type;

export const AskedWait = Schema.Struct({ status: Schema.Int, retryAfter: Schema.optionalKey(Schema.String) });

export type AskedWait = typeof AskedWait.Type;

export const mostDialogs = 8;

export const PageDialog = Schema.Struct({
  kind: Schema.Literals(["alert", "confirm", "prompt", "beforeunload"]),
  answer: Schema.Literals(["confirmed", "cancelled", "stayed", "unknown"]),
  text: Schema.optionalKey(Schema.String),
});

export type PageDialog = typeof PageDialog.Type;

const site = {
  standing: Schema.optionalKey(AuthorStanding),
  status: Schema.optionalKey(Schema.Int),
  wait: Schema.optionalKey(AskedWait),
  dialogs: Schema.optionalKey(Schema.Array(PageDialog).check(Schema.isMaxLength(mostDialogs))),
  furtherDialogs: Schema.optionalKey(count),
};

export const AuthorFailure = Schema.TaggedStruct("AuthorFailure", { dispatch: DispatchState, cause: AuthorCause, structure: Schema.optionalKey(PageStructure), ...site, next: AuthorNext });

export type AuthorFailure = typeof AuthorFailure.Type;

export const PageChange = Schema.Literals(["none", "sameDocument", "newDocument", "closed"]);

export type PageChange = typeof PageChange.Type;

export const AuthorOutcome = Schema.Literals(["delivered", "navigated", "download", "failed", "superseded", "unconfirmed", "observed", "found", "elapsed", "notSent", "running", "OutcomeUnknown"]);

export type AuthorOutcome = typeof AuthorOutcome.Type;

export const CaptureDisposition = Schema.Literals(["pending", "complete", "lost"]);

export type CaptureDisposition = typeof CaptureDisposition.Type;

export const CaptureHoldings = Schema.Struct({
  hops: count,
  unheard: count,
  sockets: Schema.Struct({ sent: count, received: count }),
  candidates: Schema.Array(
    Schema.Struct({
      reference: count,
      evidence: Schema.Literals(["batch", "body-unavailable", "listener", "navigation-traffic", "unlinked"]),
      method: Schema.String,
      path: Schema.optionalKey(Schema.String),
      positions: Schema.optionalKey(count),
    }),
  ),
  proposed: Schema.optionalKey(count),
});

export type CaptureHoldings = typeof CaptureHoldings.Type;

export const AuthorReceipt = Schema.Struct({
  id: AttemptId,
  page: Schema.optionalKey(Schema.String),
  dispatch: DispatchState,
  outcome: AuthorOutcome,
  cause: Schema.optionalKey(AuthorCause),
  capture: Schema.Struct({ id: Schema.String, disposition: CaptureDisposition, holds: Schema.optionalKey(CaptureHoldings) }),
  change: Schema.optionalKey(PageChange),
  settled: Schema.optionalKey(Schema.Boolean),
  atEnd: Schema.optionalKey(Schema.Boolean),
  structure: Schema.optionalKey(PageStructure),
  ...site,
  next: AuthorNext,
});

export type AuthorReceipt = typeof AuthorReceipt.Type;
