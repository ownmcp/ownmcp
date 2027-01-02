import { Schema, SchemaTransformation } from "effect";
import { Origin } from "./errors.ts";
import { isVisible, readsAsWritten } from "./shown-text.ts";

const absent = Schema.optionalKey(Schema.Never);

export const AccountSelector = Schema.String.check(Schema.isMaxCodePoints(12));

export const ConnectAttemptId = Schema.String.check(Schema.isUUID(7));

const Integration = Schema.String.check(Schema.isMaxCodePoints(64));

const ShownLabel = Schema.String.check(
  Schema.makeFilter((label) => readsAsWritten(label.trim()), { expected: "a label without control characters, marks that turn the writing direction and halves of an emoji" }),
  Schema.makeFilter(isVisible, { expected: "a label with a visible character" }),
);

export const AccountLabel = Schema.String.check(Schema.isPattern(/^\s*\S(?:[\s\S]{0,58}\S)?\s*$/u, { expected: "a label of 1 to 60 characters" })).pipe(Schema.decodeTo(ShownLabel, SchemaTransformation.trim()));

export const ConnectPhase = Schema.Literals(["opening", "waiting", "checking"]);

export type ConnectPhase = typeof ConnectPhase.Type;

const start = { form: Schema.optionalKey(Schema.Literal("start")), attempt: absent, state: absent };

const running = { attempt: ConnectAttemptId, integration: absent, account: absent, label: absent };

export const AccountConnectRequest = Schema.Union([
  Schema.Struct({ ...start, integration: Integration, label: Schema.optionalKey(AccountLabel), account: absent }),
  Schema.Struct({ ...start, account: AccountSelector, integration: absent, label: absent }),
  Schema.Struct({ form: Schema.Literal("follow"), ...running, state: Schema.optionalKey(ConnectPhase) }),
  Schema.Struct({ form: Schema.Literals(["present", "cancel"]), ...running, state: absent }),
]);

export type AccountConnectRequest = typeof AccountConnectRequest.Type;

const attempt = { attempt: ConnectAttemptId };

export const CancelledBy = Schema.Literals(["caller", "window", "engine"]);

export type CancelledBy = typeof CancelledBy.Type;

export const ConnectFinish = Schema.Literals(["automatic", "close_window"]);

export type ConnectFinish = typeof ConnectFinish.Type;

export const AccountConnectState = Schema.Union([
  Schema.Struct({ state: Schema.Literal("opening"), ...attempt, wait: Schema.optionalKey(Schema.Literal("running_action")) }),
  Schema.Struct({ state: Schema.Literal("waiting"), ...attempt, finish: ConnectFinish, cooldown: Schema.optionalKey(Schema.Struct({ until: Schema.DateTimeUtcFromString, untilOrigin: Origin })) }),
  Schema.Struct({ state: Schema.Literal("checking"), ...attempt }),
  Schema.Struct({ state: Schema.Literal("connected"), ...attempt, account: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ state: Schema.Literal("cancelled"), ...attempt, by: CancelledBy }),
]);

export type AccountConnectState = typeof AccountConnectState.Type;

export const RunningConnect = Schema.Struct({ ...attempt, integration: Schema.String, account: Schema.optionalKey(Schema.String), state: ConnectPhase });

export type RunningConnect = typeof RunningConnect.Type;
