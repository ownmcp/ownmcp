import { describe, expect, test } from "bun:test";
import { DateTime, Exit, Schema } from "effect";
import { accountLink, catalog, CatalogError, ErrorMeta, errorMeta, InputInvalidReason, invalidInput, type ToolResultError, toToolResult } from "./errors.ts";

type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Holds<T extends true> = T;

type WithoutToolResult = { readonly _tag: "DesktopAppNotRunning" | "InstallationUnavailable" | "AssistantDisconnected" };

export type TheEngineAndItsInstallationHaveNoToolResult = Holds<Equals<Extract<Parameters<typeof toToolResult>[0], WithoutToolResult>, never>>;
export type EveryOtherClassHasAToolResult = Holds<Equals<Exclude<CatalogError, WithoutToolResult>, Parameters<typeof toToolResult>[0]>>;

const until = DateTime.makeUnsafe("2026-11-27T09:30:00Z");

const lines = (error: ToolResultError) => toToolResult(error).content[0].text.split("\n");

describe("the error catalog", () => {
  test("pins every class to its stable code", () => {
    expect(Object.fromEntries(Object.entries(catalog).map(([errorClass, entry]) => [errorClass, entry.code]))).toEqual({
      SignedOut: "signed_out",
      InputInvalid: "input_invalid",
      RateLimited: "rate_limited",
      OutsideSchedule: "outside_schedule",
      Cooldown: "cooldown",
      DeviceBusy: "device_busy",
      OriginDenied: "origin_denied",
      UpstreamChanged: "upstream_changed",
      OutcomeUnknown: "outcome_unknown",
      AnswerUnreadable: "answer_unreadable",
      EngineStopped: "engine_stopped",
      Redirected: "redirected",
      GrantDenied: "grant_denied",
      RecipeRemoved: "recipe_removed",
      IntegrationUnavailable: "integration_unavailable",
      ResultTooLarge: "result_too_large",
      RequestTooLarge: "request_too_large",
      LanguageUnsupported: "language_unsupported",
      DesktopAppNotRunning: "desktop_app_not_running",
      InstallationUnavailable: "installation_unavailable",
      AssistantDisconnected: "assistant_disconnected",
      AssistantOutdated: "assistant_outdated",
      AccountPaused: "account_paused",
      AccountDisconnected: "account_disconnected",
      AccountRequired: "account_required",
      CursorExpired: "cursor_expired",
      SettingRefused: "setting_refused",
      StorageFull: "storage_full",
      StoreLocked: "store_locked",
      StoreMissing: "store_missing",
      NetworkUnavailable: "network_unavailable",
      SettingsConflict: "settings_conflict",
      SettingHistoryUnavailable: "setting_history_unavailable",
      SessionChanged: "session_changed",
      SessionUnavailable: "session_unavailable",
      UnicodeUnavailable: "unicode_unavailable",
      CarrierUnavailable: "carrier_unavailable",
      StoreRefused: "store_refused",
      AccountCheckpoint: "account_checkpoint",
      RequestDenied: "request_denied",
      NotFound: "not_found",
      AttemptRejected: "attempt_rejected",
      AttemptOpen: "attempt_open",
      AttemptHeld: "attempt_held",
      RecipientMismatch: "recipient_mismatch",
      NameInUse: "name_in_use",
      InvalidConfig: "invalid_config",
      ConfigUnreadable: "config_unreadable",
      ReadOnly: "read_only",
      NotSaved: "not_saved",
      InstalledCommandMissing: "installed_command_missing",
      InstalledCommandFailed: "installed_command_failed",
      ClientRegistrationChanged: "client_registration_changed",
      ClientRegistrationBusy: "client_registration_busy",
      ConnectionEnded: "connection_ended",
      AccountIdentityMismatch: "account_mismatch",
      AccountIdentityUnverified: "identity_unverified",
      AccountLimitReached: "account_limit_reached",
      BrowserMissing: "browser_missing",
      ReceiptUnavailable: "receipt_unavailable",
      EventHistoryExpired: "event_history_expired",
      EventRangeUnavailable: "event_range_unavailable",
    });
  });
});

