import type { Locator, Page } from "@playwright/test";
import { account, enroll, enter, set } from "./accounts.ts";
import { alex, allowed, assistant } from "./assistants.ts";
import { expect, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";
import { workplace } from "./workplace.ts";

test.use({ timezoneId: "Europe/Berlin" });

type Limits = MockedShell["limits"];

type Schedule = MockedShell["schedule"];

const evening = "2026-12-24T19:00:00.000Z";

const midnight = "2026-12-24T23:00:00.000Z";

const at = (time: string) => ({ at: new Date(`${time}:00+01:00`).toISOString(), local: time, offset: "+01:00" });

const closed: Schedule = {
  on: true,
  rules: [
    {
      id: "r1",
      revision: "r1.1",
      rule: { weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"], start: "08:00", end: "18:00", zone: "Europe/Berlin", interval: 1, anchor: "2026-01-05" },
      next: { opensAt: at("2026-12-25T08:00"), closesAt: at("2026-12-25T18:00") },
    },
  ],
  closedDates: [],
  revision: "schedule.1",
  from: evening,
  unread: null,
  refused: null,
};

const open: Schedule = { ...closed, on: false };

const limits = (messages: number, day: number): Limits => ({
  rows: [
    { key: "class", name: "message", label: "Messages", window: "utcDay", configured: { limit: 20, revision: "message.1" }, maximum: 50, spent: messages, resetAt: midnight },
    { key: "class", name: "invite", label: "Connection requests", window: "utcWeek", configured: { limit: 100, revision: "invite.1" }, maximum: 200, resetAt: "2026-12-28T00:00:00.000Z" },
    { key: "day", name: null, label: null, window: "day", configured: { limit: 200, revision: "day.1" }, maximum: 2000, spent: day, resetAt: midnight },
  ],
  unread: null,
  refused: null,
});

const badge = (page: Page, selector: string) => page.locator(`[data-account="${selector}"] [data-slot=badge]`);

const dot = (badge: Locator) => badge.locator("span[aria-hidden]").evaluate((dot) => getComputedStyle(dot).backgroundColor);

const start = async (page: Page, path: string, accounts: MockedShell["access"]["accounts"], change: Parameters<typeof set>[1], time = evening) => {
  await page.clock.install({ time });
  await page.goto(path);
  await enroll(page, accounts);
  await set(page, { schedule: open, ...change });
  await running(page);
};

const reads = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((tag) => tag === "schedule show").length);

const assist = { profiles: [assistant("claude-code")], grants: allowed("claude-code") };

const unread = { _tag: "StoreLocked" } as const;

test("the list names why no action of a connected account can run, grey and without a button", async ({ page }) => {
  await start(
    page,
    "/accounts",
    [account("runs", "one-kind-used", "linkedin", "active"), account("closed", "closed", "linkedin", "active"), account("used", "used", "linkedin", "active"), account("out", "out", "linkedin", "signedOut"), account("rests", "rests", "linkedin", "paused")],
    { ownLimits: { runs: limits(20, 20), used: limits(3, 200), out: limits(3, 200), rests: limits(3, 200) }, ownSchedules: { closed, out: closed, rests: closed } },
  );
  await expect(badge(page, "closed")).toHaveText("Back at 08:00");
  await expect(badge(page, "used")).toHaveText("Limit reached");
  for (const [selector, word] of [["runs", "Connected"], ["out", "Signed out"], ["rests", "Paused"]] as const) await expect(badge(page, selector)).toHaveText(word);
  const grey = await dot(badge(page, "rests"));
  expect([await dot(badge(page, "closed")), await dot(badge(page, "used"))]).toEqual([grey, grey]);
  expect(await dot(badge(page, "runs"))).not.toBe(grey);
  await expect(page.locator("[data-account=closed], [data-account=used]").locator("[data-part=step]").getByRole("button")).toHaveCount(0);
});

test("each word leaves at its moment, while the engine does not answer", async ({ page }) => {
  await start(page, "/accounts", [account("closed", "closed", "linkedin", "active"), account("used", "used", "linkedin", "active")], { ownLimits: { used: limits(3, 200) }, ownSchedules: { closed } });
  await expect(badge(page, "closed")).toHaveText("Back at 08:00");
  await expect(badge(page, "used")).toHaveText("Limit reached");
  await set(page, { ownLimits: { closed: { ...limits(0, 0), unread }, used: { ...limits(0, 0), unread } }, ownSchedules: { closed: { ...closed, unread }, used: { ...closed, unread } } });
  for (const [selector, word, moment] of [["used", "Limit reached", midnight], ["closed", "Back at 08:00", "2026-12-25T07:00:00.000Z"]] as const) {
    await page.clock.fastForward(Date.parse(moment) - 3_000 - (await page.evaluate(() => Date.now())));
    await settle(page);
    await expect(badge(page, selector)).toHaveText(word);
    await page.clock.runFor(4_000);
    await expect(badge(page, selector)).toHaveText("Connected");
  }
});

test("a device that wakes reads at once, and not while the engine is paused", async ({ page }) => {
  await start(page, "/accounts", [account("closed", "closed", "linkedin", "active")], {});
  await expect(badge(page, "closed")).toHaveText("Connected");
  await expect.poll(() => reads(page)).toBe(1);
  await set(page, { schedule: closed });
  await page.clock.runFor(9_000);
  expect(await reads(page)).toBe(1);
  await page.clock.fastForward(30_000);
  await expect(badge(page, "closed")).toHaveText("Back at 08:00");
  expect(await reads(page)).toBe(2);
  await enter(page, "paused");
  await page.clock.fastForward(30_000);
  await settle(page);
  expect({ reads: await reads(page), refused: await page.evaluate(() => window.ownmcpShell.refused()) }).toEqual({ reads: 2, refused: 0 });
});

test("the page of an account follows its own limits and times", async ({ page }) => {
  await start(page, "/accounts/linkedin-1", alex, { limits: limits(3, 200) });
  const badge = page.locator("[data-location] [data-slot=badge]");
  await expect(badge).toHaveText("Limit reached");
  const use = page.getByRole("switch", { name: "Assistants and apps can use this account" });
  await expect(use).toBeChecked();
  await page.getByRole("slider", { name: "All actions together", exact: true }).press("End");
  await page.clock.runFor(2_000);
  await expect(badge).toHaveText("Connected");
  await set(page, { schedule: closed });
  await page.clock.runFor(60_000);
  await expect(badge).toHaveText("Back at 08:00");
  await use.click();
  await expect(badge).toHaveText("Paused");
  await use.click();
  await expect(badge).toHaveText("Back at 08:00");
  await page.getByRole("switch", { name: "Only act at these times" }).click();
  await expect(badge).toHaveText("Connected");
});

test.describe("the icon of a site on the page Assistants", () => {
  const word = (page: Page) => page.locator("[data-slot=tooltip-content]").filter({ visible: true });

  for (const { name, second, label, says } of [
    { name: "is light while its only account is outside its times", second: [], label: "LinkedIn, back at 08:00", says: "Back at 08:00" },
    { name: "stays dark while another account runs", second: [account("linkedin-2", "other", "linkedin", "active")], label: "LinkedIn", says: null },
    { name: "names the account that needs the person first", second: [account("linkedin-2", "other", "linkedin", "signedOut")], label: "LinkedIn, signed out", says: "Signed out" },
  ] as const) {
    test(name, async ({ page }) => {
      const accounts = [...alex, ...second];
      await start(page, "/assistants", accounts, { ownSchedules: { "linkedin-1": closed }, ...assist });
      await expect.poll(() => reads(page)).toBe(accounts.filter(({ state }) => state === "active").length);
      await settle(page);
      const icon = page.locator("[data-location]").getByRole("listitem").getByLabel(label, { exact: true });
      await expect(icon).toBeVisible();
      if (says === null) return;
      await icon.hover();
      await page.clock.runFor(1_000);
      await expect(word(page)).toHaveText(says);
    });
  }

  test("turns dark at the opening, and its word returns only on hover", async ({ page }) => {
    await start(page, "/assistants", alex, { schedule: closed, ...assist }, "2026-12-25T06:59:50.000Z");
    const entry = page.locator("[data-location]").getByRole("listitem");
    await entry.getByLabel("LinkedIn, back at 08:00", { exact: true }).hover();
    await page.clock.runFor(1_000);
    await expect(word(page)).toHaveText("Back at 08:00");
    await page.clock.runFor(12_000);
    await expect(entry.getByRole("img", { name: "LinkedIn", exact: true })).toBeVisible();
    await expect(word(page)).toHaveCount(0);
    await page.mouse.move(0, 0);
    const used = limits(3, 200);
    await set(page, { limits: { ...used, rows: used.rows.map((row) => ({ ...row, resetAt: "2026-12-25T23:00:00.000Z" })) } });
    await page.clock.runFor(60_000);
    await expect(entry.getByLabel("LinkedIn, limit reached", { exact: true })).toBeVisible();
    await expect(word(page)).toHaveCount(0);
  });
});

test.describe("the page of an assistant", () => {
  test.use({ given: workplace });

  test("shows the word beside the account, and nothing once it runs", async ({ page }) => {
    await page.clock.install({ time: "2026-12-25T06:59:50.000Z" });
    await page.goto("/assistant/claude-desktop");
    await set(page, { schedule: closed });
    await running(page);
    const row = page.locator('[data-account="linkedin/alex-morgan"]');
    await expect(row.locator("[data-slot=badge]")).toHaveText("Back at 08:00");
    await page.clock.runFor(12_000);
    await expect(row.locator("[data-slot=badge]")).toHaveCount(0);
  });
});
