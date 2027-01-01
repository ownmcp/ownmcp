import type { Page } from "@playwright/test";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import { account, enroll, heldReplies, lists, release, reread, set } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";
import { schedules } from "./schedules.ts";

const selector = "linkedin-1";

const workweek = "Monday to Friday, 08:00 to 18:00, Europe/Berlin";

const alex = (state: AccountState) => account(selector, "alex-morgan", "linkedin", state);

const view = (page: Page) => {
  const section = page.getByRole("region", { name: "Active times" });
  return {
    section,
    only: section.getByRole("switch", { name: "Only act at these times" }),
    rows: section.getByRole("listitem"),
    hint: page.getByText("Tell your assistant", { exact: true }),
  };
};

const change = (page: Page, next: Partial<MockedShell["schedule"]>) =>
  page.evaluate((next) => {
    window.ownmcpShell.schedule = { ...window.ownmcpShell.schedule, ...next };
  }, next);

const sent = (page: Page) => page.evaluate(() => window.ownmcpShell.scheduleSets);

const stored = (page: Page) => page.evaluate(() => ({ on: window.ownmcpShell.schedule.on, ids: window.ownmcpShell.schedule.rules.map(({ id }) => id) }));

const asked = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((tag) => tag === "schedule show").length);

const open = async (page: Page, schedule: MockedShell["schedule"], state: AccountState = "active") => {
  await page.goto(`/accounts/${selector}`);
  await enroll(page, [alex(state)]);
  await change(page, schedule);
  await running(page);
  await expect(page.locator("[data-location] [data-slot=badge]")).toBeVisible();
  return view(page);
};

test.describe("the sentence of a rule", () => {
  test.describe("on a device in Taipei, where the next day has begun", () => {
    test.use({ timezoneId: "Asia/Taipei" });

    test("has the day and the time of the zone it names", async ({ page }) => {
      const { rows } = await open(page, schedules.openInBerlin);
      await expect(rows).toHaveText([`${workweek}Closes today at 18:00`]);
      await change(page, schedules.closedInBerlin);
      await reread(page);
      await expect(rows).toHaveText([`${workweek}Opens tomorrow at 08:00`]);
    });

    test("tells the day of an opening across the change to summer time", async ({ page }) => {
      const { rows } = await open(page, schedules.summerTime);
      await expect(rows).toHaveText(["Sunday, 08:00 to 18:00, Europe/BerlinOpens tomorrow at 08:00"]);
    });

    test("is followed by a closed date until that day is over in its zone", async ({ page }) => {
      const { rows } = await open(page, { ...schedules.closedInBerlin, closedDates: ["2026-12-24"] });
      await expect(rows).toHaveText([`${workweek}Opens tomorrow at 08:00`, "Closed on 24 December"]);
    });
  });

  for (const [name, schedule, text] of [
    ["that is open", schedules.open, `${workweek}Closes today at 18:00`],
    ["that opens on the next day", schedules.evening, `${workweek}Opens tomorrow at 08:00`],
    ["that opens after the weekend", schedules.weekend, `${workweek}Opens Monday at 08:00`],
    ["that opens in 6 days", schedules.inSixDays, "Wednesday, 08:00 to 18:00, Europe/BerlinOpens Wednesday at 08:00"],
    ["that opens in 7 days", schedules.inSevenDays, "Thursday, 08:00 to 18:00, Europe/BerlinOpens 31 December at 08:00"],
    ["of every second week", schedules.everyTwoWeeks, "Monday to Friday every 2 weeks, 08:00 to 18:00, Europe/BerlinOpens 4 January 2027 at 08:00"],
    ["that ends at midnight", schedules.untilMidnight, "Monday to Friday, 08:00 to 24:00, Europe/BerlinCloses today at 24:00"],
    ["that never closes", schedules.always, "Every day, 00:00 to 24:00, Europe/Berlin"],
  ] as const) {
    test(`${name} reads "${text}"`, async ({ page }) => {
      const { rows } = await open(page, schedule);
      await expect(rows).toHaveText([text]);
    });
  }

  test("names the actions it is for, in the order of the engine, and days that are not in a row one by one", async ({ page }) => {
    const { rows } = await open(page, schedules.kinds);
    await expect(rows).toHaveText([`Messages: ${workweek}Closes today at 18:00`, "Connection requests: Monday, Wednesday and Friday, 10:00 to 12:00, Europe/BerlinOpens tomorrow at 10:00"]);
  });

  test("is followed by the actions that no rule allows, only while the times are on", async ({ page }) => {
    const { rows } = await open(page, schedules.onlyMessages);
    await expect(rows).toHaveText([`Messages: ${workweek}Closes today at 18:00`, "Connection requests: never"]);
    await change(page, { on: false });
    await reread(page);
    await expect(rows).toHaveText([`Messages: ${workweek}`]);
  });
});

