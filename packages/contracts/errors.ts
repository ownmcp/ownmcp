import { DateTime, Schema } from "effect";

const Instant = Schema.DateTimeUtcFromString;

export const NextAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("sign_in_again") }),
  Schema.Struct({ kind: Schema.Literal("correct_input") }),
  Schema.Struct({ kind: Schema.Literal("wait_until"), until: Instant }),
  Schema.Struct({ kind: Schema.Literal("repair_integration") }),
  Schema.Struct({ kind: Schema.Literal("check_outcome") }),
  Schema.Struct({ kind: Schema.Literal("ask_the_user") }),
]).pipe(Schema.toTaggedUnion("kind"));

export type NextAction = typeof NextAction.Type;

export const CatalogError = Schema.TaggedUnion({
  SignedOut: {},
  InputInvalid: { message: Schema.String },
  RateLimited: { until: Instant },
  OutsideSchedule: { opensAt: Schema.optionalKey(Instant) },
  Cooldown: { until: Instant },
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
  readonly detail?: (error: Member<C>) => string | undefined;
  readonly next: (error: Member<C>) => NextAction;
};

const signInAgain = (): NextAction => ({ kind: "sign_in_again" });
const correctInput = (): NextAction => ({ kind: "correct_input" });
const repairIntegration = (): NextAction => ({ kind: "repair_integration" });
const checkOutcome = (): NextAction => ({ kind: "check_outcome" });
const askTheUser = (): NextAction => ({ kind: "ask_the_user" });
const waitUntil = (until: DateTime.Utc): NextAction => ({ kind: "wait_until", until });

type Entries = { readonly [C in ErrorClass]: Entry<C> };

export const catalog = {
  SignedOut: { code: "signed_out", summary: "The account is signed out at the device.", next: signInAgain },
  InputInvalid: { code: "input_invalid", summary: "The input is invalid.", detail: (error) => error.message, next: correctInput },
  RateLimited: { code: "rate_limited", summary: "The call reached a limit of its action class.", next: (error) => waitUntil(error.until) },
  OutsideSchedule: {
    code: "outside_schedule",
    summary: "The call is outside the working times of its action class.",
    detail: (error) => (error.opensAt === undefined ? "No rule covers this class." : undefined),
    next: (error) => (error.opensAt === undefined ? askTheUser() : waitUntil(error.opensAt)),
  },
  Cooldown: { code: "cooldown", summary: "The site asked the device to slow down.", next: (error) => waitUntil(error.until) },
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
  SettingRefused: { code: "setting_refused", summary: "The operating system refused a setting of the desktop app.", detail: (error) => `The setting is ${error.setting}.`, next: askTheUser },
} as const satisfies Entries;

const entries: Entries = catalog;

const entryOf = <C extends ErrorClass>(error: Member<C>): Entry<C> => entries[error._tag];

const explain = <C extends ErrorClass>(error: Member<C>) => {
  const entry = entryOf(error);
  return { code: entry.code, sentences: [entry.summary, entry.detail?.(error)].filter((sentence) => sentence !== undefined), nextAction: entry.next(error) };
};

const instructions: { readonly [K in NextAction["kind"]]: (action: Extract<NextAction, { readonly kind: K }>) => string } = {
  sign_in_again: () => "Ask the user to sign in again at the device, then call again.",
  correct_input: () => "Correct the input, then call again.",
  wait_until: (action) => `Wait until ${DateTime.formatIso(action.until)}, then call again.`,
  repair_integration: () => "The integration needs a repair. Do not call it again until it is updated.",
  check_outcome: () => "Read the current state before you repeat the call.",
  ask_the_user: () => "Ask the user to act at the device, then call again.",
};

const instructionOf = <K extends NextAction["kind"]>(action: Extract<NextAction, { readonly kind: K }>): string => instructions[action.kind](action);

export type ToolResultError = Exclude<CatalogError, { readonly _tag: "DesktopAppNotRunning" }>;

export const errorMeta = "ownmcp/error";

export type ToolResult = {
  readonly isError: true;
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly _meta: {
    readonly [errorMeta]: {
      readonly class: ToolResultError["_tag"];
      readonly code: string;
      readonly nextAction: typeof NextAction.Encoded;
    };
  };
};

const encodeNextAction = Schema.encodeSync(NextAction);

export const toToolResult = (error: ToolResultError): ToolResult => {
  const { code, sentences, nextAction } = explain(error);
  return {
    isError: true,
    content: [{ type: "text", text: `${error._tag} (${code}): ${[...sentences, instructionOf(nextAction)].join(" ")}` }],
    _meta: { [errorMeta]: { class: error._tag, code, nextAction: encodeNextAction(nextAction) } },
  };
};
