import { Schema } from "effect";

export const IntentId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u));

export const AttemptId = IntentId;

const absent = Schema.optionalKey(Schema.Never);

export const AttemptRequest = Schema.Union([
  Schema.Struct({ tool: Schema.String, account: Schema.String, intentId: IntentId, attemptId: absent }),
  Schema.Struct({ attemptId: AttemptId, tool: absent, account: absent, intentId: absent }),
]);

export type AttemptRequest = typeof AttemptRequest.Type;

const Retry = Schema.Literals(["as_is", "never"]);

export const AttemptState = Schema.Union([
  Schema.Struct({ state: Schema.Literal("pending") }),
  Schema.Struct({ state: Schema.Literal("not_sent"), retry: Retry }),
  Schema.Struct({ state: Schema.Literal("maybe_committed"), retry: Schema.Literal("check_first") }),
  Schema.Struct({ state: Schema.Literal("committed"), receipt: Schema.String, value: Schema.Json, continuation: Schema.Json }),
  Schema.Struct({ state: Schema.Literal("rejected"), retry: Retry }),
  Schema.Struct({ state: Schema.Literal("absent") }),
]);

export type AttemptState = typeof AttemptState.Type;
