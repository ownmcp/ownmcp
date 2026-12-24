import type { ToolResultError } from "@ownmcp/contracts/errors";
import { sentences, type Wording } from "@ownmcp/core/sentences";
import { DateTime } from "effect";

type Tag = ToolResultError["_tag"];

type Sentences = { readonly [T in Tag]: (error: Extract<ToolResultError, { readonly _tag: T }>, wording: Wording) => string };

const wording: Wording = {
  again: "You can ask your assistant to try again.",
  timeOf: (until) => {
    const at = DateTime.toEpochMillis(until);
    const written = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", options).format(at);
    return `${written({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" })} on ${written({ day: "numeric", month: "short" })}`;
  },
};

const assistantContinues = () => "This did not work. Your assistant has the reason and can try another way.";

const viewSentences: Sentences = {
  ...sentences,
  GrantDenied: () => 'This assistant is not allowed to do this. You can change that in OwnMCP on the "Assistants" page.',
  SignedOut: () => "Your account is signed out in OwnMCP. Sign in again in OwnMCP, because a sign-in in your own browser does not help.",
  AccountPaused: () => "Your account is paused in OwnMCP. This works again after you resume it there.",
  InputInvalid: assistantContinues,
  CapabilityNotGranted: assistantContinues,
  CursorExpired: assistantContinues,
  AccountRequired: assistantContinues,
  RecipeRemoved: assistantContinues,
  IntegrationDisabled: assistantContinues,
  ResultTooLarge: assistantContinues,
  UpstreamChanged: assistantContinues,
  OutcomeUnknown: assistantContinues,
  AttemptRejected: assistantContinues,
  DeviceOffline: assistantContinues,
  RecordingOff: assistantContinues,
  Redirected: assistantContinues,
  BridgeIncompatible: assistantContinues,
  ProviderOrderViolation: assistantContinues,
  SettingRefused: assistantContinues,
  SettingsConflict: assistantContinues,
  SettingHistoryUnavailable: assistantContinues,
  NameInUse: assistantContinues,
  InvalidConfig: assistantContinues,
  ConfigUnreadable: assistantContinues,
  ReadOnly: assistantContinues,
  NotSaved: assistantContinues,
  InstalledCommandMissing: assistantContinues,
  ClientRegistrationChanged: assistantContinues,
  ClientRegistrationBusy: assistantContinues,
  AccountIdentityMismatch: assistantContinues,
  AccountIdentityUnverified: assistantContinues,
  AccountLimitReached: assistantContinues,
  BrowserMissing: assistantContinues,
  ReceiptUnavailable: assistantContinues,
};

const written = <T extends Tag>(error: Extract<ToolResultError, { readonly _tag: T }>) => {
  const text: Sentences[T] = viewSentences[error._tag];
  return text(error, wording);
};

export const viewSentence = (error: ToolResultError) => written(error);
