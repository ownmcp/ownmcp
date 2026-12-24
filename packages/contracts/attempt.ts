import { Schema } from "effect";
import { Principal } from "./grant.ts";

export const IntentId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u));

export const AttemptId = IntentId;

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

const written = { principal: AttemptWriter };

const settled = { ...written, settledAt: Schema.DateTimeUtcFromString };

export const JournalStart = Schema.Struct({ journalSince: Schema.optionalKey(Schema.DateTimeUtcFromString) });

export type JournalStart = typeof JournalStart.Type;

export const AttemptState = Schema.Union([
  Schema.Struct({ ...Pending.fields, ...written }),
  Schema.Struct({ ...NotSent.fields, ...settled }),
  Schema.Struct({ ...MaybeCommitted.fields, ...settled }),
  Schema.Struct({ ...Committed.fields, ...settled, valueTooLarge: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.Struct({ ...Rejected.fields, ...settled }),
  Schema.Struct({ state: Schema.Literal("absent"), ...JournalStart.fields }),
]);

export type AttemptState = typeof AttemptState.Type;