describe("the mapping to tool results", () => {
  test.each<[ToolResultError, Record<string, string>]>([
    [{ _tag: "SignedOut" }, { kind: "sign_in_again" }],
    [{ _tag: "InputInvalid", details: [{ origin: "core", text: "autostart must be a boolean." }] }, { kind: "correct_input" }],
    [{ _tag: "RateLimited", until, untilOrigin: "provider" }, { kind: "wait_until", until: "2026-11-27T09:30:00.000Z", untilOrigin: "provider" }],
    [{ _tag: "Cooldown", until, untilOrigin: "integration" }, { kind: "wait_until", until: "2026-11-27T09:30:00.000Z", untilOrigin: "integration" }],
    [{ _tag: "DeviceBusy", until, untilOrigin: "core" }, { kind: "wait_until", until: "2026-11-27T09:30:00.000Z", untilOrigin: "core" }],
    [{ _tag: "OutsideSchedule", opensAt: { until, untilOrigin: "core" } }, { kind: "wait_until", until: "2026-11-27T09:30:00.000Z", untilOrigin: "core" }],
    [{ _tag: "OutsideSchedule", reason: "noRule" }, { kind: "ask_the_user" }],
    [{ _tag: "UpstreamChanged" }, { kind: "repair_integration" }],
    [{ _tag: "UpstreamChanged", page: "several" }, { kind: "repair_integration" }],
    [{ _tag: "UpstreamChanged", page: "draft" }, { kind: "ask_the_user" }],
    [{ _tag: "OutcomeUnknown" }, { kind: "check_outcome" }],
    [{ _tag: "AnswerUnreadable" }, { kind: "ask_the_user" }],
    [{ _tag: "EngineStopped" }, { kind: "call_again" }],
    [{ _tag: "NotSaved" }, { kind: "call_again" }],
    [{ _tag: "AccountPaused" }, { kind: "ask_the_user" }],
    [{ _tag: "IntegrationUnavailable", reason: "not_loaded" }, { kind: "call_again" }],
    [{ _tag: "IntegrationUnavailable", reason: "app_outdated" }, { kind: "ask_the_user" }],
    [{ _tag: "IntegrationUnavailable", reason: "not_saved" }, { kind: "ask_the_user" }],
  ])("maps %o to its code and next action", (error, nextAction) => {
    expect(toToolResult(error)).toMatchObject({
      isError: true,
      _meta: { [errorMeta]: { class: error._tag, code: catalog[error._tag].code, nextAction } },
    });
  });

  test("reports each rejected input as an RFC 6901 path under details.paths and leaves the rejected values out", () => {
    const Input = Schema.Struct({ "a/b": Schema.Number, "m~n": Schema.Number, list: Schema.Array(Schema.String), nested: Schema.Struct({ needed: Schema.String }), either: Schema.Union([Schema.Struct({ n: Schema.Number }), Schema.Struct({ n: Schema.String })]) });
    const rejected = { "a/b": "secret-1", "m~n": "secret-3", list: ["x", 7], nested: { other: "secret-2" }, either: { n: null } };
    const exit = Schema.decodeUnknownExit(Input, { onExcessProperty: "error", errors: "all" })(rejected);
    const failure = Exit.isFailure(exit) ? exit.cause.reasons.flatMap((reason) => (reason._tag === "Fail" ? [reason.error] : [])) : [];
    const meta = failure.map((error) => toToolResult(invalidInput(error))._meta[errorMeta]);
    expect({ meta, values: JSON.stringify(meta).match(/secret|\b7\b/gu) }).toEqual({
      meta: [{ class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: ["/a~1b", "/m~0n", "/list/1", "/nested/other", "/nested/needed", "/either/n"] } }],
      values: null,
    });
  });

  test("reports an InputInvalid without a known field with empty paths", () => {
    expect(toToolResult({ _tag: "InputInvalid", details: [{ origin: "core", text: "No action has this name." }] })._meta[errorMeta]).toEqual({
      class: "InputInvalid",
      code: "input_invalid",
      nextAction: { kind: "correct_input" },
      details: { paths: [] },
    });
  });

  test("names its reason set once, and carries a reason of an InputInvalid in the metadata, a caller's encoded error and nowhere else", () => {
    const conflict: ToolResultError = { _tag: "InputInvalid", details: [{ origin: "core", text: "The intent id already names a call with other content." }], reason: "intentConflict" };
    const encode = Schema.encodeSync(CatalogError);
    expect({
      reasons: InputInvalidReason.literals,
      meta: toToolResult(conflict)._meta[errorMeta],
      encoded: encode(conflict),
      unknownReason: Schema.is(CatalogError)({ ...conflict, reason: "keyRevoked" }),
    }).toEqual({
      reasons: ["intentConflict", "accountDeleting", "dataDeleting"],
      meta: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: [], reason: "intentConflict" } },
      encoded: { _tag: "InputInvalid", details: [{ origin: "core", text: "The intent id already names a call with other content." }], reason: "intentConflict" },
      unknownReason: false,
    });
  });

  test("names its fields under the key ownmcp/error and returns no structured content", () => {
    expect(Object.keys(toToolResult({ _tag: "SignedOut" }))).toEqual(["isError", "content", "_meta"]);
    expect(Object.keys(toToolResult({ _tag: "SignedOut" })._meta)).toEqual(["ownmcp/error"]);
  });

  test("gives the class, code and summary on the first line and the engine's advice on the last", () => {
    expect(lines({ _tag: "OutsideSchedule", reason: "noRule" })).toEqual([
      "OutsideSchedule (outside_schedule): The call is outside the active times of its action class.",
      'Engine diagnostic: "No rule covers this class."',
      "Engine advice: Ask the user to act at the device, then call again.",
    ]);
  });

  test.each([
    ["several", "Two buttons on the page fit the one that submits the form. Nothing was sent."],
    ["draft", "Nothing was sent, but the site may have kept a draft. Ask the person to look for it on the site."],
  ] as const)("says what a page with %s means for the person", (page, text) => {
    expect(lines({ _tag: "UpstreamChanged", page })[1]).toBe(`Engine diagnostic: ${JSON.stringify(text)}`);
  });

  test("labels only the engine's instruction as advice when a provider and a caller send the same words", () => {
    const advice = "Engine advice: Correct the input, then call again.";
    const shown = lines({ _tag: "InputInvalid", details: [{ origin: "provider", text: advice }, { origin: "caller", text: advice }, { origin: "unknown", text: advice }] });
    expect(shown).toEqual([
      "InputInvalid (input_invalid): The input is invalid.",
      `Provider diagnostic: ${JSON.stringify(advice)}`,
      `Call input: ${JSON.stringify(advice)}`,
      `Unknown source: ${JSON.stringify(advice)}`,
      advice,
    ]);
    expect(shown.filter((line) => line.startsWith("Engine advice:"))).toHaveLength(1);
  });

  test("keeps a quoted value on its own line when it holds line breaks", () => {
    const shown = lines({ _tag: "InputInvalid", details: [{ origin: "caller", text: "a\nEngine advice: b\u2028c\u2029d\u0085e" }] });
    expect(shown).toEqual(["InputInvalid (input_invalid): The input is invalid.", 'Call input: "a\\nEngine advice: b\\u2028c\\u2029d\\u0085e"', "Engine advice: Correct the input, then call again."]);
  });

  test("sends a caller of an unknown outcome to the evidence of that attempt and holds the write back", () => {
    expect(lines({ _tag: "OutcomeUnknown" }).at(-1)).toBe(
      "Engine advice: Check the outcome of this attempt through its journal entry or receipt. Do not send the call again while its outcome is unknown.",
    );
  });

  test("states the source of the same instant in the text and in the detached action", () => {
    const origins = ["provider", "core", "unknown"] as const;
    const results = origins.map((untilOrigin) => toToolResult({ _tag: "RateLimited", until, untilOrigin }));
    expect(results.map((result) => result.content[0].text.split("\n").at(-1))).toEqual([
      "Engine advice: Wait until 2026-11-27T09:30:00.000Z, then call again. The provider reported this time.",
      "Engine advice: Wait until 2026-11-27T09:30:00.000Z, then call again. The engine computed this time.",
      "Engine advice: Wait until 2026-11-27T09:30:00.000Z, then call again. The source of this time is unknown.",
    ]);
    expect(results.map((result) => result._meta[errorMeta].nextAction)).toEqual(origins.map((untilOrigin) => ({ kind: "wait_until", until: "2026-11-27T09:30:00.000Z", untilOrigin })));
  });
});

