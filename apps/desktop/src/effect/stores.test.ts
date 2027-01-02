import { afterEach, describe, expect, test } from "bun:test";
import type { StoreName } from "@ownmcp.dev/contracts/errors";
import type { CheckedStore } from "@ownmcp.dev/contracts/storage";
import { Unlisted } from "@ownmcp.dev/contracts/unlisted";
import { DateTime, Schema } from "effect";
import { explainsList, hiddenOf, momentText, noticeOf, startedOf, usedText } from "./stores.ts";

type Change = Partial<Omit<CheckedStore, "store" | "renewedAt">> & { readonly renewedAt?: number };

const storesWith = (changes: Partial<Record<StoreName, Change>>): ReadonlyArray<CheckedStore> =>
  (["journal", "settings", "accounts", "account_list", ...(changes.registrations === undefined ? [] : (["registrations"] as const))] as const).map((store) => {
    const { renewedAt, ...change } = changes[store] ?? {};
    return { store, state: "ready", restartFirst: false, canRenew: false, reason: null, renewedAt: renewedAt === undefined ? null : DateTime.makeUnsafe(renewedAt), ...change };
  });

const missing = { state: "missing", canRenew: true } as const;

const at = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime();

const now = at(24, 15);

const until = (moment: number) => DateTime.makeUnsafe(moment);