test.describe("the closed dates", () => {
  test("say why a rule opens later than its days, without the past ones and only while the times are on", async ({ page }) => {
    const { only, rows } = await open(page, schedules.holidays);
    await expect(rows).toHaveText([`${workweek}Opens Monday at 08:00`, "Closed on 24, 25 and 31 December"]);
    await only.click();
    await expect(rows).toHaveText([workweek]);
    await expect(only).not.toHaveAttribute("aria-readonly", "true");
    await only.click();
    await expect(rows).toHaveText([`${workweek}Opens Monday at 08:00`, "Closed on 24, 25 and 31 December"]);
  });

  for (const [dates, text] of [
    [["2026-12-24"], "Closed on 24 December"],
    [["2026-12-24", "2026-12-31", "2027-01-01"], "Closed on 24 and 31 December and 1 January 2027"],
    [["2026-12-24", "2026-12-25", "2026-12-31", "2027-01-01"], "Closed on 24, 25, 31 December and 1 more day"],
    [["2026-12-24", "2026-12-31", "2027-01-01", "2027-01-06", "2027-01-07"], "Closed on 24, 31 December, 1 January 2027 and 2 more days"],
  ] as const) {
    test(`read "${text}"`, async ({ page }) => {
      const { rows } = await open(page, { ...schedules.holidays, closedDates: dates });
      await expect(rows.last()).toHaveText(text);
    });
  }

  test("have no row once all of them are over", async ({ page }) => {
    const { rows } = await open(page, { ...schedules.holidays, closedDates: ["2026-12-01", "2026-12-22"] });
    await expect(rows).toHaveText([`${workweek}Opens Monday at 08:00`]);
  });

  test("stay while the day lasts in the zone of one rule", async ({ page }) => {
    const { rows } = await open(page, { ...schedules.twoZones, closedDates: ["2026-12-24"] });
    await expect(rows).toHaveText([`${workweek}Opens tomorrow at 08:00`, "Monday to Friday, 08:00 to 18:00, Pacific/AucklandOpens today at 08:00", "Closed on 24 December"]);
  });
});

