import { DateTime, Option, Record, Schema, SchemaIssue } from "effect";
import { Gap, LogGeneration, Position } from "./feed.ts";
import { ClosedProfile } from "./profile.ts";

const roundTrips = (text: string) => Option.exists(DateTime.make(text), (at) => DateTime.formatIso(at) === text);

const Instant = Schema.String.check(Schema.makeFilter(roundTrips, { expected: "an instant in UTC as YYYY-MM-DDTHH:mm:ss.sssZ" })).pipe(Schema.decodeTo(Schema.DateTimeUtcFromString));

export const Origin = Schema.Literals(["core", "integration", "provider", "caller", "unknown"]);

export type Origin = typeof Origin.Type;

export const Detail = Schema.Struct({ origin: Origin, text: Schema.String });

export type Detail = typeof Detail.Type;

export const JsonPointer = Schema.String.check(Schema.isPattern(/^(?:\/(?:[^~/]|~[01])*)*$/u)).annotate({ identifier: "JsonPointer" });

const Deadline = { until: Instant, untilOrigin: Origin };

export const SettingsRead = Schema.Literals(["schedule show", "limit show", "client access"]);

export type SettingsRead = typeof SettingsRead.Type;

export const InputInvalidReason = Schema.Literals(["intentConflict", "accountDeleting", "dataDeleting"]);

export type InputInvalidReason = typeof InputInvalidReason.Type;

export const SessionUnavailableReason = Schema.Literal("chromeSilent");

export type SessionUnavailableReason = typeof SessionUnavailableReason.Type;

export const HeldReason = Schema.Literals(["underway", "sent"]);

export type HeldReason = typeof HeldReason.Type;

const ReadCurrent = { read: SettingsRead };

export const StoreName = Schema.Literals(["journal", "settings", "accounts", "account_list", "registrations"]);

export type StoreName = typeof StoreName.Type;

const Unpaused = { accountRuns: Schema.optionalKey(Schema.Literal(true)) };

export const NextAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("sign_in_again") }),
  Schema.Struct({ kind: Schema.Literal("correct_input") }),
  Schema.Struct({ kind: Schema.Literal("wait_until"), ...Deadline }),
  Schema.Struct({ kind: Schema.Literal("repair_integration") }),
  Schema.Struct({ kind: Schema.Literal("check_outcome") }),
  Schema.Struct({ kind: Schema.Literal("call_again") }),
  Schema.Struct({ kind: Schema.Literal("ask_the_user") }),
  Schema.Struct({ kind: Schema.Literal("ask_before_new_attempt"), after: Schema.optionalKey(Instant) }),
  Schema.Struct({ kind: Schema.Literal("unlock_keyring") }),
  Schema.Struct({ kind: Schema.Literal("read_current_settings"), ...ReadCurrent }),
]).pipe(Schema.toTaggedUnion("kind"));

export type NextAction = typeof NextAction.Type;

const HistoryRestart = { restartFrom: Position };

const SourceGap = { reason: Schema.Literal("source_gap"), gap: Gap };

const LogRetired = { reason: Schema.Literal("log_retired"), logGeneration: LogGeneration };

