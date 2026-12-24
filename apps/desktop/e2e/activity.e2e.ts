import type { Page } from "@playwright/test";
import { account, enroll, reread } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

type Activity = MockedShell["activity"];

type Write = Activity["writes"][number];

const now = new Date(2026, 11, 24, 14, 45);

const at = (hours: number, minutes: number, daysAgo = 0) => new Date(2026, 11, 24 - daysAgo, hours, minutes).toISOString();

const [main, consulting] = [account("alex", "alex-morgan", "linkedin", "active"), account("consulting", "alex-morgan-consulting", "linkedin", "active")];

const claude = { entry: "stdio", profile: "claude" } as const;

const write = (attemptId: string, time: string, state: Write["state"] = "committed", more: Partial<Write> = {}): Write => ({
  attemptId,
  tool: "send_message",
  account: "alex",
  integration: "linkedin",
  by: claude,
  at: time,
  settledAt: state === "pending" ? null : time,
  state,
  ...more,
});

const limitChange = (change: string, time: string, before: number, after: number) =>
  ({ change, account: "alex", before: "r-1", after: "r-2", at: time, by: { kind: "owner" }, reverses: null, setting: "limit", action: "set", key: "class", name: "message", history: "retained", values: { before, after }, isHead: true }) as const;

const pause = { id: "d-1", at: at(12, 30), by: { kind: "owner", face: "interface" }, action: "account pause", target: "alex", outcome: { kind: "returned", state: "paused" } } as const;

const change = (page: Page, next: Partial<Activity>) =>
  page.evaluate((next) => {
    window.ownmcpShell.activity = { ...window.ownmcpShell.activity, ...next };
  }, next);

const open = async (page: Page, activity: Partial<Activity>, accounts: MockedShell["access"]["accounts"] = [main], location = "/activity") => {
  await page.clock.install({ time: now });
  await page.goto(location);
  await enroll(page, accounts);
  await page.evaluate(() => {
    window.ownmcpShell.profiles = [{ id: "claude", label: "Claude", desktopControl: true }, { id: "chatgpt", label: "ChatGPT", desktopControl: false }];
  });
  await change(page, activity);
  await running(page);
};

const headings = (page: Page) => page.locator("[data-part=group] h2");

const rows = (page: Page) => page.locator("[data-entry]");

const details = (page: Page, sentence: string) => page.getByRole("button", { name: `Details: ${sentence}`, exact: true });

const many = (count: number, state: Write["state"] = "committed") => Array.from({ length: count }, (_, index) => write(`w-${count - index}`, new Date(now.getTime() - (index + 1) * 60_000).toISOString(), state));

test("writes, changes and device actions stand in one order, by caller and day", async ({ page }) => {
  await open(page, {
    writes: [write("w-2", at(14, 12)), write("w-1", at(18, 22, 1), "maybe_committed", { by: { entry: "stdio", profile: "chatgpt" } })],
    changes: { alex: [limitChange("c-1", at(13, 58), 10, 20)] },
    device: [pause],
  });
  await expect(headings(page)).toHaveText(["Claude, today", "You, today", "ChatGPT, yesterday"]);
  await expect(rows(page)).toHaveText([/Used “Send message” on LinkedIn$/u, /Changed the LinkedIn limit for Messages from 10 to 20 a dayRestore$/u, /Paused the LinkedIn account$/u, /Used “Send message” on LinkedInUnclear$/u]);
  await expect(page.getByText("alex-morgan", { exact: true })).toHaveCount(0);
  await details(page, "Used “Send message” on LinkedIn").nth(1).click();
  await expect(rows(page).nth(3).locator("dl")).toHaveText("Accountalex-morganActionsend_messageResultOwnMCP could not confirm this. It may have gone through or not, so look on LinkedIn before you ask again.");
});

test("icons and sentences of all entries begin at one place, whatever the length of the time", async ({ page }) => {
  await open(page, { writes: [write("w-2", at(14, 12)), write("w-1", at(11, 5)), write("w-0", at(9, 1), "maybe_committed")] });
  await expect(rows(page)).toHaveCount(3);
  const places = await rows(page).evaluateAll((entries) =>
    entries.map((entry) => {
      const [time, icon, sentence] = [...entry.children].map((part) => part.getBoundingClientRect());
      return { icon: Math.round(icon?.left ?? 0), sentence: Math.round(sentence?.left ?? 0), apart: (time?.right ?? 0) <= (icon?.left ?? 0) && (icon?.right ?? 0) <= (sentence?.left ?? 0) };
    }),
  );
  const [first] = places;
  expect(places).toEqual([{ ...first, apart: true }, { ...first, apart: true }, { ...first, apart: true }]);
});

