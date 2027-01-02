import { languageName, type ToolResultError } from "@ownmcp.dev/contracts/errors";
import { sentences, type Wording } from "@ownmcp.dev/core/sentences";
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

const assistantKnows = () => "OwnMCP has no result to show here. Your assistant has the reason, so ask it what to do next.";

const viewSentences: Sentences = {
  ...sentences,
  GrantDenied: () => 'OwnMCP refused this. Either this assistant is not allowed to do it, or the account is no longer on this device. Check the pages "Assistants" and "Integrations" in OwnMCP.',
  SignedOut: () => "Your account is signed out in OwnMCP. Sign in again in OwnMCP, because a sign-in in your own browser does not help.",
  AccountPaused: () => "Your account is paused in OwnMCP. This works again after you resume it there.",
  AccountDisconnected: () => "Your account is disconnected in OwnMCP. Connect it again there.",
  AccountCheckpoint: () => "The site wants a security check for your account. Sign in again in OwnMCP, because a sign-in in your own browser does not help.",
  DeviceBusy: (_, { again }) => `OwnMCP is still busy with earlier requests for your account. ${again}`,
  LanguageUnsupported: ({ language }, { again }) => `This tool works only while the site shows your account in ${languageName(language)}. Change the language in your settings on the site. ${again}`,
  InputInvalid: assistantKnows,
  NotFound: assistantKnows,
  CursorExpired: assistantKnows,
  AccountRequired: assistantKnows,
  RecipeRemoved: assistantKnows,
  ResultTooLarge: assistantKnows,
  RequestTooLarge: assistantKnows,
  UpstreamChanged: assistantKnows,
  OutcomeUnknown: assistantKnows,
  AnswerUnreadable: assistantKnows,
  AttemptRejected: assistantKnows,
  CallerLeft: assistantKnows,
  AttemptOpen: assistantKnows,
  AttemptHeld: assistantKnows,
  RecipientMismatch: assistantKnows,
  Redirected: assistantKnows,
  SettingRefused: assistantKnows,
  SettingsConflict: assistantKnows,
  SettingHistoryUnavailable: assistantKnows,
  NameInUse: assistantKnows,
  InvalidConfig: assistantKnows,
  ConfigUnreadable: assistantKnows,
  ReadOnly: assistantKnows,
  NotSaved: assistantKnows,
  InstalledCommandMissing: assistantKnows,
  InstalledCommandFailed: assistantKnows,
  ClientRegistrationChanged: assistantKnows,
  ConnectionEnded: assistantKnows,
  ClientRegistrationBusy: assistantKnows,
  AccountIdentityMismatch: assistantKnows,
  AccountIdentityUnverified: assistantKnows,
  AccountLimitReached: assistantKnows,
  BrowserMissing: assistantKnows,
  IntegrationUnavailable: assistantKnows,
  ReceiptUnavailable: assistantKnows,
  EventHistoryExpired: assistantKnows,
  EventRangeUnavailable: assistantKnows,
  AssistantOutdated: () => "This assistant's connection to OwnMCP is not up to date, so it gets no stored data. Nothing was changed. Quit the assistant and open it again.",
};

const written = <T extends Tag>(error: Extract<ToolResultError, { readonly _tag: T }>) => {
  const text: Sentences[T] = viewSentences[error._tag];
  return text(error, wording);
};

export const viewSentence = (error: ToolResultError) => written(error);