describe("the one notice", () => {
  test("is absent while every store is open, and before the engine said anything", () => {
    expect([noticeOf(storesWith({})), noticeOf(null)]).toEqual([null, null]);
  });

  test.each<readonly [name: string, Parameters<typeof storesWith>[0], { readonly way: string | null; readonly again: boolean; readonly lost: ReadonlyArray<string> }]>([
    ["a file lost while OwnMCP runs wins over everything and has no button", { journal: { state: "missing", restartFirst: true }, settings: missing, accounts: { state: "locked" } }, { way: null, again: false, lost: [] }],
    ["a ready store that needs a restart has no button", { settings: { restartFirst: true } }, { way: null, again: false, lost: [] }],
    ["a locked key store wins over a missing file", { journal: missing, settings: { state: "locked" } }, { way: null, again: true, lost: [] }],
    ["a broken key offers neither a new store nor a fresh start", { journal: { state: "key_malformed" }, accounts: { state: "missing" } }, { way: "remove", again: true, lost: ["journal"] }],
    ["a broken key that needs a restart has no button", { journal: { state: "key_malformed", restartFirst: true } }, { way: null, again: false, lost: [] }],
    ["a missing register offers a fresh start, also beside a store that can be renewed", { journal: missing, accounts: { state: "missing" } }, { way: "fresh", again: false, lost: [] }],
    ["a missing list of accounts offers a fresh start", { account_list: { state: "missing" } }, { way: "fresh", again: false, lost: [] }],
    ["one store that can be renewed", { settings: { state: "unreadable", canRenew: true } }, { way: "without", again: true, lost: ["settings"] }],
    ["two stores that can be renewed", { journal: missing, settings: { state: "key_missing", canRenew: true } }, { way: "without", again: true, lost: ["journal", "settings"] }],
    ["a store that can be renewed beside one that cannot", { journal: { state: "missing" }, settings: missing }, { way: "without", again: true, lost: ["settings"] }],
    ["an unknown state offers a fresh start and a new try", { accounts: { state: "unknown" } }, { way: "fresh", again: true, lost: [] }],
    ["a lost store that cannot be renewed has no new start of its own", { journal: { state: "missing" } }, { way: "fresh", again: true, lost: [] }],
  ])("%s", (_, changes, expected) => {
    const notice = noticeOf(storesWith(changes));
    expect({ way: notice?.way, again: notice?.again, lost: notice?.lost.map(({ store }) => store) }).toMatchObject(expected);
  });

  const full = { state: "unknown", reason: "storage_full" } as const;

  test.each<readonly [name: string, Parameters<typeof storesWith>[0], string]>([
    ["a full disk beside a missing file", { journal: missing, settings: full }, "Make space, then try again."],
    ["a full disk beside a lost register", { journal: full, accounts: { state: "missing" } }, "Make space, then try again."],
    ["a full disk beside a broken key", { journal: full, accounts: { state: "key_malformed" } }, "Make space, then try again."],
    ["a full disk beside a file lost while OwnMCP runs", { journal: { state: "missing", restartFirst: true }, settings: full }, "Make space, then try again."],
  ])("names a known reason first, with nothing but a new try: %s", (_, changes, text) => {
    const notice = noticeOf(storesWith(changes));
    expect(notice).toMatchObject({ way: null, again: true, lost: [] });
    expect(notice?.text).toEndWith(text);
  });

  test.each<readonly [name: string, Parameters<typeof storesWith>[0]]>([
    ["behind a locked key store", { journal: { state: "locked", reason: "newer_version" }, settings: { state: "locked" } }],
    ["on a full disk", { journal: full, account_list: { state: "unknown", reason: "newer_version" } }],
  ])("leads from newer data to the newest version, without a new try: %s", (_, changes) => {
    const notice = noticeOf(storesWith(changes));
    expect(notice).toMatchObject({ way: "newest", again: false, lost: [] });
    expect(notice?.text).toEndWith("Update OwnMCP, then open it again.");
  });

  test.each<readonly [name: string, Change, { readonly way: string | null; readonly again: boolean; readonly lost: ReadonlyArray<string> }, string]>([
    ["a missing file offers a new one", missing, { way: "without", again: true, lost: ["registrations"] }, "The file with the assistants on your private network is missing from your device. If you moved it, put it back, then try again."],
    ["a file lost while OwnMCP runs asks for a restart", { state: "missing", restartFirst: true }, { way: null, again: false, lost: [] }, "If you moved it, put it back, then open OwnMCP again."],
    ["a damaged file offers a new one", { state: "unreadable", canRenew: true }, { way: "without", again: true, lost: ["registrations"] }, "The file with the assistants on your private network is damaged, or its key does not fit."],
    ["a broken key is named by its data", { state: "key_malformed" }, { way: "remove", again: true, lost: ["registrations"] }, "so OwnMCP cannot open the assistants on your private network."],
    ["an unknown state never offers to start fresh, which would lose the accounts", { state: "unknown" }, { way: null, again: true, lost: [] }, "Quit OwnMCP and open it again. Your data stays as it is."],
  ])("speaks of the assistants on the private network: %s", (_, change, expected, text) => {
    const notice = noticeOf(storesWith({ registrations: change }));
    expect({ way: notice?.way, again: notice?.again, lost: notice?.lost.map(({ store }) => store) }).toMatchObject(expected);
    expect(notice?.text).toEndWith(text);
  });

  test.each<readonly [name: string, Pick<CheckedStore, "state" | "reason">, { readonly text: string; readonly again: boolean }]>([
    ["asks for a restart", { state: "missing", reason: null }, { text: "OwnMCP cannot use a file with your data right now. Quit OwnMCP and open it again.", again: false }],
    ["gives the reason the engine gave", { state: "unknown", reason: "storage_full" }, { text: "Your device has no room for the data of OwnMCP. Make space, then try again.", again: true }],
  ])("for a closed store of a newer version alone %s, and offers no new file", (_, change, expected) => {
    const newer: CheckedStore = { store: Schema.decodeSync(Unlisted)("drafts"), restartFirst: false, canRenew: true, renewedAt: null, ...change };
    expect(noticeOf([...storesWith({}), newer])).toMatchObject({ ...expected, way: null, lost: [] });
    expect(noticeOf([newer, ...storesWith({ journal: missing })])?.lost.map(({ store }) => store)).toEqual(["journal"]);
  });

  test("speaks of the accounts first, and leaves their limits shown beside a lost list of assistants", () => {
    expect([noticeOf(storesWith({ journal: missing, registrations: missing }))?.lost.map(({ store }) => store), hiddenOf(storesWith({ registrations: missing }))]).toEqual([["journal"], null]);
  });

  test("says for one day that the assistants on the private network have to sign in again", () => {
    const seen = (hours: number) => startedOf(storesWith({ registrations: { renewedAt: now - hours * 3_600_000 } }), { now, spent: null, onAccount: false })?.text ?? null;
    expect([seen(23), seen(25)]).toEqual(["Each assistant on your private network has to sign in again.", null]);
  });

  test("explains why the accounts cannot be read only when it speaks of their list", () => {
    const lists: ReadonlyArray<Parameters<typeof storesWith>[0]> = [
      { accounts: { state: "missing" }, account_list: { state: "missing" } },
      { journal: full, account_list: full },
      { account_list: { state: "unknown" } },
      { journal: missing, account_list: { state: "unknown" } },
      { journal: { state: "unknown", reason: "newer_version" }, account_list: full },
    ];
    expect(lists.map((changes) => explainsList(storesWith(changes)))).toEqual([true, true, false, false, false]);
  });
});