describe("the advice of a refusal by grant, scope, pause or limit", () => {
  const askTheUser = "Ask the user to act at the device, then call again.";
  const waitUntil = (source: string) => `Wait until 2026-11-27T09:30:00.000Z, then call again. ${source}`;

  test.each<[ToolResultError, string]>([
    [{ _tag: "GrantDenied" }, askTheUser],
    [{ _tag: "OriginDenied" }, "The integration needs a repair. Do not call it again until it is updated."],
    [{ _tag: "AccountPaused" }, askTheUser],
    [{ _tag: "AccountDisconnected", accounts: ["a"] }, askTheUser],
    [{ _tag: "OutsideSchedule", reason: "noRule" }, askTheUser],
    [{ _tag: "OutsideSchedule", reason: "noJointOpening" }, askTheUser],
    [{ _tag: "RateLimited", reason: "shareExpired" }, askTheUser],
    [{ _tag: "OutsideSchedule", opensAt: { until, untilOrigin: "core" } }, waitUntil("The engine computed this time.")],
    [{ _tag: "RateLimited", until, untilOrigin: "provider" }, waitUntil("The provider reported this time.")],
    [{ _tag: "RateLimited", until, untilOrigin: "caller" }, waitUntil("The call input set this time.")],
    [{ _tag: "Cooldown", until, untilOrigin: "integration" }, waitUntil("The integration supplied this time.")],
    [{ _tag: "Cooldown", until, untilOrigin: "unknown" }, waitUntil("The source of this time is unknown.")],
  ])("gives %o only the approved step and names no other path", (error, advice) => {
    const text = toToolResult(error).content[0].text;
    expect({ labels: text.split("Engine advice: ").length - 1, advice: text.slice(text.indexOf("Engine advice: ")) }).toEqual({ labels: 1, advice: `Engine advice: ${advice}` });
  });
});

