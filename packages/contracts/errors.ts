import { DateTime, Record, Schema, SchemaIssue } from "effect";

const Instant = Schema.DateTimeUtcFromString;

export const Origin = Schema.Literals(["core", "integration", "provider", "caller", "unknown"]);

export type Origin = typeof Origin.Type;

export const Detail = Schema.Struct({ origin: Origin, text: Schema.String });

export type Detail = typeof Detail.Type;

export const JsonPointer = Schema.String.check(Schema.isPattern(/^(?:\/(?:[^~/]|~[01])*)*$/u)).annotate({ identifier: "JsonPointer" });

const Deadline = { until: Instant, untilOrigin: Origin };

export const NextAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("sign_in_again") }),
  Schema.Struct({ kind: Schema.Literal("correct_input") }),
  Schema.Struct({ kind: Schema.Literal("wait_until"), ...Deadline }),
  Schema.Struct({ kind: Schema.Literal("repair_integration") }),
  Schema.Struct({ kind: Schema.Literal("check_outcome") }),
  Schema.Struct({ kind: Schema.Literal("ask_the_user") }),
]).pipe(Schema.toTaggedUnion("kind"));

export type NextAction = typeof NextAction.Type;

export const CatalogError = Schema.TaggedUnion({
  SignedOut: {},
  InputInvalid: { details: Schema.NonEmptyArray(Detail), paths: Schema.optionalKey(Schema.Array(JsonPointer)) },
  RateLimited: Deadline,
  OutsideSchedule: { opensAt: Schema.optionalKey(Schema.Struct(Deadline)) },
  Cooldown: Deadline,
  OriginDenied: {},
  UpstreamChanged: {},
  OutcomeUnknown: {},
  DeviceOffline: {},
  RecordingOff: {},
  Redirected: {},
  GrantDenied: {},
  RecipeRemoved: {},
  BridgeIncompatible: {},
  ResultTooLarge: {},
  DesktopAppNotRunning: {},
  CaptureUnavailable: {},
  AccountPaused: {},
  AccountRequired: {},
  IntegrationDisabled: {},
  CapabilityNotGranted: {},
  CursorExpired: {},
  ProviderOrderViolation: {},
  SettingRefused: { setting: Schema.String },
});

export type CatalogError = typeof CatalogError.Type;

type ErrorClass = CatalogError["_tag"];

type Member<C extends ErrorClass> = Extract<CatalogError, { readonly _tag: C }>;

type Entry<C extends ErrorClass> = {
  readonly code: string;
  readonly summary: string;
  readonly details?: (error: Member<C>) => ReadonlyArray<Detail>;
  readonly next: (error: Member<C>) => NextAction;
};

const signInAgain = (): NextAction => ({ kind: "sign_in_again" });
const correctInput = (): NextAction => ({ kind: "correct_input" });
const repairIntegration = (): NextAction => ({ kind: "repair_integration" });
const checkOutcome = (): NextAction => ({ kind: "check_outcome" });
const askTheUser = (): NextAction => ({ kind: "ask_the_user" });
const waitUntil = ({ until, untilOrigin }: { readonly until: DateTime.Utc; readonly untilOrigin: Origin }): NextAction => ({ kind: "wait_until", until, untilOrigin });

type Entries = { readonly [C in ErrorClass]: Entry<C> };

export const catalog = {
  SignedOut: { code: "signed_out", summary: "The account is signed out at the device.", next: signInAgain },
  InputInvalid: { code: "input_invalid", summary: "The input is invalid.", details: (error) => error.details, next: correctInput },
  RateLimited: { code: "rate_limited", summary: "The call reached a limit of its action class.", next: waitUntil },
  OutsideSchedule: {
    code: "outside_schedule",
    summary: "The call is outside the working times of its action class.",
    details: (error) => (error.opensAt === undefined ? [{ origin: "core", text: "No rule covers this class." }] : []),
    next: (error) => (error.opensAt === undefined ? askTheUser() : waitUntil(error.opensAt)),
  },
  Cooldown: { code: "cooldown", summary: "The site asked the device to slow down.", next: waitUntil },
  OriginDenied: { code: "origin_denied", summary: "The request would reach an origin the recipe does not declare.", next: repairIntegration },
  UpstreamChanged: { code: "upstream_changed", summary: "The site changed, and the integration no longer matches it.", next: repairIntegration },
  OutcomeUnknown: { code: "outcome_unknown", summary: "No readable reply arrived, so the outcome of the call is unknown.", next: checkOutcome },
  DeviceOffline: { code: "device_offline", summary: "The device does not answer.", next: askTheUser },
  RecordingOff: { code: "recording_off", summary: "Recording is switched off for this client.", next: askTheUser },
  Redirected: { code: "redirected", summary: "The site redirected the request.", next: repairIntegration },
  GrantDenied: { code: "grant_denied", summary: "The grant of this client does not cover the call.", next: askTheUser },
  RecipeRemoved: { code: "recipe_removed", summary: "The recipe of this integration was removed.", next: repairIntegration },
  BridgeIncompatible: { code: "bridge_incompatible", summary: "The bridge of this integration is incompatible with its state.", next: repairIntegration },
  ResultTooLarge: { code: "result_too_large", summary: "The result is larger than the ceiling.", next: correctInput },
  DesktopAppNotRunning: { code: "desktop_app_not_running", summary: "The desktop app is not running.", next: askTheUser },
  CaptureUnavailable: { code: "capture_unavailable", summary: "The capture store cannot record this action.", next: askTheUser },
  AccountPaused: { code: "account_paused", summary: "The account is paused.", next: askTheUser },
  AccountRequired: { code: "account_required", summary: "More than one account fits, and the call names none.", next: correctInput },
  IntegrationDisabled: { code: "integration_disabled", summary: "The integration is disabled.", next: askTheUser },
  CapabilityNotGranted: { code: "capability_not_granted", summary: "The operation is outside the declared request set.", next: correctInput },
  CursorExpired: { code: "cursor_expired", summary: "The cursor expired.", next: correctInput },
  ProviderOrderViolation: { code: "provider_order_violation", summary: "The provider returned rows out of order.", next: repairIntegration },
  SettingRefused: { code: "setting_refused", summary: "The operating system refused a setting of the desktop app.", details: (error) => [{ origin: "core", text: `The setting is ${error.setting}.` }], next: askTheUser },
} as const satisfies Entries;

