import { describe, expect, test } from "bun:test";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { ActivityChange } from "@ownmcp.dev/contracts/settings";
import { DateTime } from "effect";
import type { Names } from "./activity-copy.ts";
import { endOf, outOfDateText, settingOf } from "./activity-restore.ts";

const names: Names = { site: () => "LinkedIn", siteOf: () => "LinkedIn", assistant: () => "Claude", registration: () => null, program: () => "Codex", limit: ({ key }) => (key === "class" ? { label: "Messages", window: "utcDay" } : null) };

const base = { account: "alex", before: "r-1", after: "r-2", at: DateTime.makeUnsafe("2026-12-24T09:00:00.000Z"), by: { kind: "owner" }, reverses: null } as const;

const limit = (change: string, more: object = {}) => ({ ...base, change, setting: "limit", action: "set", key: "class", name: "message", history: "retained", values: { before: 10, after: 20 }, isHead: true, ...more }) as ActivityChange;

const times = (change: string, more: object = {}) => ({ ...base, change, setting: "schedule", action: "setRule", ruleId: "r1", history: "retained", values: { before: {}, after: {} }, isHead: true, ...more }) as unknown as ActivityChange;

const all = (change: string, action: "replace" | "off") => times(change, { action, ruleId: null, history: "unsupported", values: undefined, isHead: undefined });

const entry = (change: ActivityChange, caller = "claude", at = 1) => ({ id: change.change, at, caller, setting: settingOf(change, names) });

const told = (pressed: ReturnType<typeof entry>, entries: ReadonlyArray<ReturnType<typeof entry>>) => outOfDateText(pressed, entries, (caller) => (caller === "claude" ? "Claude" : "You"), (at) => `at ${at}`).text;

describe("what a restore sends", () => {
  test("is the change and the revision after it, for the current value of a limit and of a rule", () => {
    expect([limit("c-1"), limit("c-2", { key: "day", name: null }), times("c-3")].map((change) => settingOf(change, names).undo)).toEqual([
      { account: "alex", change: "c-1", revision: "r-2", key: "class", name: "message", rule: null },
      { account: "alex", change: "c-2", revision: "r-2", key: "day", name: null, rule: null },
      { account: "alex", change: "c-3", revision: "r-2", key: null, name: null, rule: "r1" },
    ]);
  });

  test("is nothing for an old value, a restore, a change without kept values and one of all active times", () => {
    const changes = [limit("c-1", { isHead: false }), limit("c-2", { action: "restore" }), limit("c-3", { history: "capacity" }), all("c-4", "replace"), all("c-5", "off")];
    expect(changes.map((change) => settingOf(change, names).undo)).toEqual([null, null, null, null, null]);
  });
});

describe("the line of a restore that came too late", () => {
  const pressed = entry(limit("c-1"));

  test("names who changed the same limit last, to what, and when", () => {
    const other = entry(limit("c-3", { name: "invite", values: { before: 1, after: 2 } }), "claude", 9);
    expect(told(pressed, [other, entry(limit("c-2", { values: { before: 20, after: 15 } }), "claude", 5), pressed])).toBe("Claude changed this limit to 15 a day at 5, so nothing was restored.");
  });

  test("gives the caller whose name it holds, and none when it names nobody", () => {
    const callerOf = (entries: ReadonlyArray<ReturnType<typeof entry>>) => outOfDateText(pressed, entries, String, String).caller;
    expect([callerOf([entry(limit("c-2"), "claude", 5), pressed]), callerOf([pressed])]).toEqual(["claude", null]);
  });

  test("names nobody when the last change is the pressed one, is not loaded or has no values", () => {
    const unnamed = "This setting has changed since, so nothing was restored.";
    expect([told(pressed, [pressed]), told(pressed, []), told(pressed, [entry(limit("c-2", { history: "capacity" })), pressed])]).toEqual([unnamed, unnamed, unnamed]);
  });

  test("counts a change of all active times as a change of each rule, and one of another rule as none", () => {
    const rule = entry(times("c-1"), "claude", 1);
    const mine = entry(times("c-2"), "you", 4);
    expect([told(rule, [entry(all("c-3", "replace"), "claude", 7), mine, rule]), told(rule, [entry(times("c-4", { ruleId: "r2" }), "claude", 7), mine, rule])]).toEqual([
      "This setting has changed since, so nothing was restored.",
      "You changed these active times at 4, so nothing was restored.",
    ]);
  });
});

test("each end of a restore has its own kind, and only a clear failure has a text of its own", () => {
  const at = (path: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text: "It does not fit." }], paths: [path] });
  const ends = ([{ _tag: "SettingsConflict", read: "limit show" }, at("/account"), at("/limit"), { _tag: "OutcomeUnknown" }, { _tag: "StoreLocked" }] satisfies ReadonlyArray<CatalogError>).map(endOf);
  expect(ends.map(({ kind, text }) => [kind, text === null])).toEqual([["changed", true], ["disconnected", true], ["tooHigh", true], ["unanswered", true], ["failed", false]]);
  expect(ends.at(-1)?.text).toStartWith("This setting was not restored.");
});
