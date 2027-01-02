import { describe, expect, test } from "bun:test";
import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { DateTime } from "effect";
import { viewSentence } from "./sentence.ts";

const again = "You can ask your assistant to try again.";

const until = (at: Date) => ({ until: DateTime.fromDateUnsafe(at), untilOrigin: "provider" as const });

const later = until(new Date(2099, 11, 24, 14, 5));

describe("the sentence of a view after a failed call", () => {
  test("tells a person their next step", () => {
    const told: ReadonlyArray<readonly [ToolResultError, string]> = [
      [{ _tag: "GrantDenied" }, 'OwnMCP refused this. Either this assistant is not allowed to do it, or the account is no longer on this device. Check the pages "Assistants" and "Integrations" in OwnMCP.'],
      [{ _tag: "SignedOut" }, "Your account is signed out in OwnMCP. Sign in again in OwnMCP, because a sign-in in your own browser does not help."],
      [{ _tag: "AccountPaused" }, "Your account is paused in OwnMCP. This works again after you resume it there."],
      [{ _tag: "AccountDisconnected", accounts: ["hidden"] }, "Your account is disconnected in OwnMCP. Connect it again there."],
      [{ _tag: "AccountCheckpoint" }, "The site wants a security check for your account. Sign in again in OwnMCP, because a sign-in in your own browser does not help."],
      [{ _tag: "SessionChanged" }, `The browser signed in to your account changed while this tool ran. ${again}`],
      [{ _tag: "SessionUnavailable" }, `OwnMCP could not reach the browser signed in to your account. ${again}`],
      [{ _tag: "SessionUnavailable", reason: "chromeSilent" }, `Google Chrome did not answer, so OwnMCP could not reach your account. ${again}`],
      [{ _tag: "EngineStopped" }, `OwnMCP stopped or restarted before it answered. ${again}`],
      [{ _tag: "RequestDenied" }, "The site refused what this tool asked for. Check on the site whether your account is allowed to do this."],
      [{ _tag: "Cooldown", ...later }, "The site asked OwnMCP to slow down. You can try this again at 14:05 on 24 Dec."],
      [{ _tag: "DeviceBusy", ...later }, `OwnMCP is still busy with earlier requests for your account. ${again}`],
      [{ _tag: "RateLimited", ...later }, "The limit for this kind of action has been reached. You can try this again at 14:05 on 24 Dec."],
      [{ _tag: "RateLimited", reason: "requestAllowance" }, "This tool needs more requests than OwnMCP allows in one run. Running it again does not help, but an OwnMCP update can fix it."],
      [{ _tag: "OutsideSchedule", opensAt: later }, "This is outside the active times set for this kind of action. You can try this again at 14:05 on 24 Dec."],
      [{ _tag: "OutsideSchedule", reason: "noRule" }, "The current active times leave no time for this action to run. An assistant that may change OwnMCP settings can update them."],
      [{ _tag: "LanguageUnsupported", language: "en" }, `This tool works only while the site shows your account in English. Change the language in your settings on the site. ${again}`],
      [{ _tag: "OriginDenied" }, "OwnMCP stopped this tool from reaching a site it is not made for. An OwnMCP update can fix this."],
      [{ _tag: "StoreLocked", keyringLocked: true }, `Your device's keychain or keyring is locked, so unlock it first. ${again}`],
      [{ _tag: "StoreLocked" }, "OwnMCP cannot open your data. Quit OwnMCP and open it again."],
      [{ _tag: "StoreMissing", store: "accounts" }, "A file with your OwnMCP data is missing from your device. If you moved it, put it back, then quit OwnMCP and open it again."],
      [{ _tag: "StorageFull", store: "hidden", limit: "volume" }, `Your device has no room to save this, so make space first. ${again}`],
      [{ _tag: "StoreRefused" }, "OwnMCP cannot open your data. Quit OwnMCP and open it again."],
      [{ _tag: "StoreRefused", reason: "newer_version" }, "A newer version of OwnMCP saved some of your data, so this version cannot open it. The data is still on your device and OwnMCP deleted nothing. Update OwnMCP, then try again."],
      [{ _tag: "CarrierUnavailable" }, "A part of OwnMCP is missing. Install OwnMCP again on your device."],
      [{ _tag: "NetworkUnavailable" }, `OwnMCP could not connect, so check your internet connection first. ${again}`],
    ];
    expect(told.map(([error]) => viewSentence(error))).toEqual(told.map(([, sentence]) => sentence));
  });

  test("leaves the next step to the assistant when the assistant has it", () => {
    const errors: ReadonlyArray<ToolResultError> = [{ _tag: "InputInvalid", details: [{ origin: "caller", text: "hidden" }], paths: ["/id"] }, { _tag: "CursorExpired" }, { _tag: "AccountRequired", choices: ["hidden"] }, { _tag: "ResultTooLarge" }, { _tag: "RequestTooLarge" }, { _tag: "AnswerUnreadable" }, { _tag: "UpstreamChanged", derived: "hidden" }];
    expect([...new Set(errors.map(viewSentence))]).toEqual(["OwnMCP has no result to show here. Your assistant has the reason, so ask it what to do next."]);
  });

  test("gives a time of today with its day, because a chat is read later", () => {
    const today = new Date();
    today.setHours(23, 59, 0, 0);
    const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(today);
    expect(viewSentence({ _tag: "Cooldown", ...until(today) })).toEndWith(`at 23:59 on ${day}.`);
  });
});