test.describe("the switch", () => {
  test("turns the times off and brings the same rules back, each time with the revision the person saw", async ({ page }) => {
    const { only, rows } = await open(page, schedules.kinds);
    await expect(only).toBeChecked();
    await only.click();
    await expect(only).not.toBeChecked();
    await expect(rows).toHaveText([`Messages: ${workweek}`, "Connection requests: Monday, Wednesday and Friday, 10:00 to 12:00, Europe/Berlin"]);
    expect(await stored(page)).toEqual({ on: false, ids: ["r1", "r2"] });
    await expect(only).not.toHaveAttribute("aria-readonly", "true");
    await only.click();
    await expect(only).toBeChecked();
    await expect(rows.first()).toHaveText(`Messages: ${workweek}Closes today at 18:00`);
    expect(await stored(page)).toEqual({ on: true, ids: ["r1", "r2"] });
    expect(await sent(page)).toEqual([
      { action: "schedule off", account: selector, expectedRevision: "schedule.4" },
      { action: "schedule set", account: selector, on: true, expectedRevision: "schedule.4+", rules: schedules.kinds.rules.map(({ id, rule }) => ({ id, rule })) },
    ]);
  });

  test("overwrites nothing that changed elsewhere, shows it and says so", async ({ page }) => {
    const { only, section, rows } = await open(page, schedules.open);
    await expect(rows).toHaveCount(1);
    await change(page, { rules: schedules.kinds.rules, revision: "schedule.elsewhere" });
    await only.click();
    await expect(section.getByRole("status")).toHaveText("The active times were changed somewhere else, so your change was not saved. This page shows the current times.");
    await expect(only).toBeChecked();
    await expect(rows).toHaveCount(2);
    expect(await stored(page)).toEqual({ on: true, ids: ["r1", "r2"] });
    expect((await sent(page)).map(({ expectedRevision }) => expectedRevision)).toEqual(["schedule.4"]);
    await only.click();
    await expect.poll(() => stored(page)).toEqual({ on: false, ids: ["r1", "r2"] });
    await expect(section.getByRole("status")).toHaveCount(0);
  });

  test("goes back after a failure and says why until the next good try", async ({ page }) => {
    const { only, section } = await open(page, schedules.open);
    await change(page, { refused: { _tag: "StorageFull", store: "settings", limit: "volume" } });
    await set(page, { holding: ["schedule off"] });
    await only.click();
    await expect(only).not.toBeChecked();
    await release(page);
    await expect(section.getByRole("alert")).toHaveText('Changing the active times did not finish. Your device has no room to save this, so make space first. Use the "Only act at these times" switch again.');
    await expect(only).toBeChecked();
    await change(page, { refused: null });
    await only.click();
    await expect(only).not.toBeChecked();
    await expect(section.getByRole("alert")).toHaveCount(0);
  });

  test("says for lack of an answer that the change may have been made", async ({ page }) => {
    const { only, section } = await open(page, schedules.open);
    await change(page, { refused: { _tag: "OutcomeUnknown" } });
    await only.click();
    await expect(section.getByRole("alert")).toHaveText("Changing the active times did not finish. OwnMCP did not get an answer. The switch may already have changed. This page shows its real state within a minute.");
    await change(page, { on: false });
    await reread(page);
    await expect(only).not.toBeChecked();
    await expect(section.getByRole("alert")).toHaveCount(0);
  });

  test("stays off for a time zone of a newer version, which the row shows by its name", async ({ page }) => {
    const { only, section, rows } = await open(page, { ...schedules.newZone, on: false });
    await expect(rows).toHaveText(["Monday to Friday, 08:00 to 18:00, Mars/Olympus"]);
    await only.click();
    await expect(section.getByRole("alert")).toHaveText("Your data is from a newer version of OwnMCP. Update OwnMCP, then open it again.");
    await expect(only).not.toBeChecked();
    expect(await sent(page)).toEqual([]);
  });

  test("sends one change for two presses and saves it when the person leaves the page", async ({ page }) => {
    const { only, rows } = await open(page, schedules.open);
    await expect(rows).toHaveCount(1);
    await set(page, { holding: ["rpc_open"] });
    await only.click();
    await only.click();
    await page.getByRole("link", { name: "Assistants", exact: true }).click();
    await expect(only).toHaveCount(0);
    expect(await stored(page)).toEqual({ on: true, ids: ["r1"] });
    await release(page, "rpc_open");
    await expect.poll(() => stored(page)).toEqual({ on: false, ids: ["r1"] });
    await page.goBack();
    await expect(only).not.toBeChecked();
    expect((await sent(page)).map(({ action }) => action)).toEqual(["schedule off"]);
  });
});