const entries: Entries = catalog;

const entryOf = <C extends ErrorClass>(error: Member<C>): Entry<C> => entries[error._tag];

const explain = <C extends ErrorClass>(error: Member<C>) => {
  const entry = entryOf(error);
  return { summary: entry.summary, details: entry.details?.(error) ?? [], nextAction: entry.next(error) };
};

const timeSources: { readonly [O in Origin]: string } = {
  core: "The engine computed this time.",
  integration: "The integration supplied this time.",
  provider: "The provider reported this time.",
  caller: "The call input set this time.",
  unknown: "The source of this time is unknown.",
};

const instructions: { readonly [K in NextAction["kind"]]: (action: Extract<NextAction, { readonly kind: K }>) => string } = {
  sign_in_again: () => "Ask the user to sign in again at the device, then call again.",
  correct_input: () => "Correct the input, then call again.",
  wait_until: (action) => `Wait until ${DateTime.formatIso(action.until)}, then call again. ${timeSources[action.untilOrigin]}`,
  repair_integration: () => "The integration needs a repair. Do not call it again until it is updated.",
  check_outcome: () => "Check the outcome of this attempt through its journal entry or receipt. Do not send the call again while its outcome is unknown.",
  ask_the_user: () => "Ask the user to act at the device, then call again.",
};

const instructionOf = <K extends NextAction["kind"]>(action: Extract<NextAction, { readonly kind: K }>): string => instructions[action.kind](action);

const detailLabels: { readonly [O in Origin]: string } = {
  core: "Engine diagnostic",
  integration: "Integration diagnostic",
  provider: "Provider diagnostic",
  caller: "Call input",
  unknown: "Unknown source",
};

const quoted = (text: string) => JSON.stringify(text).replace(/[\u0085\u2028\u2029]/gu, (separator) => `\\u${separator.charCodeAt(0).toString(16).padStart(4, "0")}`);

export type ToolResultError = Exclude<CatalogError, { readonly _tag: "DesktopAppNotRunning" }>;

type ToolResultClass = ToolResultError["_tag"];

const toolResultClasses = Record.keys(catalog).filter((errorClass): errorClass is ToolResultClass => errorClass !== "DesktopAppNotRunning");

const metaFields = <C extends ToolResultClass>(errorClass: C) => ({ class: Schema.Literal(errorClass), code: Schema.Literal(catalog[errorClass].code), nextAction: NextAction });

export const ErrorMeta = Schema.Union([
  Schema.Struct({ ...metaFields("InputInvalid"), details: Schema.Struct({ paths: Schema.Array(JsonPointer) }) }),
  ...toolResultClasses.filter((errorClass): errorClass is Exclude<ToolResultClass, "InputInvalid"> => errorClass !== "InputInvalid").map((errorClass) => Schema.Struct(metaFields(errorClass))),
]);

export const errorMeta = "ownmcp/error";

export type ToolResult = {
  readonly isError: true;
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly _meta: { readonly [errorMeta]: typeof ErrorMeta.Encoded };
};

const encodeErrorMeta = Schema.encodeSync(ErrorMeta);

export const toToolResult = (error: ToolResultError): ToolResult => {
  const { summary, details, nextAction } = explain(error);
  const code = catalog[error._tag].code;
  const lines = [`${error._tag} (${code}): ${summary}`, ...details.map(({ origin, text }) => `${detailLabels[origin]}: ${quoted(text)}`), `Engine advice: ${instructionOf(nextAction)}`];
  return {
    isError: true,
    content: [{ type: "text", text: lines.join("\n") }],
    _meta: { [errorMeta]: encodeErrorMeta(error._tag === "InputInvalid" ? { class: error._tag, code: catalog.InputInvalid.code, nextAction, details: { paths: error.paths ?? [] } } : { class: error._tag, code, nextAction }) },
  };
};

const token = (key: PropertyKey | { readonly key: PropertyKey }) => String(typeof key === "object" ? key.key : key).replaceAll("~", "~0").replaceAll("/", "~1");

export const pointerOf = (path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>) => path.map((key) => `/${token(key)}`).join("");

const located = SchemaIssue.makeFormatterStandardSchemaV1();

export const invalidInput = (error: Schema.SchemaError): Member<"InputInvalid"> => ({
  _tag: "InputInvalid",
  details: [{ origin: "core", text: error.message }],
  paths: [...new Set(located(error.issue).issues.map(({ path = [] }) => pointerOf(path)))],
});