test("two accounts of one site stand on a second line, and an account that is gone has no identifier", async ({ page }) => {
  await open(page, { writes: [write("w-2", at(14, 12), "committed", { account: "consulting" }), write("w-1", at(14, 0), "committed", { account: "k3v9x2m7q4tz" })] }, [main, consulting]);
  await expect(rows(page).first()).toContainText("alex-morgan-consulting");
  await details(page, "Used “Send message” on LinkedIn").nth(1).click();
  await expect(rows(page).nth(1)).toContainText("an account that is no longer on this device");
  await expect(page.getByText("k3v9x2m7q4tz")).toHaveCount(0);
});

test("a running write gets its result with the next read, and one that did not happen names no reason", async ({ page }) => {
  await open(page, { writes: [write("w-2", at(14, 40), "pending"), write("w-1", at(14, 30), "rejected")] });
  await expect(rows(page)).toHaveText([/Using “Send message” on LinkedInRunning$/u, /Tried “Send message” on LinkedInNot done$/u]);
  await change(page, { writes: [write("w-2", at(14, 40)), write("w-1", at(14, 30), "rejected")] });
  await reread(page);
  await expect(rows(page).first()).toHaveText(/Used “Send message” on LinkedIn$/u);
  await details(page, "Tried “Send message” on LinkedIn").click();
  await expect(rows(page).nth(1)).toContainText("This did not go through, so nothing changed on LinkedIn.");
  await expect(page.locator("[data-location]").getByText(/paus/iu)).toHaveCount(0);
});

test("earlier entries come below the shown ones in groups of their own, and focus goes to the first of them when no more follow", async ({ page }) => {
  await open(page, { writes: many(25), device: [{ ...pause, at: at(14, 0) }] });
  await expect(rows(page)).toHaveCount(20);
  await expect(headings(page)).toHaveText(["Claude, today"]);
  const shown = await rows(page).evaluateAll((entries) => entries.map((entry) => entry.getAttribute("data-entry")));
  await page.getByRole("button", { name: "Show earlier" }).click();
  await expect(rows(page)).toHaveCount(26);
  await expect(headings(page)).toHaveText(["Claude, today", "Claude, today", "You, today"]);
  expect((await rows(page).evaluateAll((entries) => entries.map((entry) => entry.getAttribute("data-entry")))).slice(0, 20)).toEqual(shown);
  await expect(page.getByRole("button", { name: "Show earlier" })).toHaveCount(0);
  await expect(rows(page).nth(20).getByRole("button")).toBeFocused();
});

test("a later read keeps every entry that is shown and corrects an old one", async ({ page }) => {
  const writes = many(45, "not_sent");
  await open(page, { writes });
  await page.getByRole("button", { name: "Show earlier" }).click();
  await expect(rows(page)).toHaveCount(40);
  await change(page, { writes: [write("new", now.toISOString()), ...writes.map((held) => (held.attemptId === "w-10" ? { ...held, state: "committed" as const } : held))] });
  await reread(page);
  await expect(page.locator("[data-entry='writes w-10']")).toHaveText(/Used “Send message” on LinkedIn$/u);
  await expect(rows(page).first()).toHaveAttribute("data-entry", "writes new");
  await expect(page.locator("[data-entry='writes w-6']")).toBeVisible();
});

test("earlier entries that do not load say so, and the button tries again", async ({ page }) => {
  await open(page, { writes: many(25), refused: { "activity writes further": { _tag: "OutcomeUnknown" } } });
  const earlier = page.getByRole("button", { name: "Show earlier" });
  await earlier.click();
  await expect(page.getByRole("alert")).toHaveText("Earlier entries did not load.");
  await expect(rows(page)).toHaveCount(20);
  await change(page, { refused: {} });
  await earlier.click();
  await expect(rows(page)).toHaveCount(25);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a locked keyring leaves the actions of this device, and trying again after the unlock brings the rest", async ({ page }) => {
  const locked = { _tag: "StoreLocked", keyringLocked: true } as const;
  await open(page, { writes: [write("w-1", at(14, 12))], device: [pause], refused: { "activity writes": locked, "activity list": locked } });
  const notice = page.locator("[data-part=locked]");
  await expect(notice).toContainText("Your keyring is locked. Unlock it, then try again to see sent messages and changed settings.");
  await expect(rows(page)).toHaveText([/Paused the LinkedIn account$/u]);
  await change(page, { refused: {} });
  await notice.getByRole("button", { name: "Try again" }).click();
  await expect(notice).toHaveCount(0);
  await expect(rows(page)).toHaveCount(2);
  expect(await page.evaluate(() => window.ownmcpShell.requests.includes("storage show"))).toBe(true);
});