export const CatalogError = Schema.Union([
  Schema.TaggedStruct("RateLimited", Deadline),
  Schema.TaggedStruct("RateLimited", { reason: Schema.Literals(["shareExpired", "requestAllowance"]) }),
  Schema.TaggedStruct("OutsideSchedule", { opensAt: Schema.Struct(Deadline) }),
  Schema.TaggedStruct("OutsideSchedule", { reason: Schema.Literals(["noRule", "noJointOpening"]) }),
  Schema.TaggedStruct("EventRangeUnavailable", SourceGap),
  Schema.TaggedStruct("EventRangeUnavailable", LogRetired),
  Schema.TaggedUnion({
    SignedOut: { account: Schema.optionalKey(Schema.String) },
    InputInvalid: { details: Schema.NonEmptyArray(Detail), paths: Schema.optionalKey(Schema.Array(JsonPointer)), profile: Schema.optionalKey(ClosedProfile), alsoEnds: Schema.optionalKey(Schema.Array(Schema.String)), read: Schema.optionalKey(SettingsRead), reason: Schema.optionalKey(InputInvalidReason) },
    Cooldown: { ...Deadline, attempted: Schema.optionalKey(Schema.Literal(true)) },
    DeviceBusy: Deadline,
    OriginDenied: {},
    UpstreamChanged: { derived: Schema.optionalKey(Schema.String), page: Schema.optionalKey(Schema.Literals(["several", "draft"])) },
    OutcomeUnknown: {},
    AnswerUnreadable: {},
    EngineStopped: {},
    AttemptRejected: {},
    AttemptOpen: { attempt: Schema.String, until: Schema.optionalKey(Instant), look: Schema.optionalKey(Schema.Struct({ tool: Schema.optionalKey(Schema.String) })) },
    AttemptHeld: { attempt: Schema.String, reason: HeldReason, at: Schema.optionalKey(Instant), until: Schema.optionalKey(Instant), another: Schema.optionalKey(Schema.Literal(true)) },
    RecipientMismatch: {},
    Redirected: {},
    GrantDenied: {},
    RecipeRemoved: {},
    IntegrationUnavailable: { reason: Schema.Literals(["not_loaded", "app_outdated", "not_saved"]) },
    ResultTooLarge: {},
    RequestTooLarge: {},
    LanguageUnsupported: { language: Schema.String.check(Schema.isPattern(/^[a-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/u)) },
    DesktopAppNotRunning: {},
    InstallationUnavailable: {},
    AssistantDisconnected: {},
    AssistantOutdated: {},
    AccountPaused: {},
    AccountDisconnected: { accounts: Schema.NonEmptyArray(Schema.String) },
    AccountRequired: { choices: Schema.optionalKey(Schema.Array(Schema.String)) },
    CursorExpired: {},
    SettingRefused: { setting: Schema.String },
    StorageFull: { store: Schema.String, limit: Schema.Literals(["volume", "quota", "pageCeiling", "cannotGrow"]), ...Unpaused },
    StoreLocked: { keyringLocked: Schema.optionalKey(Schema.Literal(true)) },
    StoreMissing: { store: StoreName },
    NetworkUnavailable: {},
    SettingsConflict: ReadCurrent,
    SettingHistoryUnavailable: ReadCurrent,
    SessionChanged: {},
    SessionUnavailable: { signIn: Schema.optionalKey(Schema.Literal(true)), reason: Schema.optionalKey(SessionUnavailableReason) },
    UnicodeUnavailable: {},
    CarrierUnavailable: {},
    StoreRefused: { reason: Schema.optionalKey(Schema.Literals(["key_missing", "key_malformed", "unreadable", "newer_version", "installation_unreadable"])), ...Unpaused },
    AccountCheckpoint: { account: Schema.optionalKey(Schema.String) },
    RequestDenied: {},
    NotFound: {},
    NameInUse: {},
    InvalidConfig: { reason: Schema.Literals(["malformed", "duplicate_key", "unsupported_syntax"]) },
    ConfigUnreadable: {},
    ReadOnly: {},
    NotSaved: Unpaused,
    InstalledCommandMissing: {},
    InstalledCommandFailed: {},
    ClientRegistrationChanged: { receipt: Schema.optionalKey(Schema.String) },
    ClientRegistrationBusy: { operation: Schema.String },
    ConnectionEnded: {},
    AccountIdentityMismatch: {},
    AccountIdentityUnverified: {},
    AccountLimitReached: {},
    BrowserMissing: { reason: Schema.Literals(["absent", "version", "channel"]) },
    ReceiptUnavailable: {},
    EventHistoryExpired: HistoryRestart,
  }),
]);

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
const callAgain = (): NextAction => ({ kind: "call_again" });
const askTheUser = (): NextAction => ({ kind: "ask_the_user" });
const waitUntil = ({ until, untilOrigin }: { readonly until: DateTime.Utc; readonly untilOrigin: Origin }): NextAction => ({ kind: "wait_until", until, untilOrigin });
const readCurrentSettings = ({ read }: { readonly read: SettingsRead }): NextAction => ({ kind: "read_current_settings", read });

const engineText = (text: string): ReadonlyArray<Detail> => [{ origin: "core", text }];

export const languageName = (tag: string) => {
  const [base = tag, ...region] = tag.split("-");
  const name = new Intl.DisplayNames(["en"], { type: "language" }).of(base) ?? base;
  return region.length === 0 ? name : `${name} (${tag})`;
};

export const accountLink = (selector: string) => `ownmcp://accounts/${encodeURIComponent(selector)}`;

const onlyAtTheDevice = ({ account }: { readonly account?: string }) => [
  ...engineText("Only a new sign-in by the user in OwnMCP on the device ends this. Until then, a new try ends the same way. Stored messages stay readable."),
  ...(account === undefined ? [] : engineText(`This link opens the account in the OwnMCP app on the device: ${accountLink(account)}`)),
];

const reasons = {
  shareExpired: "Share expired.",
  requestAllowance: "The action needs more requests per call than its binding allows.",
  noRule: "No rule covers this class.",
  noJointOpening: "The required classes have no joint opening.",
} as const;

const storageLimits: { readonly [L in Member<"StorageFull">["limit"]]: (store: string) => string } = {
  volume: (store) => `The volume that holds ${store} has no free space. Free space on that volume; storage show lists the bytes of each store.`,
  quota: (store) => `The disk quota that covers ${store} is reached. Free space under that quota or raise it; storage show lists the bytes of each store.`,
  pageCeiling: (store) => `${store} reached its configured page ceiling, and its volume may still have space. The store cannot grow past that ceiling; storage show lists its reusable bytes.`,
  cannotGrow: (store) => `${store} could not grow. Free space at its destination; storage show lists the space of each destination.`,
};

const storeReasons: { readonly [R in NonNullable<Member<"StoreRefused">["reason"]>]: string } = {
  key_missing: "The key of this store is no longer on this device. Nothing was deleted, and a new try does not help.",
  key_malformed: "The key that this device keeps for this store is not a key of OwnMCP. Nothing was changed, and a new try does not help.",
  unreadable: "The file of this store is damaged, or its key does not fit. Nothing was deleted, and a new try does not help.",
  newer_version: "A newer version of OwnMCP made this store. Nothing was changed. Update OwnMCP, then try again.",
  installation_unreadable: "The file named installation in OwnMCP's data folder cannot be read. Check that your user is allowed to read the file. If the file is damaged, you can delete it without losing your accounts or data, then connect your assistants again with ownmcp client connect.",
};

const missingFiles: { readonly [S in StoreName]: string } = {
  journal: "The file storage/dispatch.sqlite is missing. OwnMCP records there what it sent, so without it OwnMCP cannot say whether an earlier message was sent.",
  settings: "The file storage/settings.sqlite is missing. OwnMCP keeps the limits and active times of the accounts there.",
  accounts: "The file fence/fence.db is missing. OwnMCP keeps there which sign-in and which stored data belong to each account.",
  account_list: "The file accounts.sqlite is missing. OwnMCP keeps there which accounts are on this device.",
  registrations: "The file storage/registrations.sqlite is missing. OwnMCP keeps there which assistants signed in over the private network and what each of them may do.",
};

const unpaused = ({ accountRuns }: { readonly accountRuns?: true }) => (accountRuns === undefined ? [] : engineText("The account is not paused, so assistants can still use it."));

const configReasons: { readonly [R in Member<"InvalidConfig">["reason"]]: string } = {
  malformed: "The file is malformed.",
  duplicate_key: "The file names one key twice.",
  unsupported_syntax: "The file uses syntax that ownmcp does not edit, such as comments or trailing commas in JSON.",
};

const pageReasons: { readonly [P in NonNullable<Member<"UpstreamChanged">["page"]>]: string } = {
  several: "Two buttons on the page fit the one that submits the form. Nothing was sent.",
  draft: "Nothing was sent, but the site may have kept a draft. Ask the person to look for it on the site.",
};

const browserReasons: { readonly [R in Member<"BrowserMissing">["reason"]]: string } = {
  absent: "No Google Chrome that ownmcp can use is on this device.",
  version: "The installed Google Chrome is too old.",
  channel: "Google Chrome is here as a Beta, Dev or Canary version only, or its stable version is unusable.",
};

const integrationReasons: { readonly [R in Member<"IntegrationUnavailable">["reason"]]: string } = {
  not_loaded: "OwnMCP could not load it. The user can check the device's internet connection.",
  app_outdated: "It needs a newer version of OwnMCP. The user can update the app.",
  not_saved: "OwnMCP could not save it. The user can check that the disk has free space.",
};

const heldText = ({ attempt, reason, at, another }: Member<"AttemptHeld">) => {
  const owner = another === true ? " of another assistant" : "";
  const time = at === undefined ? "" : ` at ${DateTime.formatIso(at)}`;
  if (reason === "underway") return `Attempt ${attempt}${owner} went out less than a minute ago, and its result is still open.`;
  return `Attempt ${attempt}${owner} sent the same content${time}. Ask the person whether it goes out once more; after a yes, call again with repeatOf ${attempt}.`;
};

type Entries = { readonly [C in ErrorClass]: Entry<C> };

export const catalog = {
  SignedOut: { code: "signed_out", summary: "The account is signed out at the device.", details: onlyAtTheDevice, next: signInAgain },
  InputInvalid: {
    code: "input_invalid",
    summary: "The input is invalid.",
    details: (error) => [...error.details, ...(error.read === undefined ? [] : engineText(`${error.read} returns the current revision.`))],
    next: correctInput,
  },
  RateLimited: {
    code: "rate_limited",
    summary: "The call reached a limit of its action class.",
    details: (error) => ("reason" in error ? engineText(reasons[error.reason]) : []),
    next: (error) => ("reason" in error ? askTheUser() : waitUntil(error)),
  },
  OutsideSchedule: {
    code: "outside_schedule",
    summary: "The call is outside the active times of its action class.",
    details: (error) => ("reason" in error ? engineText(reasons[error.reason]) : []),
    next: (error) => ("reason" in error ? askTheUser() : waitUntil(error.opensAt)),
  },
  Cooldown: {
    code: "cooldown",
    summary: "The site asked the device to slow down.",
    next: ({ attempted, until, untilOrigin }) => (attempted === true ? { kind: "ask_before_new_attempt", after: until } : waitUntil({ until, untilOrigin })),
  },
  DeviceBusy: { code: "device_busy", summary: "Too many calls of this account are waiting on the device. This one was not sent and used no limit.", next: waitUntil },
  OriginDenied: { code: "origin_denied", summary: "The request would reach an origin the recipe does not declare.", next: repairIntegration },
  UpstreamChanged: {
    code: "upstream_changed",
    summary: "The site changed, and the integration no longer matches it.",
    details: ({ derived, page }): ReadonlyArray<Detail> => [...(derived === undefined ? [] : engineText(`The page cannot read the value behind ${derived}.`)), ...(page === undefined ? [] : engineText(pageReasons[page]))],
    next: ({ page }): NextAction => (page === "draft" ? askTheUser() : repairIntegration()),
  },
  OutcomeUnknown: { code: "outcome_unknown", summary: "The call may have taken effect, but its result is not available.", next: checkOutcome },
  AnswerUnreadable: { code: "answer_unreadable", summary: "This copy of OwnMCP cannot read the engine's answer. This was a read, so nothing was changed. It can happen when OwnMCP was updated while it was open. Quit OwnMCP and open it again.", next: askTheUser },
  EngineStopped: { code: "engine_stopped", summary: "OwnMCP stopped or restarted before it answered. This call only reads, so it changed nothing and a new try is safe.", next: callAgain },
  AttemptRejected: {
    code: "attempt_rejected",
    summary: "The first attempt was refused. This intent id never sends again.",
    next: () => ({ kind: "ask_before_new_attempt" }),
  },
  AttemptOpen: {
    code: "attempt_open",
    summary: "An earlier attempt at this write is still open.",
    details: ({ attempt, look, until }) =>
      engineText(
        `Attempt ${attempt} may have reached the site. Nothing was sent now. ${look === undefined ? "" : `${look.tool === undefined ? "Look on the site" : `Look for it with ${look.tool}`} and tell the person whether it is there. `}Ask the person before you send it again; after a yes${until === undefined ? "" : ` and not before ${DateTime.formatIso(until)}`}, call again with a new intentId and without repeatOf.`,
      ),
    next: ({ until }) => ({ kind: "ask_before_new_attempt", ...(until === undefined ? {} : { after: until }) }),
  },
  AttemptHeld: {
    code: "attempt_held",
    summary: "An earlier attempt has the same content, so nothing was sent now.",
    details: (error) => engineText(heldText(error)),
    next: ({ reason, until }) => (reason === "underway" && until !== undefined ? waitUntil({ until, untilOrigin: "core" }) : askTheUser()),
  },
  RecipientMismatch: {
    code: "recipient_mismatch",
    summary: "The name or title does not belong to this id on the site, so nothing was sent or changed. Read it again and take both from the same result.",
    next: correctInput,
  },
  Redirected: { code: "redirected", summary: "The site redirected the request.", next: repairIntegration },
  GrantDenied: { code: "grant_denied", summary: "OwnMCP refused this call: the account or tool does not exist on this device, or the user has not allowed it for you. In the OwnMCP app, the Accounts page adds an account, and the page of this assistant under Assistants allows it.", next: askTheUser },
  RecipeRemoved: { code: "recipe_removed", summary: "The recipe of this integration was removed.", next: repairIntegration },
  IntegrationUnavailable: {
    code: "integration_unavailable",
    summary: "This integration is not on this device yet.",
    details: ({ reason }) => engineText(integrationReasons[reason]),
    next: ({ reason }) => (reason === "not_loaded" ? callAgain() : askTheUser()),
  },
  ResultTooLarge: { code: "result_too_large", summary: "The result is larger than the ceiling.", next: correctInput },
  RequestTooLarge: { code: "request_too_large", summary: "The request is larger than OwnMCP can send to the site. This request was not sent. A write with corrected input needs a new intentId.", next: correctInput },
  LanguageUnsupported: {
    code: "language_unsupported",
    summary: "The site shows its pages to this account in a language that this tool does not work in. Nothing was changed.",
    details: ({ language }) => engineText(`The tool needs the language ${languageName(language)}. The user can set it in the account's settings on the site.`),
    next: askTheUser,
  },
  DesktopAppNotRunning: { code: "desktop_app_not_running", summary: "OwnMCP does not answer. Open the app. If it is open, choose Restart engine in its settings.", next: askTheUser },
  InstallationUnavailable: {
    code: "installation_unavailable",
    summary: "This assistant is set up for another installation of OwnMCP. Run `ownmcp client connect` for it and change its entry as shown.",
    next: askTheUser,
  },
  AssistantDisconnected: {
    code: "assistant_disconnected",
    summary: "The user disconnected this assistant from OwnMCP on purpose. This is no fault, so do not try again. Only the user can connect it again, in the OwnMCP app under Assistants.",
    next: askTheUser,
  },
  AssistantOutdated: { code: "assistant_outdated", summary: "This assistant's connection to OwnMCP is not up to date, so it gets no stored data. Nothing was changed. Quit the assistant and open it again.", next: askTheUser },
  AccountPaused: { code: "account_paused", summary: "The account is paused.", next: askTheUser },
  AccountDisconnected: {
    code: "account_disconnected",
    summary: "The account is disconnected, so no tool runs on it.",
    details: ({ accounts }) => engineText(accounts.length === 1 ? `The disconnected account is ${accounts[0]}.` : `The disconnected accounts are ${accounts.join(", ")}.`),
    next: askTheUser,
  },
  AccountRequired: {
    code: "account_required",
    summary: "More than one account fits, and the call names none.",
    details: (error) => (error.choices === undefined ? [] : engineText(`The accounts that fit are ${error.choices.join(", ")}.`)),
    next: correctInput,
  },
  CursorExpired: { code: "cursor_expired", summary: "The cursor expired.", next: correctInput },
  SettingRefused: { code: "setting_refused", summary: "The operating system refused a setting of the desktop app.", details: (error) => [{ origin: "core", text: `The setting is ${error.setting}.` }], next: askTheUser },
  StorageFull: { code: "storage_full", summary: "A store could not grow to hold this change.", details: (error) => [...engineText(storageLimits[error.limit](error.store)), ...unpaused(error)], next: askTheUser },
  StoreLocked: {
    code: "store_locked",
    summary: "A store this call needs is locked.",
    details: ({ keyringLocked }): ReadonlyArray<Detail> => (keyringLocked === true ? engineText("Your device's keychain or keyring is locked, so unlock it first.") : []),
    next: ({ keyringLocked }): NextAction => (keyringLocked === true ? { kind: "unlock_keyring" } : askTheUser()),
  },
  StoreMissing: { code: "store_missing", summary: "A file of OwnMCP that this call needs is missing on this device.", details: ({ store }) => engineText(missingFiles[store]), next: askTheUser },
  NetworkUnavailable: { code: "network_unavailable", summary: "The site gave no answer, and the call had no effect. The user can check the device's internet connection or the site.", next: callAgain },
  SettingsConflict: { code: "settings_conflict", summary: "The edit names a revision that is no longer current or belongs to another target.", next: readCurrentSettings },
  SettingHistoryUnavailable: { code: "setting_history_unavailable", summary: "No earlier value of this setting is kept for the restore.", next: readCurrentSettings },
  SessionChanged: { code: "session_changed", summary: "The browser session no longer matches this call.", next: askTheUser },
  SessionUnavailable: {
    code: "session_unavailable",
    summary: "No browser session of this account can be reached.",
    details: ({ reason }): ReadonlyArray<Detail> => (reason === undefined ? [] : engineText("Google Chrome did not answer, so OwnMCP could not reach the site with this account.")),
    next: ({ signIn, reason }): NextAction => {
      if (signIn === true) return signInAgain();
      return reason === undefined ? askTheUser() : callAgain();
    },
  },
  UnicodeUnavailable: { code: "unicode_unavailable", summary: "The text library of ownmcp is missing or unusable. Reinstall or update ownmcp.", next: askTheUser },
  CarrierUnavailable: { code: "carrier_unavailable", summary: "The storage library of ownmcp is missing or unusable. Reinstall or update ownmcp.", next: askTheUser },
  StoreRefused: {
    code: "store_refused",
    summary: "OwnMCP cannot open a local store.",
    details: (error) => [...engineText(error.reason === undefined ? "The store does not fit this version of ownmcp." : storeReasons[error.reason]), ...unpaused(error)],
    next: askTheUser,
  },
  AccountCheckpoint: { code: "account_checkpoint", summary: "The site holds the account at a security check that the user passes at the device.", details: onlyAtTheDevice, next: askTheUser },
  RequestDenied: { code: "request_denied", summary: "The site denied the request.", next: askTheUser },
  NotFound: { code: "not_found", summary: "The site has no page for this input.", next: correctInput },
  NameInUse: { code: "name_in_use", summary: "Another entry already uses the name ownmcp in the configuration of this program, and it stays as it is.", next: askTheUser },
  InvalidConfig: { code: "invalid_config", summary: "The configuration file of this program cannot be read as its format, so ownmcp leaves it untouched.", details: (error) => engineText(configReasons[error.reason]), next: askTheUser },
  ConfigUnreadable: { code: "config_unreadable", summary: "The configuration file of this program cannot be read.", next: askTheUser },
  ReadOnly: { code: "read_only", summary: "The folder of this program's configuration file refuses new files.", next: askTheUser },
  NotSaved: { code: "not_saved", summary: "Your device did not let OwnMCP save this, so nothing changed. Check if another program, such as a virus scanner, has OwnMCP's files open.", details: unpaused, next: callAgain },
  InstalledCommandMissing: { code: "installed_command_missing", summary: "This engine runs outside an installed copy, so no client entry can name its command.", next: askTheUser },
  InstalledCommandFailed: { code: "installed_command_failed", summary: "OwnMCP did not answer its own test, so the settings of this program stay as they are. Quit OwnMCP and open it again. If this error stays, install OwnMCP again.", next: askTheUser },
  ClientRegistrationChanged: {
    code: "client_registration_changed",
    summary: "The entry named ownmcp in the settings of this program is not the one that OwnMCP wrote, so OwnMCP leaves it as it is and runs nothing from it.",
    details: (error) => (error.receipt === undefined ? [] : engineText(`The receipt is ${error.receipt}.`)),
    next: askTheUser,
  },
  ClientRegistrationBusy: {
    code: "client_registration_busy",
    summary: "Another operation of this engine holds this registration.",
    details: (error) => engineText(`The operation is ${error.operation}.`),
    next: checkOutcome,
  },
  ConnectionEnded: { code: "connection_ended", summary: "This assistant was disconnected while OwnMCP connected it, so it stays disconnected. Connect it again if you want it back.", next: askTheUser },
  AccountIdentityMismatch: { code: "account_mismatch", summary: "Another person signed in during the repair of this account, and that sign-in is removed.", next: askTheUser },
  AccountIdentityUnverified: { code: "identity_unverified", summary: "OwnMCP could not match this sign-in to an account, so it connected none.", next: askTheUser },
  AccountLimitReached: { code: "account_limit_reached", summary: "This version connects one account per site, and one is connected.", next: askTheUser },
  BrowserMissing: { code: "browser_missing", summary: "No usable Google Chrome is on this device.", details: (error) => engineText(browserReasons[error.reason]), next: askTheUser },
  ReceiptUnavailable: { code: "receipt_unavailable", summary: "No sign-in of this id is running, and its result is no longer kept.", next: askTheUser },
  EventHistoryExpired: {
    code: "event_history_expired",
    summary: "This position no longer works, because what you may read here changed or the kept history does not reach it. Take a new snapshot of this account, then read the events from the position of that snapshot.",
    next: correctInput,
  },
  EventRangeUnavailable: {
    code: "event_range_unavailable",
    summary: "OwnMCP does not hold the events right after this position. Take a new snapshot of this account, then read the events from the position of that snapshot.",
    next: correctInput,
  },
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
  call_again: () => "Call again once without asking the user first, and after a second failure stop and ask the user.",
  ask_the_user: () => "Ask the user to act at the device, then call again.",
  ask_before_new_attempt: ({ after }) =>
    after === undefined
      ? "Ask the user. Call again only if they clearly want a new attempt, with a new intent id."
      : `Wait until ${DateTime.formatIso(after)}. Then check whether the change is already on the site. Call again only if the change is missing and the user clearly agrees, with a new intent id.`,
  unlock_keyring: () => "Ask the user to unlock the keychain or keyring on the device, then call again, no restart.",
  read_current_settings: (action) => `Read the current settings through ${action.read}, then edit from the revision it returns.`,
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

export const reasonsOf = (error: CatalogError): ReadonlyArray<string> => explain(error).details.map(({ origin, text }) => (origin === "core" ? text : quoted(text)));

export const toRefusal = (error: CatalogError) => {
  const { summary, nextAction } = explain(error);
  const { code } = catalog[error._tag];
  return { message: [`${error._tag} (${code}): ${summary}`, ...reasonsOf(error)].join(" "), data: { code, nextAction } };
};

const outsideToolResults = ["DesktopAppNotRunning", "InstallationUnavailable", "AssistantDisconnected"] as const;

type OutsideToolResults = (typeof outsideToolResults)[number];

export type ToolResultError = Exclude<CatalogError, { readonly _tag: OutsideToolResults }>;

type ToolResultClass = ToolResultError["_tag"];

const toolResultClasses = Record.keys(catalog).filter((errorClass): errorClass is ToolResultClass => !outsideToolResults.some((outside) => outside === errorClass));

export const isToolResultError = (error: CatalogError): error is ToolResultError => !outsideToolResults.some((outside) => outside === error._tag);

const metaFields = <C extends ToolResultClass>(errorClass: C) => ({ class: Schema.Literal(errorClass), code: Schema.Literal(catalog[errorClass].code), nextAction: NextAction });

const recoveryClasses = ["EventHistoryExpired", "EventRangeUnavailable"] as const;

type DetailedClass = "InputInvalid" | (typeof recoveryClasses)[number];

const isPlain = (errorClass: ToolResultClass): errorClass is Exclude<ToolResultClass, DetailedClass> => errorClass !== "InputInvalid" && !recoveryClasses.some((recovery) => recovery === errorClass);

export const ErrorMeta = Schema.Union([
  Schema.Struct({ ...metaFields("InputInvalid"), details: Schema.Struct({ paths: Schema.Array(JsonPointer), read: Schema.optionalKey(SettingsRead), reason: Schema.optionalKey(InputInvalidReason) }) }),
  Schema.Struct({ ...metaFields("EventHistoryExpired"), details: Schema.Struct(HistoryRestart) }),
  Schema.Struct({ ...metaFields("EventRangeUnavailable"), details: Schema.Struct(SourceGap) }),
  Schema.Struct({ ...metaFields("EventRangeUnavailable"), details: Schema.Struct(LogRetired) }),
  ...toolResultClasses.filter(isPlain).map((errorClass) => Schema.Struct(metaFields(errorClass))),
]);

export const errorMeta = "ownmcp/error";

export type ToolResult = {
  readonly isError: true;
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly _meta: { readonly [errorMeta]: typeof ErrorMeta.Encoded };
};

const encodeErrorMeta = Schema.encodeSync(ErrorMeta);

const metaOf = (error: ToolResultError, nextAction: NextAction): typeof ErrorMeta.Type => {
  switch (error._tag) {
    case "InputInvalid":
      return { class: error._tag, code: catalog.InputInvalid.code, nextAction, details: { paths: error.paths ?? [], ...(error.read === undefined ? {} : { read: error.read }), ...(error.reason === undefined ? {} : { reason: error.reason }) } };
    case "EventHistoryExpired":
      return { class: error._tag, code: catalog[error._tag].code, nextAction, details: { restartFrom: error.restartFrom } };
    case "EventRangeUnavailable": {
      const named = { class: error._tag, code: catalog[error._tag].code, nextAction };
      return error.reason === "source_gap" ? { ...named, details: { reason: error.reason, gap: error.gap } } : { ...named, details: { reason: error.reason, logGeneration: error.logGeneration } };
    }
    default:
      return { class: error._tag, code: catalog[error._tag].code, nextAction };
  }
};

const detailLine = ({ origin, text }: Detail) => `${detailLabels[origin]}: ${quoted(text)}`;

export const toToolResult = (error: ToolResultError): ToolResult => {
  const { summary, details, nextAction } = explain(error);
  const meta = encodeErrorMeta(metaOf(error, nextAction));
  const recovery = "details" in meta && meta.class !== "InputInvalid" ? engineText(`Recovery: ${JSON.stringify(meta.details)}`) : [];
  const lines = [`${error._tag} (${meta.code}): ${summary}`, ...[...details, ...recovery].map(detailLine), `Engine advice: ${instructionOf(nextAction)}`];
  return {
    isError: true,
    content: [{ type: "text", text: lines.join("\n") }],
    _meta: { [errorMeta]: meta },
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

const missingAt = (issue: SchemaIssue.Issue, key: string, path: ReadonlyArray<PropertyKey> = []): boolean => {
  switch (issue._tag) {
    case "MissingKey":
      return path.length === 1 && path[0] === key;
    case "Pointer":
      return missingAt(issue.issue, key, [...path, ...issue.path]);
    case "Filter":
    case "Encoding":
      return missingAt(issue.issue, key, path);
    case "Composite":
    case "AnyOf":
      return issue.issues.some((inner) => missingAt(inner, key, path));
    default:
      return false;
  }
};

export const invalidInputFor =
  (revisionRead: SettingsRead | undefined) =>
  (error: Schema.SchemaError): Member<"InputInvalid"> => {
    const refused = invalidInput(error);
    return revisionRead !== undefined && missingAt(error.issue, "expectedRevision") ? { ...refused, read: revisionRead } : refused;
  };