test.describe("the section", () => {
  for (const state of ["paused", "checkpoint", "signedOut"] as const) {
    test(`of an account in the state ${state} keeps the sentence without the next closing, and the switch works`, async ({ page }) => {
      const { only, rows, hint } = await open(page, schedules.open, state);
      await expect(rows).toHaveText([workweek]);
      await expect(hint).toBeVisible();
      await only.click();
      await expect.poll(() => stored(page)).toEqual({ on: false, ids: ["r1"] });
      await expect(only).not.toBeChecked();
    });
  }

  test("is absent without a rule, and the hint stays as the way to the first one", async ({ page }) => {
    const { section, hint, rows } = await open(page, { ...schedules.open, rules: [] });
    await expect(hint).toBeVisible();
    await expect.poll(() => asked(page)).toBeGreaterThan(0);
    await settle(page);
    await expect(section).toHaveCount(0);
    await change(page, schedules.open);
    await reread(page);
    await expect(rows).toHaveText([`${workweek}Closes today at 18:00`]);
  });

  for (const state of ["disconnected", "deleting", "unsupported"] as const) {
    test(`and the hint are absent for an account in the state ${state}, and the page asks for no times`, async ({ page }) => {
      const { section, hint } = await open(page, schedules.open, state);
      const before = await lists(page);
      await reread(page);
      await expect.poll(() => lists(page)).toBeGreaterThan(before);
      await settle(page);
      expect(await asked(page)).toBe(0);
      await expect(section).toHaveCount(0);
      await expect(hint).toHaveCount(0);
      await expect(page.getByRole("alert")).toHaveCount(0);
    });
  }

  test("leaves with an account that was disconnected elsewhere, and focus goes to the sentence in place of the switch", async ({ page }) => {
    const { only, section } = await open(page, schedules.open);
    await only.focus();
    await enroll(page, [alex("disconnected")]);
    await reread(page);
    await expect(section).toHaveCount(0);
    await expect(page.locator(":focus")).toHaveText("Assistants and apps cannot use this accountConnect again");
  });

  test("leaves with its account when its own answer comes before the list of accounts, and focus goes to the sentence", async ({ page }) => {
    const { only, section } = await open(page, schedules.open);
    await only.focus();
    await settle(page);
    await set(page, { holding: ["account list"] });
    await reread(page);
    await expect.poll(() => heldReplies(page)).toBe(1);
    await enroll(page, [alex("disconnected")]);
    await set(page, { holding: [] });
    await release(page);
    await expect(section).toHaveCount(0);
    await expect(page.locator(":focus")).toHaveText("Assistants and apps cannot use this accountConnect again");
  });

  test("takes no change and keeps the focus while the account is gone and the list does not load, and the page says so", async ({ page }) => {
    const { only, section } = await open(page, schedules.open);
    await only.focus();
    await settle(page);
    await enroll(page, [alex("disconnected")]);
    await set(page, { accountsFailing: { _tag: "StoreLocked" } });
    await reread(page);
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(only).toHaveAttribute("aria-readonly", "true");
    await page.keyboard.press("Space");
    await settle(page);
    expect(await sent(page)).toEqual([]);
    await expect(only).toBeChecked();
    await expect(only).toBeFocused();
    await set(page, { accountsFailing: null });
    await reread(page);
    await expect(section).toHaveCount(0);
    await expect(page.locator(":focus")).toHaveText("Assistants and apps cannot use this accountConnect again");
  });

  test("says that a change did not finish when the account is gone, and takes no second one until the list of accounts loads", async ({ page }) => {
    const { only, section } = await open(page, schedules.open);
    await settle(page);
    await enroll(page, [alex("disconnected")]);
    await change(page, { refused: { _tag: "InputInvalid", details: [{ origin: "core", text: "No account of this name is connected on this device." }], paths: ["/account"] } });
    await set(page, { accountsFailing: { _tag: "StoreLocked" } });
    await only.press("Space");
    await expect(section.getByRole("alert")).toContainText("Changing the active times did not finish.");
    await expect(page.getByRole("alert")).toHaveCount(2);
    await only.press("Space");
    await settle(page);
    expect(await sent(page)).toHaveLength(1);
    await expect(only).toBeFocused();
    await set(page, { accountsFailing: null });
    await reread(page);
    await expect(section).toHaveCount(0);
    await expect(page.locator(":focus")).toHaveText("Assistants and apps cannot use this accountConnect again");
  });

  test("says in one line that the times did not load", async ({ page }) => {
    const { section, rows } = await open(page, { ...schedules.open, unread: { _tag: "StoreLocked" } });
    await expect(section).toHaveText("Active timesThe active times of this account did not load. OwnMCP cannot open your data. Quit OwnMCP and open it again.");
    await expect(page.getByText("Runs on", { exact: true })).toBeVisible();
    await change(page, { unread: null });
    await reread(page);
    await expect(rows).toHaveCount(1);
    await expect(section.getByRole("alert")).toHaveCount(0);
  });
});

