import type { Page } from "@playwright/test";
import { account, enroll, heldReplies, release, reread, set } from "./accounts.ts";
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

test("the private network switch names the command line where it was used there", async ({ page }) => {
  const turned = (id: string, time: string, face: "interface" | "command", wanted: boolean, outcome: { readonly kind: "returned"; readonly state: "starting" | "off" } | { readonly kind: "failed"; readonly error: string }) =>
    ({ id, at: time, by: { kind: "owner", face }, action: "tailscale route", target: "private_network", wanted, outcome }) as const;
  await open(page, {
    device: [
      turned("d-3", at(14, 20), "interface", true, { kind: "returned", state: "starting" }),
      turned("d-2", at(13, 58), "command", false, { kind: "returned", state: "off" }),
      turned("d-1", at(13, 40), "interface", true, { kind: "failed", error: "NotSaved" }),
    ],
  });
  await expect(headings(page)).toHaveText(["You, today"]);
  await expect(rows(page)).toHaveText([/Turned on “Tailscale HTTPS”$/u, /Turned off “Tailscale HTTPS” on the command line$/u, /Tried to turn on “Tailscale HTTPS”Did not finish$/u]);
  await expect(rows(page).locator("[data-icon]").first()).toBeVisible();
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

const storesIn = (state: "ready" | "locked") => (["journal", "settings", "accounts", "account_list"] as const).map((store) => ({ store, state: store === "account_list" ? "ready" : state, restartFirst: false, canRenew: false, reason: null, renewedAt: null }) as const);

test("a locked keyring leaves the actions of this device, and trying again after the unlock brings the rest", async ({ page }) => {
  const locked = { _tag: "StoreLocked", keyringLocked: true } as const;
  await open(page, { writes: [write("w-1", at(14, 12))], device: [pause], refused: { "activity writes": locked, "activity list": locked } });
  await set(page, { stores: storesIn("locked") });
  await reread(page);
  const notice = page.locator("[data-part=locked]");
  await expect(notice).toContainText("Your keyring is locked. Unlock it, then try again.");
  await expect(page.locator("[data-location]").getByRole("alert")).toHaveCount(1);
  await expect(rows(page)).toHaveText([/Paused the LinkedIn account$/u]);
  await expect(page.getByText("Nothing yet")).toHaveCount(0);
  await change(page, { refused: {} });
  await set(page, { stores: storesIn("ready") });
  await notice.getByRole("button", { name: "Try again" }).click();
  await expect(notice).toHaveCount(0);
  await expect(rows(page)).toHaveCount(2);
});

for (const refusal of [{ _tag: "OutcomeUnknown" }, { _tag: "StoreRefused" }] as const) {
  test(`one part that does not load has its line, and the others stay (${refusal._tag})`, async ({ page }) => {
    await open(page, { writes: [write("w-1", at(14, 12))], device: [pause], refused: { "activity writes": refusal } });
    await expect(page.getByRole("alert")).toHaveText(/^Actions of assistants did not load\./u);
    await expect(rows(page)).toHaveText([/Paused the LinkedIn account$/u]);
    await expect(page.getByText("Nothing yet")).toHaveCount(0);
  });
}

test("an assistant that is gone has a small letter inside a sentence and a capital in a heading", async ({ page }) => {
  const person = { kind: "owner", face: "interface" } as const;
  const gone = "k3v9x2";
  await open(page, {
    device: [
      { id: "d-3", at: at(14, 12), by: person, action: "client group", target: gone, wanted: true, outcome: { kind: "observed", value: true } },
      { id: "d-2", at: at(14, 0), by: person, action: "client grant", target: { entry: "stdio", profile: gone }, outcome: { kind: "saved" } },
      { ...pause, by: { kind: "assistant", profile: gone } },
    ],
  });
  await expect(headings(page)).toHaveText(["You, today", "An assistant that is no longer on this device, today"]);
  await expect(rows(page).locator("p")).toHaveText(["Turned on “Change OwnMCP settings” for an assistant that is no longer on this device", "Changed what an assistant that is no longer on this device can use", "Paused the LinkedIn account"]);
});

test("an assistant has the name and the logo of its program, and one that is gone has no identifier", async ({ page }) => {
  const by = (profile: string) => ({ by: { entry: "stdio", profile } }) as const;
  await open(page, { writes: [write("w-4", at(14, 12), "committed", by("claude-code")), write("w-3", at(14, 0), "committed", by("codex-cli")), write("w-2", at(13, 0), "committed", by("chatgpt")), write("w-1", at(12, 0), "committed", by("k3v9x2"))] });
  await expect(headings(page)).toHaveText(["Claude Code, today", "Codex, today", "ChatGPT, today", "An assistant that is no longer on this device, today"]);
  const logos = await headings(page).locator("[data-slot=integration-logo]").evaluateAll((held) => held.map((logo) => getComputedStyle(logo).getPropertyValue("--logo")));
  expect(new Set(logos).size).toBe(3);
  expect(logos[2]).toBe(logos[3]);
});

const remote = { issuer: "https://macbook-pro.tail7f3k.ts.net", clientId: "claude".padEnd(22, "0") };

const register = (page: Page, name: string, unread: MockedShell["registrationsUnread"] = null) =>
  page.evaluate(
    ({ remote, name, unread }) => {
      window.ownmcpShell.registrations = [{ ...remote, name, registeredAt: "2026-12-03T18:12:00.000Z", signedInAt: "2026-12-03T18:12:00.000Z", desktopControl: false, recording: true }];
      window.ownmcpShell.registrationsUnread = unread;
    },
    { remote, name, unread },
  );

const arrival = { id: "d-1", at: at(14, 31), by: { kind: "registration", ...remote }, action: "first sign-in", target: { clientId: remote.clientId, name: "Claude Code (ownmcp)" }, outcome: { kind: "signed_in" } } as const;

const overNetwork = { writes: [write("w-2", at(14, 33), "committed", { by: { entry: "tailscale", ...remote } }), write("w-1", at(18, 12, 1), "committed", { by: { entry: "tailscale", ...remote, clientId: "gone".padEnd(22, "0") } })], device: [arrival] };

test("an assistant on the private network stands under its quoted name with its first sign-in, and one that is gone under none", async ({ page }) => {
  await open(page, overNetwork);
  await register(page, "Claude Code (ownmcp)");
  await reread(page);
  await expect(headings(page)).toHaveText(["“Claude Code (ownmcp)”, today", "An assistant, yesterday"]);
  await expect(headings(page).locator("bdi")).toHaveText(["Claude Code (ownmcp)"]);
  await expect(rows(page)).toHaveText([/Used “Send message” on LinkedIn$/u, /Signed in over the private network$/u, /Used “Send message” on LinkedIn$/u]);
  const logos = await headings(page).locator("[data-slot=integration-logo]").evaluateAll((held) => held.map((logo) => getComputedStyle(logo).getPropertyValue("--logo")));
  expect(new Set(logos).size).toBe(1);
  await details(page, "Signed in over the private network").press("Enter");
  await expect(rows(page).nth(1).locator("dl")).toHaveText("Actionfirst sign-inResultDone");
});

test("an assistant on the private network has no name while the names were never read", async ({ page }) => {
  await open(page, {});
  await register(page, "Claude Code (ownmcp)", "locked");
  await change(page, { ...overNetwork, device: [arrival, { id: "d-2", at: at(14, 0), by: { kind: "owner", face: "interface" }, action: "client grant", target: { entry: "tailscale", ...remote }, outcome: { kind: "saved" } }] });
  await reread(page);
  await expect(headings(page)).toHaveText(["An assistant, today", "You, today", "An assistant, yesterday"]);
  await expect(rows(page).nth(2)).toHaveText(/Changed what an assistant can use$/u);
  await register(page, "Claude Code (ownmcp)");
  await reread(page);
  await expect(headings(page).first()).toHaveText("“Claude Code (ownmcp)”, today");
  await expect(rows(page).nth(2).locator("bdi")).toHaveText("Claude Code (ownmcp)");
  await expect(details(page, "Changed what “Claude Code (ownmcp)” can use")).toBeVisible();
});

test("a removed assistant keeps its name in the entry of its removal", async ({ page }) => {
  const removal = (id: string, time: string, target: { readonly clientId: string; readonly name?: string }) => ({ id, at: time, by: { kind: "owner", face: "interface" }, action: "client remove", target, outcome: { kind: "removed" } }) as const;
  await open(page, { device: [removal("d-2", at(11, 12), { clientId: remote.clientId, name: "Codex" }), removal("d-1", at(11, 5), { clientId: remote.clientId })] });
  await expect(rows(page)).toHaveText([/Removed “Codex”$/u, /Removed an assistant$/u]);
  await expect(rows(page).locator("bdi")).toHaveText(["Codex"]);
});

test("a long name leaves the day of its heading in the window, on one line", async ({ page }) => {
  await open(page, overNetwork);
  await register(page, "Research helper with a very long name ".repeat(8).trim());
  await reread(page);
  const heading = headings(page).first();
  for (const width of [1120, 390]) {
    await page.setViewportSize({ width, height: 720 });
    await settle(page);
    const day = heading.getByText(", today", { exact: true });
    await expect(day).toBeInViewport({ ratio: 1 });
    expect(await day.evaluate((shown) => shown.scrollWidth - shown.clientWidth)).toBe(0);
    expect((await heading.boundingBox())?.height).toBeLessThanOrEqual(20);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  }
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
  await expect(page.getByText("OwnMCP started this list anew on 22 December. Earlier entries are not in it.")).toBeVisible();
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

for (const [what, by, more, said] of [
  ["a new value", { kind: "assistant", profile: "claude" }, { values: { before: 6, after: 15 } }, "Claude changed this limit to 15 a day"],
  ["the same restore", { kind: "assistant", profile: "claude" }, { action: "restore", reverses: "c-1", values: { before: 6, after: 10 } }, "Claude changed this limit to 10 a day"],
  ["a new value of an assistant on the private network", { kind: "registration", ...remote }, { values: { before: 6, after: 15 } }, "“Claude Code (ownmcp)” changed this limit to 15 a day"],
  ["a new value of an assistant that is gone", { kind: "assistant", profile: "k3v9x2" }, { values: { before: 6, after: 15 } }, "An assistant that is no longer on this device changed this limit to 15 a day"],
] as const)
  test(`${what} came first, so nothing changes, and the entry says who did it`, async ({ page }) => {
    await open(page, { changes: { alex: [lowered] } });
    await register(page, "Claude Code (ownmcp)");
    const button = restoreOf(page, "Changed the LinkedIn limit for Messages from 10 to 6 a day");
    await expect(button).toBeVisible();
    await change(page, { changes: { alex: [{ ...limitChange("c-2", at(14, 30), 6, 15), by, ...more }, { ...lowered, isHead: false }] } });
    await button.click();
    const line = page.locator("[data-entry='settings alex c-1']").getByRole("status");
    await expect(line).toHaveText(/ at (?:2:30\sPM|14:30), so nothing was restored\.$/u);
    await expect(line).toContainText(said);
    await expect(button).toHaveCount(0);
    await expect(details(page, "Changed the LinkedIn limit for Messages from 10 to 6 a day")).toBeFocused();
    await change(page, { device: [pause] });
    await reread(page);
    await expect(rows(page)).toHaveCount(3);
    await expect(line).toHaveCount(1);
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
  device: [pause, { ...pause, id: "d-2", at: at(12, 0), target: "consulting" }, { id: "d-3", at: at(11, 0), by: { kind: "owner", face: "interface" }, action: "settings set", target: "autostart", wanted: true, outcome: { kind: "observed", value: true } }, { id: "d-4", at: at(10, 0), by: { kind: "assistant", profile: "claude" }, action: "client connect", target: "codex-cli", profile: "chatgpt", outcome: { kind: "returned", state: "applied" } }],
};

const names = (page: Page) => rows(page).evaluateAll((entries) => entries.map((entry) => entry.getAttribute("data-entry")));

test("the menu of an account opens its activity and no dialog, with the entries of this account from all three sources", async ({ page }) => {
  await open(page, two, [main, consulting]);
  await page.getByRole("link", { name: "Integrations" }).first().click();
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
  await expect(rows(page)).toHaveCount(8);
  await expect(page.locator("[data-part=account]")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Activity" })).toBeFocused();
});

test("a restore on the page of one account goes out for this account, and focus goes to its new entry", async ({ page }) => {
  await open(page, two, [main, consulting], "/activity/consulting");
  await restoreOf(page, "Changed the LinkedIn limit for Messages from 30 to 40 a day").click();
  await expect(rows(page)).toHaveCount(4);
  await expect(rows(page).first()).toContainText("Restored the LinkedIn limit for Messages to 30 a day");
  await expect(rows(page).first().getByRole("button", { name: /^Details/u })).toBeFocused();
  await expect(page.getByRole("button", { name: /^Restore:/u })).toHaveCount(0);
  expect(await restores(page)).toEqual([{ account: "consulting", key: "class", name: "message", expectedRevision: "r-2", reverses: "c-2" }]);
});

test("a restore during a read of one account brings its new entry and no entry of another account", async ({ page }) => {
  await open(page, two, [main, consulting], "/activity/consulting");
  await expect(rows(page)).toHaveCount(3);
  await set(page, { holding: ["activity device"] });
  await reread(page);
  await expect.poll(() => heldReplies(page)).toBe(1);
  await page.getByRole("button", { name: /^Restore:/u }).click();
  await expect.poll(() => restores(page)).toHaveLength(1);
  await settle(page);
  await release(page);
  await expect(rows(page).first()).toContainText("Restored the LinkedIn limit for Messages to 30 a day");
  await expect(rows(page)).toHaveCount(4);
});

test("an account is not called gone while the accounts do not load", async ({ page }) => {
  await page.goto("/activity/consulting");
  await enroll(page, [main, consulting]);
  await change(page, two);
  await set(page, { accountsFailing: { _tag: "OutcomeUnknown" } });
  await running(page);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.locator("[data-part=account]")).toHaveText("One account");
  await expect(page.getByText("This account is no longer in OwnMCP.")).toHaveCount(0);
});

test("an account that is gone says so, and keeps what was sent with it", async ({ page }) => {
  await open(page, { ...two, writes: [write("w-9", at(14, 12), "committed", { account: "k3v9x2m7q4tz" })] }, [main], "/activity/k3v9x2m7q4tz");
  await expect(page.getByText("This account is no longer in OwnMCP. What was done with it stays in this list.")).toBeVisible();
  expect(await names(page)).toEqual(["writes w-9"]);
  await expect(page.locator("[data-part=account]")).toHaveText("An account that is no longer on this device");
  await expect(page.getByText("k3v9x2m7q4tz")).toHaveCount(0);
  await page.goto("/activity/nobody");
  await running(page);
  await expect(page.getByText("This account is no longer in OwnMCP.", { exact: true })).toBeVisible();
  await expect(page.getByText("Nothing yet")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

const needs = (page: Page) => page.locator("[data-part=needs]").getByRole("listitem");

const signInRequests = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((sent) => sent === "account connect"));

for (const [state, says] of [
  ["signedOut", "You are signed out of LinkedIn"],
  ["checkpoint", "LinkedIn wants to confirm that it is you"],
] as const)
  test(`an account that is ${state} stands above the entries, leads to its page without a sign-in, and leaves when it is fine again`, async ({ page }) => {
    await open(page, two, [{ ...main, state }, consulting]);
    await expect(needs(page)).toHaveText([`${says}alex-morganOpen account`]);
    await expect(rows(page)).toHaveCount(8);
    const [need, first] = [await needs(page).boundingBox(), await headings(page).first().boundingBox()];
    expect((need?.y ?? 0) + (need?.height ?? 0)).toBeLessThan(first?.y ?? 0);
    await page.getByRole("link", { name: "Open account: alex-morgan", exact: true }).click();
    await expect(page).toHaveURL(/\/accounts\/alex$/u);
    await expect(page.locator("[data-sign-in=alex]").getByText(says, { exact: true })).toBeVisible();
    await settle(page);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await signInRequests(page)).toEqual([]);

    await page.getByRole("link", { name: "Activity", exact: true }).click();
    await expect(needs(page)).toHaveCount(1);
    await enroll(page, [main, consulting]);
    await reread(page);
    await expect(needs(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(8);
  });

const inNeed = [{ ...main, state: "signedOut" }, { ...consulting, state: "paused" }, account("phone", "+1 415 555 0132", "whatsapp", "checkpoint"), account("old", "old-morgan", "whatsapp", "disconnected")] as const;

test("each account in need has an entry of its own, and the page of one account has only its entry", async ({ page }) => {
  await open(page, two, [...inNeed]);
  await expect(needs(page)).toHaveText(["You are signed out of LinkedInalex-morganOpen account", "WhatsApp wants to confirm that it is you+1 415 555 0132Open account"]);
  await page.goto("/activity/phone");
  await enroll(page, [...inNeed]);
  await running(page);
  await expect(needs(page)).toHaveText(["WhatsApp wants to confirm that it is youOpen account"]);
  await page.goto("/activity/consulting");
  await enroll(page, [...inNeed]);
  await running(page);
  await expect(page.locator("[data-part=account]")).toHaveText("LinkedIn, alex-morgan-consulting");
  await expect(needs(page)).toHaveCount(0);
});

test("no account is called signed out while the accounts do not load", async ({ page }) => {
  await open(page, two, [{ ...main, state: "signedOut" }]);
  await expect(needs(page)).toHaveText(["You are signed out of LinkedInOpen account"]);
  await set(page, { accountsFailing: { _tag: "OutcomeUnknown" } });
  await reread(page);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(needs(page)).toHaveCount(0);
  await set(page, { accountsFailing: null });
  await reread(page);
  await expect(needs(page)).toHaveCount(1);
});

for (const width of [1120, 390]) {
  test(`a long page has no part outside a window of ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await open(page, { writes: [write("w-1", at(14, 12), "maybe_committed", { account: "consulting" })], changes: { alex: [limitChange("c-1", at(13, 58), 10, 20)] } }, [{ ...main, state: "checkpoint" }, consulting]);
    await details(page, "Used “Send message” on LinkedIn").click();
    await settle(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    for (const row of await rows(page).all()) await expect(row).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("link", { name: "Open account: alex-morgan", exact: true })).toBeInViewport({ ratio: 1 });
  });
}