test.each<readonly [Parameters<typeof storesWith>[0], string]>([
  [{ settings: { state: "key_malformed" } }, "has an entry of OwnMCP that is not a key, so OwnMCP cannot open your limits and active times."],
  [{ journal: { state: "key_malformed" }, settings: { state: "key_malformed" } }, "has entries of OwnMCP that are not keys, so OwnMCP cannot open your limits, your active times and the record of sent messages."],
  [{ journal: { state: "key_malformed" }, accounts: { state: "key_malformed" } }, "has entries of OwnMCP that are not keys, so OwnMCP cannot open the file that links your accounts to their sign-ins and saved data, and the record of sent messages and used limits."],
])("a broken key is named by the data behind it", (changes, text) => {
  expect(noticeOf(storesWith(changes))?.text).toEndWith(text);
});

test("the page of an account says which part is not shown and why", () => {
  expect([hiddenOf(storesWith({ journal: missing }))?.title, hiddenOf(storesWith({ journal: missing, settings: missing }))?.title, hiddenOf(storesWith({ account_list: { state: "missing" } }))]).toEqual(["The limits of this account did not load.", "The limits and active times of this account did not load.", null]);
});

describe("a moment", () => {
  test("is today, tomorrow, a weekday or a date", () => {
    expect([at(24, 23), at(25, 1), at(28, 1), at(31, 1)].map((moment) => momentText(moment, now, "on "))).toEqual(["today at 23:00", "tomorrow at 01:00", "on Monday at 01:00", "on 31 December at 01:00"]);
  });

  describe.each(["Asia/Taipei", "America/Los_Angeles"])("on a device in %s", (zone) => {
    const before = process.env["TZ"] ?? "UTC";

    afterEach(() => {
      process.env["TZ"] = before;
    });

    test("counts days by its own calendar", () => {
      process.env["TZ"] = zone;
      expect([momentText(at(24, 23), at(24, 0)), momentText(at(25, 0), at(24, 23))].map((text) => text.split(" ")[0])).toEqual(["today", "tomorrow"]);
    });
  });
});

describe("the used limits before a new record", () => {
  test("name the last daily limit and the weekly one", () => {
    expect(usedText([{ window: "utcDay", until: until(at(25, 1)) }, { window: "day", until: until(at(25, 2)) }, { window: "utcWeek", until: until(at(28, 1)) }], now)).toBe(
      "Every limit counts as used up until it resets. Assistants can use your accounts again tomorrow at 02:00. Weekly limits reset on Monday at 01:00.",
    );
  });

  test("name no time that the engine did not give", () => {
    expect(usedText([], now)).toBe("Every limit counts as used up until it resets.");
  });
});

describe("the notice after a new start", () => {
  const journal = { renewedAt: now - 3_600_000 };

  test("stays for the record until the engine frees the daily limits", () => {
    const seen = (moment: number, spent: number | null) => startedOf(storesWith({ journal }), { now: moment, spent, onAccount: false })?.text ?? null;
    expect([seen(now, at(25, 1)), seen(at(25, 2), at(25, 1)), seen(now, null)]).toEqual(["Every limit counts as used up until it resets. Assistants can use your accounts again tomorrow at 01:00.", null, null]);
  });

  test("stays one day for the settings", () => {
    const seen = (hours: number) => startedOf(storesWith({ settings: { renewedAt: now - hours * 3_600_000 } }), { now, spent: null, onAccount: true })?.title ?? null;
    expect([seen(23), seen(25)]).toEqual(["OwnMCP started with new settings", null]);
  });

  test("says both together", () => {
    expect(startedOf(storesWith({ journal, settings: journal }), { now, spent: at(25, 1), onAccount: false })).toEqual({
      title: "OwnMCP started with new files",
      text: "Every limit counts as used up until it resets. Assistants can use your accounts again tomorrow at 01:00. After that, the limits that come with OwnMCP apply, and assistants can act at any time. Open an account to set your own limits.",
    });
  });
});
