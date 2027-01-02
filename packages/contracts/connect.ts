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

const Words = Schema.NonEmptyString;

export const StepId = Words.check(Schema.isMaxCodePoints(64)).annotate({ identifier: "StepId" });

export type StepId = typeof StepId.Type;

export const PlaceWord = Schema.Union([Schema.Struct({ text: Words }), Schema.Struct({ name: Words })]).annotate({ identifier: "PlaceWord" });

export type PlaceWord = typeof PlaceWord.Type;

const PlaceWords = Schema.NonEmptyArray(PlaceWord);

export const PlaceStep = Schema.Union([Schema.Struct({ any: PlaceWords }), Schema.Struct({ android: PlaceWords, iphone: PlaceWords })]).annotate({ identifier: "PlaceStep" });

export type PlaceStep = typeof PlaceStep.Type;

export const StepPlace = Schema.Struct({
  device: Schema.Literals(["this_device", "other_device"]),
  destination: Schema.String,
  action: Schema.String,
  outcome: Schema.String,
  steps: Schema.optionalKey(Schema.NonEmptyArray(PlaceStep)),
}).annotate({ identifier: "StepPlace" });

export type StepPlace = typeof StepPlace.Type;

export const StepField = Schema.Struct({ name: Words, label: Schema.String, secret: Schema.Boolean }).annotate({ identifier: "StepField" });

export type StepField = typeof StepField.Type;

export const SignInStepKind = Schema.Literals(["input", "unlock", "display", "browser"]);

export type SignInStepKind = typeof SignInStepKind.Type;

const shown = { id: StepId, place: StepPlace };

const asked = { ...shown, fields: Schema.NonEmptyArray(StepField), refused: Schema.optionalKey(Schema.Literal(true)) };

export const SignInStep = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("input"), ...asked }),
  Schema.Struct({ kind: Schema.Literal("unlock"), ...asked }),
  Schema.Struct({ kind: Schema.Literal("display"), ...shown }),
  Schema.Struct({ kind: Schema.Literal("browser"), ...shown, host: Words, app: Words }),
]).annotate({ identifier: "SignInStep" });

export type SignInStep = typeof SignInStep.Type;

export const CutoffSource = Schema.Literals(["provider", "engine"]);

export type CutoffSource = typeof CutoffSource.Type;

export const StepCutoff = Schema.Struct({ at: Schema.DateTimeUtcFromString, seconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), source: CutoffSource }).annotate({ identifier: "StepCutoff" });

export type StepCutoff = typeof StepCutoff.Type;

export const ConnectPhase = Schema.Literals(["opening", "waiting", "step", "checking"]);

export type ConnectPhase = typeof ConnectPhase.Type;

const start = { form: Schema.optionalKey(Schema.Literal("start")), attempt: absent, state: absent, step: absent };

const running = { attempt: ConnectAttemptId, integration: absent, account: absent, label: absent };

export const AccountConnectRequest = Schema.Union([
  Schema.Struct({ ...start, integration: Integration, label: Schema.optionalKey(AccountLabel), account: absent }),
  Schema.Struct({ ...start, account: AccountSelector, integration: absent, label: absent }),
  Schema.Struct({ form: Schema.Literal("follow"), ...running, state: Schema.optionalKey(ConnectPhase), step: Schema.optionalKey(StepId) }),
  Schema.Struct({ form: Schema.Literals(["present", "cancel"]), ...running, state: absent, step: absent }),
  Schema.Struct({ form: Schema.Literal("present"), ...running, state: absent, step: StepId }),
]);

export type AccountConnectRequest = typeof AccountConnectRequest.Type;

const attempt = { attempt: ConnectAttemptId };

export const CancelledBy = Schema.Literals(["caller", "window", "engine", "site"]);

export type CancelledBy = typeof CancelledBy.Type;

export const ConnectFinish = Schema.Literals(["automatic", "close_window"]);

export type ConnectFinish = typeof ConnectFinish.Type;

export const AccountConnectState = Schema.Union([
  Schema.Struct({ state: Schema.Literal("opening"), ...attempt, wait: Schema.optionalKey(Schema.Literal("running_action")) }),
  Schema.Struct({ state: Schema.Literal("waiting"), ...attempt, finish: ConnectFinish, cooldown: Schema.optionalKey(Schema.Struct({ until: Schema.DateTimeUtcFromString, untilOrigin: Origin })) }),
  Schema.Struct({ state: Schema.Literal("step"), ...attempt, step: SignInStep, cutoff: StepCutoff }),
  Schema.Struct({ state: Schema.Literal("checking"), ...attempt, step: Schema.optionalKey(SignInStep) }),
  Schema.Struct({ state: Schema.Literal("connected"), ...attempt, account: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ state: Schema.Literal("cancelled"), ...attempt, by: CancelledBy }),
  Schema.Struct({ state: Schema.Literal("expired"), ...attempt, source: CutoffSource }),
  Schema.Struct({ state: Schema.Literal("refused"), ...attempt, reason: Schema.optionalKey(Schema.Literal("noKey")) }),
]);

export type AccountConnectState = typeof AccountConnectState.Type;

export const RunningConnect = Schema.Struct({ ...attempt, integration: Schema.String, site: Schema.optionalKey(Schema.String), account: Schema.optionalKey(Schema.String), state: ConnectPhase, showedCode: Schema.optionalKey(Schema.String) });

export type RunningConnect = typeof RunningConnect.Type;