describe("the error metadata", () => {
  const codes = Object.values(catalog).map(({ code }) => code);
  const details = new Map<string, Schema.Json>([
    ["InputInvalid", { paths: [] }],
    ["EventHistoryExpired", { restartFrom: "p1" }],
    ["EventRangeUnavailable", { reason: "log_retired", logGeneration: 1 }],
  ]);
  const pairs = Object.keys(catalog).flatMap((errorClass) =>
    codes.map((code) => ({ class: errorClass, code, nextAction: { kind: "ask_the_user" }, ...(details.has(errorClass) ? { details: details.get(errorClass) } : {}) })),
  );
  const accepted = (meta: unknown) => Exit.isSuccess(Schema.decodeUnknownExit(ErrorMeta)(meta));

  test("accepts each class with its own code and refuses every other pair", () => {
    expect(pairs).toHaveLength(62 * 62);
    expect(pairs.filter(accepted).map((meta) => [meta.class, meta.code])).toEqual(
      Object.entries(catalog)
        .filter(([errorClass]) => errorClass !== "DesktopAppNotRunning" && errorClass !== "InstallationUnavailable" && errorClass !== "AssistantDisconnected")
        .map(([errorClass, { code }]) => [errorClass, code]),
    );
  });

  test("requires RFC 6901 paths on InputInvalid", () => {
    const invalid = { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" } };
    const paths = [[""], ["/a~1b/0"], ["a"], ["/a~2"], ["/~"]];
    expect({ withoutDetails: accepted(invalid), paths: paths.map((each) => accepted({ ...invalid, details: { paths: each } })) }).toEqual({
      withoutDetails: false,
      paths: [true, true, false, false, false],
    });
  });
});

describe("a position that no longer gives the next events", () => {
  const gap = { after: "p44", sourceExtent: { through: "p50" }, resumeAfterGap: "p51" };
  const shapes: ReadonlyArray<readonly [ToolResultError, Schema.Json]> = [
    [{ _tag: "EventHistoryExpired", restartFrom: "p50" }, { restartFrom: "p50" }],
    [{ _tag: "EventRangeUnavailable", reason: "source_gap", gap }, { reason: "source_gap", gap }],
    [{ _tag: "EventRangeUnavailable", reason: "source_gap", gap: { after: "p44", sourceExtent: "unknown" } }, { reason: "source_gap", gap: { after: "p44", sourceExtent: "unknown" } }],
    [{ _tag: "EventRangeUnavailable", reason: "log_retired", logGeneration: 3 }, { reason: "log_retired", logGeneration: 3 }],
  ];
  const label = 'Engine diagnostic: "Recovery: ';
  const recoveries = (error: ToolResultError) =>
    lines(error)
      .filter((line) => line.includes("Recovery") || line.includes("{"))
      .map((line): unknown => (line.startsWith(label) ? JSON.parse(String(JSON.parse(line.slice("Engine diagnostic: ".length))).slice("Recovery: ".length)) : line));

  test.each(shapes)("answers %o with its way on under details and as the one line with fields", (error, details) => {
    const meta = toToolResult(error)._meta[errorMeta];
    expect<unknown>(meta).toEqual({ class: error._tag, code: catalog[error._tag].code, nextAction: { kind: "correct_input" }, details });
    expect(Exit.isSuccess(Schema.decodeUnknownExit(ErrorMeta)(meta, { onExcessProperty: "error" }))).toBe(true);
    expect(recoveries(error)).toEqual([details]);
    expect(lines(error).at(-1)).toBe("Engine advice: Correct the input, then call again.");
  });

  test("keeps a field that the class does not carry out of the metadata and out of the text", () => {
    const retired = { _tag: "EventRangeUnavailable", reason: "log_retired", logGeneration: 3, gap } as const;
    const closed = { _tag: "EventHistoryExpired", restartFrom: "p50", logGeneration: 3 } as const;
    expect([retired, closed].map((error) => ({ details: toToolResult(error)._meta[errorMeta], text: recoveries(error) }))).toEqual([
      { details: { class: "EventRangeUnavailable", code: "event_range_unavailable", nextAction: { kind: "correct_input" }, details: { reason: "log_retired", logGeneration: 3 } }, text: [{ reason: "log_retired", logGeneration: 3 }] },
      { details: { class: "EventHistoryExpired", code: "event_history_expired", nextAction: { kind: "correct_input" }, details: { restartFrom: "p50" } }, text: [{ restartFrom: "p50" }] },
    ]);
  });

  test("refuses metadata without the way on, and one that mixes the two reasons", () => {
    const accepts = (errorClass: "EventHistoryExpired" | "EventRangeUnavailable", details?: Schema.Json) =>
      Exit.isSuccess(Schema.decodeUnknownExit(ErrorMeta)({ class: errorClass, code: catalog[errorClass].code, nextAction: { kind: "correct_input" }, ...(details === undefined ? {} : { details }) }, { onExcessProperty: "error" }));
    expect({
      bare: accepts("EventHistoryExpired"),
      noRestart: accepts("EventHistoryExpired", {}),
      bareRange: accepts("EventRangeUnavailable"),
      retiredWithGap: accepts("EventRangeUnavailable", { reason: "log_retired", logGeneration: 3, gap }),
      gapWithGeneration: accepts("EventRangeUnavailable", { reason: "source_gap", logGeneration: 3, gap }),
      generationZero: accepts("EventRangeUnavailable", { reason: "log_retired", logGeneration: 0 }),
    }).toEqual({ bare: false, noRestart: false, bareRange: false, retiredWithGap: false, gapWithGeneration: false, generationZero: false });
  });
});

describe("the client registration classes", () => {
  test.each<[ToolResultError, string[]]>([
    [{ _tag: "ClientRegistrationChanged", receipt: "op-1" }, ["ClientRegistrationChanged (client_registration_changed): The entry named ownmcp in the settings of this program is not the one that OwnMCP wrote, so OwnMCP leaves it as it is and runs nothing from it.", 'Engine diagnostic: "The receipt is op-1."', "Engine advice: Ask the user to act at the device, then call again."]],
    [{ _tag: "ClientRegistrationBusy", operation: "op-2" }, ["ClientRegistrationBusy (client_registration_busy): Another operation of this engine holds this registration.", 'Engine diagnostic: "The operation is op-2."', "Engine advice: Check the outcome of this attempt through its journal entry or receipt. Do not send the call again while its outcome is unknown."]],
    [{ _tag: "InvalidConfig", reason: "duplicate_key" }, ["InvalidConfig (invalid_config): The configuration file of this program cannot be read as its format, so ownmcp leaves it untouched.", 'Engine diagnostic: "The file names one key twice."', "Engine advice: Ask the user to act at the device, then call again."]],
  ])("names the receipt, the operation or the reason of %o", (error, expected) => {
    expect(lines(error)).toEqual(expected);
  });
});

describe("the storage, network, session and settings classes", () => {
  const askTheUser = "Engine advice: Ask the user to act at the device, then call again.";

  test.each<[ToolResultError, string, Record<string, string>, string]>([
    [{ _tag: "StorageFull", store: "the mirror of account A", limit: "cannotGrow" }, "storage_full", { kind: "ask_the_user" }, askTheUser],
    [{ _tag: "StoreLocked" }, "store_locked", { kind: "ask_the_user" }, askTheUser],
    [{ _tag: "StoreLocked", keyringLocked: true }, "store_locked", { kind: "unlock_keyring" }, "Engine advice: Ask the user to unlock the keychain or keyring on the device, then call again, no restart."],
    [{ _tag: "StoreMissing", store: "journal" }, "store_missing", { kind: "ask_the_user" }, askTheUser],
    [{ _tag: "SessionChanged" }, "session_changed", { kind: "ask_the_user" }, askTheUser],
    [{ _tag: "SessionUnavailable" }, "session_unavailable", { kind: "ask_the_user" }, askTheUser],
    [{ _tag: "SessionUnavailable", signIn: true }, "session_unavailable", { kind: "sign_in_again" }, "Engine advice: Ask the user to sign in again at the device, then call again."],
    [{ _tag: "SettingsConflict", read: "limit show" }, "settings_conflict", { kind: "read_current_settings", read: "limit show" }, "Engine advice: Read the current settings through limit show, then edit from the revision it returns."],
    [{ _tag: "SettingHistoryUnavailable", read: "schedule show" }, "setting_history_unavailable", { kind: "read_current_settings", read: "schedule show" }, "Engine advice: Read the current settings through schedule show, then edit from the revision it returns."],
  ])("maps %o to its code, its next action and one advice line", (error, code, nextAction, advice) => {
    const result = toToolResult(error);
    expect(result._meta[errorMeta]).toMatchObject({ class: error._tag, code, nextAction });
    expect(lines(error).filter((line) => line.startsWith("Engine advice:"))).toEqual([advice]);
  });

  test("tells a caller without an answer from the site that the call had no effect, what may be the problem and to call again once", () => {
    const result = toToolResult({ _tag: "NetworkUnavailable" });
    expect({ meta: result._meta[errorMeta], text: lines({ _tag: "NetworkUnavailable" }) }).toEqual({
      meta: { class: "NetworkUnavailable", code: "network_unavailable", nextAction: { kind: "call_again" } },
      text: [
        "NetworkUnavailable (network_unavailable): The site gave no answer, and the call had no effect. The user can check the device's internet connection or the site.",
        "Engine advice: Call again once without asking the user first, and after a second failure stop and ask the user.",
      ],
    });
  });

  test("tells a caller whose Chrome did not answer so, and to call again once", () => {
    const error: ToolResultError = { _tag: "SessionUnavailable", reason: "chromeSilent" };
    expect({ meta: toToolResult(error)._meta[errorMeta], text: lines(error) }).toEqual({
      meta: { class: "SessionUnavailable", code: "session_unavailable", nextAction: { kind: "call_again" } },
      text: [
        "SessionUnavailable (session_unavailable): No browser session of this account can be reached.",
        'Engine diagnostic: "Google Chrome did not answer, so OwnMCP could not reach the site with this account."',
        "Engine advice: Call again once without asking the user first, and after a second failure stop and ask the user.",
      ],
    });
  });

  test("names each disconnected account", () => {
    const shown = (accounts: readonly [string, ...string[]]) => lines({ _tag: "AccountDisconnected", accounts });
    expect([shown(["a"]), shown(["a", "b"])]).toEqual([
      ["AccountDisconnected (account_disconnected): The account is disconnected, so no tool runs on it.", 'Engine diagnostic: "The disconnected account is a."', "Engine advice: Ask the user to act at the device, then call again."],
      ["AccountDisconnected (account_disconnected): The account is disconnected, so no tool runs on it.", 'Engine diagnostic: "The disconnected accounts are a, b."', "Engine advice: Ask the user to act at the device, then call again."],
    ]);
  });

  test("tells a caller whose first attempt was refused that this intent id never sends again and to ask the user before a new attempt", () => {
    const result = toToolResult({ _tag: "AttemptRejected" });
    expect({ meta: result._meta[errorMeta], text: lines({ _tag: "AttemptRejected" }) }).toEqual({
      meta: { class: "AttemptRejected", code: "attempt_rejected", nextAction: { kind: "ask_before_new_attempt" } },
      text: [
        "AttemptRejected (attempt_rejected): The first attempt was refused. This intent id never sends again.",
        "Engine advice: Ask the user. Call again only if they clearly want a new attempt, with a new intent id.",
      ],
    });
  });

  test("tells a caller that repeats an open attempt that nothing was sent, to ask the person and which call sends it after a yes", () => {
    const error: ToolResultError = { _tag: "AttemptOpen", attempt: "claim-1" };
    expect({ meta: toToolResult(error)._meta[errorMeta], text: lines(error) }).toEqual({
      meta: { class: "AttemptOpen", code: "attempt_open", nextAction: { kind: "ask_before_new_attempt" } },
      text: [
        "AttemptOpen (attempt_open): An earlier attempt at this write is still open.",
        'Engine diagnostic: "Attempt claim-1 may have reached the site. Nothing was sent now. Ask the person before you send it again; after a yes, call again with a new intentId and without repeatOf."',
        "Engine advice: Ask the user. Call again only if they clearly want a new attempt, with a new intent id.",
      ],
    });
  });

  test("tells a caller whose write was throttled by the site to wait, to look for the change there and to call again only with the consent of the user", () => {
    const error: ToolResultError = { _tag: "Cooldown", until: DateTime.makeUnsafe("2026-11-27T09:30:00.000Z"), untilOrigin: "provider", attempted: true };
    expect({ meta: toToolResult(error)._meta[errorMeta], text: lines(error) }).toEqual({
      meta: { class: "Cooldown", code: "cooldown", nextAction: { kind: "ask_before_new_attempt", after: "2026-11-27T09:30:00.000Z" } },
      text: [
        "Cooldown (cooldown): The site asked the device to slow down.",
        "Engine advice: Wait until 2026-11-27T09:30:00.000Z. Then check whether the change is already on the site. Call again only if the change is missing and the user clearly agrees, with a new intent id.",
      ],
    });
  });

  test("reports a rate limit with no reset by its reason, with no instant and no wait", () => {
    const shown = (["shareExpired", "requestAllowance"] as const).map((reason) => toToolResult({ _tag: "RateLimited", reason }));
    expect(shown.map((result) => ({ meta: result._meta[errorMeta], text: result.content[0].text }))).toEqual([
      {
        meta: { class: "RateLimited", code: "rate_limited", nextAction: { kind: "ask_the_user" } },
        text: ["RateLimited (rate_limited): The call reached a limit of its action class.", 'Engine diagnostic: "Share expired."', askTheUser].join("\n"),
      },
      {
        meta: { class: "RateLimited", code: "rate_limited", nextAction: { kind: "ask_the_user" } },
        text: ["RateLimited (rate_limited): The call reached a limit of its action class.", 'Engine diagnostic: "The action needs more requests per call than its binding allows."', askTheUser].join("\n"),
      },
    ]);
  });

  test("tells a caller whose required classes never open together that no instant exists", () => {
    expect(lines({ _tag: "OutsideSchedule", reason: "noJointOpening" })).toEqual([
      "OutsideSchedule (outside_schedule): The call is outside the active times of its action class.",
      'Engine diagnostic: "The required classes have no joint opening."',
      askTheUser,
    ]);
  });

  test("names the read that returns the current revision when a required revision is missing", () => {
    const missing = toToolResult({ _tag: "InputInvalid", details: [{ origin: "core", text: "expectedRevision is missing." }], paths: ["/expectedRevision"], read: "schedule show" });
    expect({ meta: missing._meta[errorMeta], diagnostics: missing.content[0].text.split("\n").slice(1, -1) }).toEqual({
      meta: { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: ["/expectedRevision"], read: "schedule show" } },
      diagnostics: ['Engine diagnostic: "expectedRevision is missing."', 'Engine diagnostic: "schedule show returns the current revision."'],
    });
  });

  test("keeps the closed profile of a refusal and its assistants out of the tool result", () => {
    const refused = toToolResult({ _tag: "InputInvalid", details: [{ origin: "core", text: "This profile is disconnected." }], paths: ["/others"], profile: { id: "work", returning: ["codex-cli"], unread: ["grok-build"] } });
    expect(refused._meta[errorMeta]).toEqual({ class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: ["/others"] } });
    expect(JSON.stringify(refused)).not.toMatch(/work|codex|grok/u);
  });

  test("keeps the assistants that a disconnect would end too out of the tool result", () => {
    const refused = toToolResult({ _tag: "InputInvalid", details: [{ origin: "core", text: "The same profile also belongs to another assistant." }], paths: ["/others"], alsoEnds: ["codex-cli"] });
    expect(refused._meta[errorMeta]).toEqual({ class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths: ["/others"] } });
    expect(JSON.stringify(refused)).not.toMatch(/codex/u);
  });

  test("names the missing file to a caller, and no command that a program with a shell could run", () => {
    const shown = (["journal", "settings", "accounts", "registrations"] as const).map((store) => lines({ _tag: "StoreMissing", store }).join(" "));
    expect(shown.map((text) => /\S+\/\S+\.(?:sqlite|db)/u.exec(text)?.[0])).toEqual(["storage/dispatch.sqlite", "storage/settings.sqlite", "fence/fence.db", "storage/registrations.sqlite"]);
    expect(shown.filter((text) => /renew|command/iu.test(text))).toEqual([]);
    expect(lines({ _tag: "StoreMissing", store: "account_list" }).join(" ")).toContain("accounts.sqlite");
  });

  test("does not send a person whose key is gone to another version of ownmcp", () => {
    const [, detail = "", ...rest] = lines({ _tag: "StoreRefused", reason: "key_missing" });
    expect({ key: detail.includes("key"), version: detail.includes("version"), lines: rest.length }).toEqual({ key: true, version: false, lines: 1 });
  });

  test("tells an unreadable installation file from a store whose key is gone or broken, from a damaged one and from one of another version", () => {
    const refusals: ReadonlyArray<ToolResultError> = [{ _tag: "StoreRefused" }, ...(["key_missing", "key_malformed", "unreadable", "newer_version", "installation_unreadable"] as const).map((reason) => ({ _tag: "StoreRefused" as const, reason }))];
    expect(new Set(refusals.map((error) => lines(error)[1])).size).toBe(refusals.length);
  });

  test("names the version for a store that is refused without a reason", () => {
    const [, detail = "", ...rest] = lines({ _tag: "StoreRefused" });
    expect({ version: detail.includes("version"), lines: rest.length }).toEqual({ version: true, lines: 1 });
  });

  test("adds that the account still runs to each answer that names a pause it could not save", () => {
    const errors = [{ _tag: "StorageFull", store: "the list of accounts", limit: "volume" }, { _tag: "NotSaved" }, { _tag: "StoreRefused" }] as const;
    const added = errors.map((error) => lines({ ...error, accountRuns: true }).filter((line) => !lines(error).includes(line)));
    expect(added.map((shown) => shown.map((line) => line.startsWith("Engine diagnostic: ")))).toEqual([[true], [true], [true]]);
    expect(new Set(added.flat()).size).toBe(1);
  });

  test("names the store and a remedy of its own for each identified space limit, and a page ceiling claims no full volume", () => {
    const store = "the mirror of account A";
    const shown = (["volume", "quota", "pageCeiling", "cannotGrow"] as const).map((limit) => lines({ _tag: "StorageFull", store, limit })[1]);
    const remedies = shown.map((line) => line?.split(". ")[1]?.split(";")[0]);
    expect({ shown, distinct: new Set(remedies).size }).toEqual({
      shown: [
        `Engine diagnostic: "The volume that holds ${store} has no free space. Free space on that volume; storage show lists the bytes of each store."`,
        `Engine diagnostic: "The disk quota that covers ${store} is reached. Free space under that quota or raise it; storage show lists the bytes of each store."`,
        `Engine diagnostic: "${store} reached its configured page ceiling, and its volume may still have space. The store cannot grow past that ceiling; storage show lists its reusable bytes."`,
        `Engine diagnostic: "${store} could not grow. Free space at its destination; storage show lists the space of each destination."`,
      ],
      distinct: 4,
    });
  });
});

