import { Schema } from "effect";
import { ScopeWriter, WriteList } from "./attempt.ts";
import { CaptureSite } from "./capture.ts";
import { AccountSelector } from "./connect.ts";
import { orUnlisted } from "./unlisted.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Instant = Schema.DateTimeUtcFromString;

const RecordingId = Schema.String.check(Schema.isMaxCodePoints(64));

const Task = Schema.String.check(Schema.isMaxCodePoints(500));

export const CaptureList = Schema.Struct({
  account: Schema.optionalKey(AccountSelector),
  site: Schema.optionalKey(CaptureSite),
  recording: Schema.optionalKey(RecordingId),
  limit: WriteList.fields.limit,
  cursor: WriteList.fields.cursor,
});

export type CaptureList = typeof CaptureList.Type;

export const EndCause = Schema.Literals(["noStep", "offline", "stopped", "recordingOff", "accessLost", "accountPaused", "accountDisconnected", "closed"]);

export type EndCause = typeof EndCause.Type;

export const PauseCause = Schema.Literals(["pageLoading", "slowAnswer", "noAnswer", "waitAsked", "offline", "asleep", "browserClosed", "signIn", "securityCheck", "assistantWaited"]);

export type PauseCause = typeof PauseCause.Type;

const Pause = Schema.Struct({ cause: orUnlisted(PauseCause), began: Instant, ended: Schema.optionalKey(Instant) });

const Ended = Schema.Union([
  Schema.Struct({ state: Schema.Literal("open") }),
  Schema.Struct({ state: Schema.Literal("done"), ended: Instant }),
  Schema.Struct({ state: Schema.Literal("notDone"), ended: Instant, reason: Schema.optionalKey(Schema.String.check(Schema.isMaxCodePoints(500))) }),
  Schema.Struct({ state: Schema.Literal("interrupted"), ended: Instant, cause: Schema.optionalKey(orUnlisted(EndCause)) }),
]);

const Owner = Schema.Union([Schema.Struct({ account: Schema.String }), Schema.Struct({ site: Schema.String })]);

const Step = Schema.Struct({ at: Instant, action: orUnlisted(Schema.Literals(["snapshot", "navigate", "click", "type", "press", "wait"])) });

const ElementName = Schema.String.check(Schema.isPattern(/^[^\p{Cc}\p{Bidi_Control}]{1,80}$/u));

const recorded = {
  id: RecordingId,
  owner: Owner,
  website: Schema.optionalKey(CaptureSite),
  assistant: ScopeWriter,
  tasks: Schema.NonEmptyArray(Task),
  began: Instant,
  end: Ended,
  lines: Count,
  bytes: Count,
  pauses: Schema.optionalKey(Schema.Array(Pause)),
};

export const AssistantRecording = Schema.Struct({ ...recorded, last: Schema.optionalKey(Step) });

export type AssistantRecording = typeof AssistantRecording.Type;

export const OwnerRecording = Schema.Struct({ ...recorded, last: Schema.optionalKey(Schema.Struct({ ...Step.fields, name: Schema.optionalKey(ElementName) })) });

export type OwnerRecording = typeof OwnerRecording.Type;

export const CaptureListing = Schema.Struct({
  recordings: Schema.Array(OwnerRecording),
  cursor: Schema.NullOr(Schema.String),
  unread: Schema.Array(Schema.Struct({ owner: Owner, cause: Schema.Literals(["locked", "unreadable"]) })),
});

export type CaptureListing = typeof CaptureListing.Type;