test("one part that does not load has its line, and the others stay", async ({ page }) => {
  await open(page, { writes: [write("w-1", at(14, 12))], device: [pause], refused: { "activity writes": { _tag: "OutcomeUnknown" } } });
  await expect(page.getByRole("alert")).toHaveText(/^Sent messages and other actions did not load\./u);
  await expect(rows(page)).toHaveText([/Paused the LinkedIn account$/u]);
  await expect(page.getByText("Nothing yet")).toHaveCount(0);
});

test("today turns into yesterday at midnight on the open page", async ({ page }) => {
  await open(page, { writes: [write("w-1", at(14, 12))] });
  await expect(headings(page)).toHaveText(["Claude, today"]);
  await page.clock.fastForward("09:16:00");
  await page.clock.runFor("01:01");
  await expect(headings(page)).toHaveText(["Claude, yesterday"]);
});

test("a journal that started anew says since when, in place of an empty page", async ({ page }) => {
  await open(page, { journalSince: at(9, 0, 2) });
  await expect(page.getByText("OwnMCP started this list anew on 22 December. Earlier messages are not in it.")).toBeVisible();
  await expect(page.getByText("Nothing yet")).toHaveCount(0);
});

const restoreOf = (page: Page, sentence: string) => page.getByRole("button", { name: `Restore: ${sentence}`, exact: true });

const restores = (page: Page) => page.evaluate(() => window.ownmcpShell.activity.restores);

const lowered = limitChange("c-1", at(13, 58), 10, 6);

test("a limit comes back with one click, by the id of its change and without a value, and focus goes to the new entry", async ({ page }) => {
  await open(page, { changes: { alex: [limitChange("c-2", at(14, 0), 3, 4), lowered].map((change, index) => (index === 0 ? { ...change, name: "invite" } : change)) } });
  await restoreOf(page, "Changed the LinkedIn limit for Messages from 10 to 6 a day").click();
  await expect(rows(page).first()).toContainText("Restored the LinkedIn limit for Messages to 10 a day");
  await expect(rows(page).first().getByRole("button", { name: /^Details/u })).toBeFocused();
  await expect(page.getByRole("button", { name: /^Restore: .*Messages/u })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Restore:/u })).toHaveCount(1);
  expect(await restores(page)).toEqual([{ account: "alex", key: "class", name: "message", expectedRevision: "r-2", reverses: "c-1" }]);
});

test("only the current value of a connected account has the button", async ({ page }) => {
  const { values: _values, isHead: _isHead, ...kept } = limitChange("c-3", at(13, 40), 1, 2);
  const unkept = { ...kept, history: "capacity" as const };
  await open(
    page,
    { changes: { alex: [{ ...lowered, isHead: false }, { ...limitChange("c-2", at(13, 50), 6, 10), action: "restore" as const, name: "invite" }, unkept], consulting: [{ ...lowered, change: "c-4", account: "consulting" }] } },
    [main, { ...consulting, state: "disconnected" }],
  );
  await expect(rows(page)).toHaveCount(4);
  await expect(page.getByRole("button", { name: /^Restore:/u })).toHaveCount(0);
});

test("a value that has changed since stays, and the entry says who changed it", async ({ page }) => {
  await open(page, { changes: { alex: [lowered] } });
  const button = restoreOf(page, "Changed the LinkedIn limit for Messages from 10 to 6 a day");
  await expect(button).toBeVisible();
  const later = { ...limitChange("c-2", at(14, 30), 6, 15), by: { kind: "assistant" as const, profile: "claude" } };
  await change(page, { changes: { alex: [later, { ...lowered, isHead: false }] } });
  await button.click();
  await expect(page.locator("[data-entry='settings alex c-1']").getByRole("status")).toHaveText(/^Claude changed this limit to 15 a day at (?:2:30\sPM|14:30), so nothing was restored\.$/u);
  await expect(button).toHaveCount(0);
  await expect(details(page, "Changed the LinkedIn limit for Messages from 10 to 6 a day")).toBeFocused();
  await change(page, { device: [pause] });
  await reread(page);
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByRole("status").filter({ hasText: "so nothing was restored" })).toHaveCount(1);
});