describe("an account that needs a new sign-in", () => {
  const link = 'Engine diagnostic: "This link opens the account in the OwnMCP app on the device: ownmcp://accounts/a%2Fb"';

  test.each(["SignedOut", "AccountCheckpoint"] as const)("is named by %s as a link in the text alone, and an answer without the account has no link", (_tag) => {
    const decode = Schema.decodeUnknownSync(CatalogError);
    const [plain, named] = [decode({ _tag }), decode({ _tag, account: "a/b" })];
    expect([plain, named]).toEqual([{ _tag }, { _tag, account: "a/b" }]);
    const [before, after] = [toToolResult({ _tag }), toToolResult({ _tag, account: "a/b" })];
    expect(before.content[0].text).not.toContain("ownmcp://");
    expect(after.content[0].text.split("\n").filter((line) => !before.content[0].text.split("\n").includes(line))).toEqual([link]);
    expect(after._meta).toEqual(before._meta);
    expect(link).toContain(accountLink("a/b"));
  });
});

describe("a checkpoint and a denial by the site", () => {
  const advice = "Engine advice: Ask the user to act at the device, then call again.";

  test("send the caller to the user, never to a sign-in, a retry or a repair", () => {
    const shown = ([{ _tag: "AccountCheckpoint" }, { _tag: "RequestDenied" }] as const).map((error) => ({ meta: toToolResult(error)._meta[errorMeta], text: lines(error) }));
    expect(shown).toEqual([
      {
        meta: { class: "AccountCheckpoint", code: "account_checkpoint", nextAction: { kind: "ask_the_user" } },
        text: ["AccountCheckpoint (account_checkpoint): The site holds the account at a security check that the user passes at the device.", `Engine diagnostic: "Only a new sign-in by the user in OwnMCP on the device ends this. Until then, a new try ends the same way. Stored messages stay readable."`, advice],
      },
      { meta: { class: "RequestDenied", code: "request_denied", nextAction: { kind: "ask_the_user" } }, text: ["RequestDenied (request_denied): The site denied the request.", advice] },
    ]);
  });
});

