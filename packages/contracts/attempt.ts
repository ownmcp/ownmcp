import { Schema } from "effect";
import { NamedRegistration, Principal } from "./grant.ts";

export const IntentId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u));

export const AttemptId = IntentId;

export const AttemptExecutor = Schema.Literals(["companion", "desktop"]);

export type AttemptExecutor = typeof AttemptExecutor.Type;

const absent = Schema.optionalKey(Schema.Never);

export const AttemptRequest = Schema.Union([
  Schema.Struct({ tool: Schema.String, account: Schema.String, intentId: IntentId, attemptId: absent }),
  Schema.Struct({ attemptId: AttemptId, tool: absent, account: absent, intentId: absent }),
]);

export type AttemptRequest = typeof AttemptRequest.Type;

const Retry = Schema.Literals(["as_is", "never"]);

const Pending = Schema.Struct({ state: Schema.Literal("pending") });
const NotSent = Schema.Struct({ state: Schema.Literal("not_sent"), retry: Retry });
const MaybeCommitted = Schema.Struct({ state: Schema.Literal("maybe_committed"), retry: Schema.Literal("check_first") });
const Committed = Schema.Struct({ state: Schema.Literal("committed"), receipt: Schema.String, value: Schema.Json, continuation: Schema.Json });
const Rejected = Schema.Struct({ state: Schema.Literal("rejected"), retry: Retry });

export const AttemptRecord = Schema.Union([Pending, NotSent, MaybeCommitted, Committed, Rejected]);

export type AttemptRecord = typeof AttemptRecord.Type;

export const AttemptWriter = Schema.Union([Schema.Struct({ entry: Schema.Literal("owner") }), Principal]);

export type AttemptWriter = typeof AttemptWriter.Type;

export const ScopeWriter = Schema.Union([...AttemptWriter.members, Schema.Struct({ entry: Schema.Literal("unknown") })]);

export type ScopeWriter = typeof ScopeWriter.Type;

const written = { principal: AttemptWriter };

const settled = { ...written, settledAt: Schema.DateTimeUtcFromString };

const sent = { executor: Schema.optionalKey(AttemptExecutor) };

export const WriteState = Schema.Literals(["pending", "not_sent", "maybe_committed", "committed", "rejected"]);

export const WriteList = Schema.Struct({
  account: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  cursor: Schema.optionalKey(Schema.String),
});

export type WriteList = typeof WriteList.Type;

export const ListedWrite = Schema.Struct({
  attemptId: AttemptId,
  tool: Schema.NullOr(Schema.String),
  account: Schema.String,
  integration: Schema.NullOr(Schema.String),
  by: ScopeWriter,
  at: Schema.DateTimeUtcFromString,
  settledAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  state: WriteState,
});

export type ListedWrite = typeof ListedWrite.Type;

export const JournalStart = Schema.Struct({ journalSince: Schema.optionalKey(Schema.DateTimeUtcFromString) });

export type JournalStart = typeof JournalStart.Type;

export const WritePage = Schema.Struct({ writes: Schema.Array(ListedWrite), cursor: Schema.NullOr(Schema.String), registrations: Schema.optionalKey(Schema.Array(NamedRegistration)), ...JournalStart.fields });

export type WritePage = typeof WritePage.Type;

export const AttemptState = Schema.Union([
  Schema.Struct({ ...Pending.fields, attemptId: AttemptId, ...written, ...sent }),
  Schema.Struct({ ...NotSent.fields, ...settled }),
  Schema.Struct({ ...MaybeCommitted.fields, attemptId: AttemptId, until: Schema.DateTimeUtcFromString, ...settled, ...sent }),
  Schema.Struct({ ...Committed.fields, ...settled, ...sent, valueTooLarge: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.Struct({ ...Rejected.fields, ...settled, ...sent }),
  Schema.Struct({ state: Schema.Literal("absent"), ...JournalStart.fields }),
]);

export type AttemptState = typeof AttemptState.Type;