test("a restore without an answer goes out once, and the page shows what holds now", async ({ page }) => {
  await open(page, { changes: { alex: [lowered] }, refused: { restore: { _tag: "OutcomeUnknown" } } });
  const button = restoreOf(page, "Changed the LinkedIn limit for Messages from 10 to 6 a day");
  await button.click();
  await expect(button).toBeEnabled();
  await expect(button).toBeFocused();
  await expect(rows(page).first().getByRole("status")).toHaveCount(0);
  await reread(page);
  expect(await restores(page)).toHaveLength(1);
});

for (const [why, refusal, text] of [
  ["a value above today's maximum", { _tag: "InputInvalid", details: [{ origin: "core", text: "The limit exceeds the maximum." }], paths: ["/limit"] }, "The highest value for this limit is lower now, so nothing was restored."],
  ["an account that was disconnected meanwhile", { _tag: "InputInvalid", details: [{ origin: "core", text: "This account is not connected." }], paths: ["/account"] }, "This account is disconnected, so nothing was restored."],
  ["a store that is locked", { _tag: "StoreLocked" }, "This setting was not restored. OwnMCP cannot open your data. Quit OwnMCP and open it again."],
] satisfies ReadonlyArray<readonly [string, Activity["refused"][string], string]>)
  test(`${why} is not restored, and the entry says why`, async ({ page }) => {
    await open(page, { changes: { alex: [lowered] }, refused: { restore: refusal } });
    await page.getByRole("button", { name: /^Restore:/u }).click();
    await expect(rows(page).first().getByRole("status")).toHaveText(text);
  });

const two: Partial<Activity> = {
  writes: [write("w-2", at(14, 12), "committed", { account: "consulting" }), write("w-1", at(14, 0))],
  changes: { alex: [limitChange("c-1", at(13, 58), 10, 20)], consulting: [{ ...limitChange("c-2", at(13, 50), 30, 40), account: "consulting" }] },
  device: [pause, { ...pause, id: "d-2", at: at(12, 0), target: "consulting" }, { id: "d-3", at: at(11, 0), by: { kind: "owner", face: "interface" }, action: "settings set", target: "autostart", wanted: true, outcome: { kind: "observed", value: true } }],
};

const names = (page: Page) => rows(page).evaluateAll((entries) => entries.map((entry) => entry.getAttribute("data-entry")));

test("the menu of an account opens its activity and no dialog, with the entries of this account from all three sources", async ({ page }) => {
  await open(page, two, [main, consulting]);
  await page.getByRole("link", { name: "Accounts" }).first().click();
  await page.locator("[data-location]").getByRole("link", { name: /alex-morgan-consulting/u }).click();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Show activity" }).click();
  await expect(page).toHaveURL(/\/activity\/consulting$/u);
  await expect(rows(page)).toHaveCount(3);
  expect(await names(page)).toEqual(["writes w-2", "settings consulting c-2", "device d-2"]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("[data-part=account]")).toHaveText("LinkedIn, alex-morgan-consulting");
  await expect(rows(page).getByText("alex-morgan-consulting")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Activity", exact: true })).toHaveAttribute("aria-current", "page");
});

test("the cross brings the entries of all accounts back, and focus stays on the page", async ({ page }) => {
  await open(page, two, [main, consulting], "/activity/consulting");
  await page.getByRole("link", { name: "Show the activity of all accounts" }).click();
  await expect(rows(page)).toHaveCount(7);
  await expect(page.locator("[data-part=account]")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Activity" })).toBeFocused();
});

test("an account that is gone says so, and keeps what was sent with it", async ({ page }) => {
  await open(page, { ...two, writes: [write("w-9", at(14, 12), "committed", { account: "k3v9x2m7q4tz" })] }, [main], "/activity/k3v9x2m7q4tz");
  await expect(page.getByText("This account is no longer in OwnMCP. What was sent with it stays in this list.")).toBeVisible();
  expect(await names(page)).toEqual(["writes w-9"]);
  await expect(page.locator("[data-part=account]")).toHaveText("An account that is no longer on this device");
  await expect(page.getByText("k3v9x2m7q4tz")).toHaveCount(0);
  await page.goto("/activity/nobody");
  await running(page);
  await expect(page.getByText("This account is no longer in OwnMCP.")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

for (const width of [1120, 390]) {
  test(`a long page has no part outside a window of ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await open(page, { writes: [write("w-1", at(14, 12), "maybe_committed", { account: "consulting" })], changes: { alex: [limitChange("c-1", at(13, 58), 10, 20)] } }, [main, consulting]);
    await details(page, "Used “Send message” on LinkedIn").click();
    await settle(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    for (const row of await rows(page).all()) await expect(row).toBeInViewport({ ratio: 1 });
  });
}