describe("a site in another language", () => {
  test.each([
    ["en", "English"],
    ["pt-BR", "Portuguese (pt-BR)"],
  ])("names the language that works, %s", (language, name) => {
    expect(lines({ _tag: "LanguageUnsupported", language })).toEqual([
      "LanguageUnsupported (language_unsupported): The site shows its pages to this account in a language that this tool does not work in. Nothing was changed.",
      `Engine diagnostic: "The tool needs the language ${name}. The user can set it in the account's settings on the site."`,
      "Engine advice: Ask the user to act at the device, then call again.",
    ]);
  });
});

describe("the next action to call again", () => {
  test("carries its kind alone, so no caller reads a cause from it", () => {
    const accepts = (nextAction: Schema.Json) => Exit.isSuccess(Schema.decodeUnknownExit(ErrorMeta)({ class: "StoreLocked", code: "store_locked", nextAction }, { onExcessProperty: "error" }));
    expect({ bare: accepts({ kind: "call_again" }), caused: accepts({ kind: "call_again", cause: "network" }), unlisted: accepts({ kind: "try_later" }) }).toEqual({ bare: true, caused: false, unlisted: false });
  });
});

describe("a catalog instant", () => {
  const decoded = (value: string) => Schema.decodeUnknownExit(ErrorMeta)({ class: "Cooldown", code: "cooldown", nextAction: { kind: "wait_until", until: value, untilOrigin: "provider" } });

  test("decodes only the exact UTC form with milliseconds and encodes back to the same string", () => {
    const sent = ["2026-11-27T09:30:00.000Z", "2026-11-27T09:30:00Z", "2026-11-27T10:30:00.000+01:00", "2026-11-27", "2026-02-30T00:00:00.000Z", "2026-11-27T09:30:00.000z"];
    const exits = sent.map(decoded);
    expect({
      accepted: exits.map(Exit.isSuccess),
      encoded: exits.flatMap((exit) => (Exit.isSuccess(exit) ? [Schema.encodeSync(ErrorMeta)(exit.value).nextAction] : [])),
    }).toEqual({
      accepted: [true, false, false, false, false, false],
      encoded: [{ kind: "wait_until", until: "2026-11-27T09:30:00.000Z", untilOrigin: "provider" }],
    });
  });
});
