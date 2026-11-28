import { describe, expect, test } from "bun:test";
import { DateTime } from "effect";
import { catalog, type CatalogError, errorMeta, type ToolResultError, toToolResult } from "./errors.ts";

type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Holds<T extends true> = T;

export type DesktopAppNotRunningHasNoToolResult = Holds<Equals<Extract<Parameters<typeof toToolResult>[0], { readonly _tag: "DesktopAppNotRunning" }>, never>>;
export type EveryOtherClassHasAToolResult = Holds<Equals<Exclude<CatalogError, { readonly _tag: "DesktopAppNotRunning" }>, Parameters<typeof toToolResult>[0]>>;

const until = DateTime.makeUnsafe("2026-11-27T09:30:00Z");

describe("the error catalog", () => {
  test("pins every class to its stable code", () => {
    expect(Object.fromEntries(Object.entries(catalog).map(([errorClass, entry]) => [errorClass, entry.code]))).toEqual({
      SignedOut: "signed_out",
      InputInvalid: "input_invalid",
      RateLimited: "rate_limited",
      OutsideSchedule: "outside_schedule",
      Cooldown: "cooldown",
      OriginDenied: "origin_denied",
      UpstreamChanged: "upstream_changed",
      OutcomeUnknown: "outcome_unknown",
      DeviceOffline: "device_offline",
      RecordingOff: "recording_off",
      Redirected: "redirected",
      GrantDenied: "grant_denied",
      RecipeRemoved: "recipe_removed",
      BridgeIncompatible: "bridge_incompatible",
      ResultTooLarge: "result_too_large",
      DesktopAppNotRunning: "desktop_app_not_running",
      CaptureUnavailable: "capture_unavailable",
      AccountPaused: "account_paused",
      AccountRequired: "account_required",
      IntegrationDisabled: "integration_disabled",
      CapabilityNotGranted: "capability_not_granted",
      CursorExpired: "cursor_expired",
      ProviderOrderViolation: "provider_order_violation",
      SettingRefused: "setting_refused",
    });
  });
});

describe("the mapping to tool results", () => {
  test.each<[ToolResultError, Record<string, string>]>([
    [{ _tag: "SignedOut" }, { kind: "sign_in_again" }],
    [{ _tag: "InputInvalid", message: "autostart must be a boolean." }, { kind: "correct_input" }],
    [{ _tag: "RateLimited", until }, { kind: "wait_until", until: "2026-11-27T09:30:00.000Z" }],
    [{ _tag: "Cooldown", until }, { kind: "wait_until", until: "2026-11-27T09:30:00.000Z" }],
    [{ _tag: "OutsideSchedule", opensAt: until }, { kind: "wait_until", until: "2026-11-27T09:30:00.000Z" }],
    [{ _tag: "OutsideSchedule" }, { kind: "ask_the_user" }],
    [{ _tag: "UpstreamChanged" }, { kind: "repair_integration" }],
    [{ _tag: "OutcomeUnknown" }, { kind: "check_outcome" }],
    [{ _tag: "AccountPaused" }, { kind: "ask_the_user" }],
  ])("maps %o to its code and next action", (error, nextAction) => {
    expect(toToolResult(error)).toMatchObject({
      isError: true,
      _meta: { [errorMeta]: { class: error._tag, code: catalog[error._tag].code, nextAction } },
    });
  });

  test("names its fields under the key ownmcp/error and returns no structured content", () => {
    expect(Object.keys(toToolResult({ _tag: "SignedOut" }))).toEqual(["isError", "content", "_meta"]);
    expect(Object.keys(toToolResult({ _tag: "SignedOut" })._meta)).toEqual(["ownmcp/error"]);
  });

  test("tells a model what to do in its text", () => {
    expect(toToolResult({ _tag: "RateLimited", until }).content).toEqual([
      { type: "text", text: "RateLimited (rate_limited): The call reached a limit of its action class. Wait until 2026-11-27T09:30:00.000Z, then call again." },
    ]);
  });

  test("names the missing rule when a call outside the working times has no opening time", () => {
    expect(toToolResult({ _tag: "OutsideSchedule" }).content[0].text).toBe(
      "OutsideSchedule (outside_schedule): The call is outside the working times of its action class. No rule covers this class. Ask the user to act at the device, then call again.",
    );
    expect(toToolResult({ _tag: "OutsideSchedule", opensAt: until }).content[0].text).toBe(
      "OutsideSchedule (outside_schedule): The call is outside the working times of its action class. Wait until 2026-11-27T09:30:00.000Z, then call again.",
    );
  });

  test("puts the reason of an invalid input into the text", () => {
    expect(toToolResult({ _tag: "InputInvalid", message: "autostart must be a boolean." }).content[0].text).toContain("autostart must be a boolean.");
  });
});