test.describe("the hint", () => {
  test("copies its sentence with the name of the site", async ({ page, browserName, context }) => {
    if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { hint } = await open(page, schedules.open);
    await expect(hint).toBeVisible();
    await page.getByRole("button", { name: "Copy sentence" }).click();
    await expect(page.locator("[data-part=hint]").getByRole("status")).toHaveText("Copied");
    await page.evaluate(() => {
      const field = document.createElement("textarea");
      document.querySelector("[data-location]")?.append(field);
      field.focus();
    });
    await page.keyboard.press("ControlOrMeta+v");
    await expect(page.locator("textarea")).toHaveValue("In OwnMCP, only use LinkedIn on weekdays from 9 to 5");
  });

  test("leaves with an account that was disconnected elsewhere, and focus goes to the sentence in place of the switch", async ({ page }) => {
    const { hint } = await open(page, schedules.open);
    await page.getByRole("button", { name: "Copy sentence" }).focus();
    await enroll(page, [alex("disconnected")]);
    await reread(page);
    await expect(hint).toHaveCount(0);
    await expect(page.locator(":focus")).toHaveText("Assistants and apps cannot use this accountConnect again");
  });

  test("says when the copy did not work", async ({ page }) => {
    await open(page, schedules.open);
    await page.evaluate(() => void Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("refused")) } }));
    await page.getByRole("button", { name: "Copy sentence" }).click();
    await expect(page.getByText("Copying did not work. Select the sentence and copy it yourself.", { exact: true })).toBeVisible();
  });
});

for (const { width, beside } of [
  { width: 390, beside: false },
  { width: 600, beside: true },
  { width: 1120, beside: true },
]) {
  test(`at ${width} px the next closing stands ${beside ? "beside" : "below"} the sentence, the hint stands centred at the foot, and nothing scrolls sideways`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1200 });
    const { rows, hint } = await open(page, schedules.kinds);
    const sentence = await rows.first().getByText(`Messages: ${workweek}`, { exact: true }).boundingBox();
    const moment = await rows.first().getByText("Closes today at 18:00", { exact: true }).boundingBox();
    const line = await page.locator("[data-part=hint]").boundingBox();
    const content = await page.locator("[data-location]").boundingBox();
    await expect(hint).toBeVisible();
    if (sentence === null || moment === null || line === null || content === null) throw new Error("A part of the page has no box.");
    if (beside) expect(sentence.x + sentence.width).toBeLessThanOrEqual(moment.x);
    else expect(sentence.y + sentence.height).toBeLessThanOrEqual(moment.y);
    expect(Math.abs(line.x + line.width / 2 - content.x - content.width / 2)).toBeLessThanOrEqual(1);
    expect(content.y + content.height - line.y - line.height).toBeLessThanOrEqual(24);
    const spill = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(":is([data-part=times], [data-part=hint]) :is(ul, li, p, q, div)")].filter((element) => element.clientWidth > 1 && element.scrollWidth > element.clientWidth).map((element) => `${element.tagName} ${element.clientWidth} of ${element.scrollWidth}`));
    expect(spill).toEqual([]);
  });
}

test("a second press waits for the answer to the first", async ({ page }) => {
  const { only } = await open(page, schedules.open);
  await set(page, { holding: ["schedule off"] });
  await only.click();
  await expect.poll(() => heldReplies(page)).toBe(1);
  await only.click();
  await settle(page);
  await expect(only).not.toBeChecked();
  await release(page);
  await settle(page);
  await expect(only).not.toBeChecked();
  expect((await sent(page)).map(({ action }) => action)).toEqual(["schedule off"]);
});
