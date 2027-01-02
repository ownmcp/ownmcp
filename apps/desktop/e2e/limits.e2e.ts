import type { Page } from "@playwright/test";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import { account, enroll, enter, heldReplies, lists, release, reread, set } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

const selector = "linkedin-1";

const elsewhere = "This limit was changed somewhere else, so your change was not saved. The slider shows the current value.";

const alex = (state: AccountState) => account(selector, "alex-morgan", "linkedin", state);

const limit = (page: Page, name: string) => {
  const slider = page.getByRole("slider", { name, exact: true });
  const row = page.getByRole("region", { name: "Limits" }).getByRole("listitem").filter({ has: slider });
  return { slider, row, track: row.locator("[data-slot=slider]"), thumb: row.locator("[data-slot=slider-thumb]") };
};

const change = (page: Page, next: Partial<MockedShell["limits"]>) =>
  page.evaluate((next) => {
    window.ownmcpShell.limits = { ...window.ownmcpShell.limits, ...next };
  }, next);

const changeElsewhere = (page: Page, name: string, value: number) =>
  page.evaluate(
    ({ name, value }) => {
      const { limits } = window.ownmcpShell;
      window.ownmcpShell.limits = { ...limits, rows: limits.rows.map((row) => (row.label === name ? { ...row, configured: { limit: value, revision: `${row.configured.revision}*` } } : row)) };
    },
    { name, value },
  );

const sent = (page: Page) => page.evaluate(() => window.ownmcpShell.limitSets);

const sentAfter = async (page: Page, time: number) => {
  await page.clock.runFor(time);
  return (await sent(page)).map(({ limit }) => limit);
};

const stored = (page: Page, name: string) => page.evaluate((name) => window.ownmcpShell.limits.rows.find(({ label }) => label === name)?.configured.limit, name);

const asked = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((tag) => tag === "limit show").length);

const open = async (page: Page, state: AccountState = "active") => {
  await page.goto(`/accounts/${selector}`);
  await enroll(page, [alex(state)]);
  await running(page);
  await expect(page.locator("[data-location] [data-slot=badge]")).toBeVisible();
};

const boxOf = async (page: Page, name: string, part: "track" | "thumb") => {
  const box = await limit(page, name)[part].boundingBox();
  if (box === null) throw new Error(`The ${part} of ${name} has no box.`);
  return box;
};

const grab = async (page: Page, name: string) => {
  const thumb = await boxOf(page, name, "thumb");
  await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
  await page.mouse.down();
};

const dragTo = async (page: Page, name: string, value: number) => {
  const { slider } = limit(page, name);
  const track = await boxOf(page, name, "track");
  const maximum = Number(await slider.getAttribute("max"));
  const pointer = track.x + 8 + ((value - 1) / (maximum - 1)) * (track.width - 16);
  await page.mouse.move(pointer, track.y + track.height / 2, { steps: 5 });
  return pointer;
};

test.describe("what a person sees", () => {
  test("each limit has its word, its amount with its window, and a slider up to its maximum", async ({ page }) => {
    await open(page);
    await expect(page.getByRole("region", { name: "Limits" }).getByRole("listitem")).toHaveText(["Messages20 a day", "Connection requests100 a week", "Sending6 a minute", "All actions together2,000 a day"]);
    for (const [name, text, maximum] of [
      ["Messages", "20 a day", "50"],
      ["Connection requests", "100 a week", "200"],
      ["Sending", "6 a minute", "6"],
      ["All actions together", "2,000 a day", "2000"],
    ] as const) {
      const { slider } = limit(page, name);
      await expect(slider).toHaveAttribute("aria-valuetext", text);
      await expect(slider).toHaveAttribute("min", "1");
      await expect(slider).toHaveAttribute("max", maximum);
    }
  });

  for (const state of ["paused", "checkpoint", "signedOut"] as const) {
    test(`an account in the state ${state} keeps its limits, and they can change`, async ({ page }) => {
      await open(page, state);
      await grab(page, "Messages");
      await dragTo(page, "Messages", 30);
      await page.mouse.up();
      await expect.poll(() => stored(page, "Messages")).toBe(30);
      await expect(limit(page, "Messages").row).toHaveText("Messages30 a day");
    });
  }

  for (const state of ["disconnected", "deleting", "unsupported"] as const) {
    test(`an account in the state ${state}, for which the engine has no limits, has no section, and the page asks for none`, async ({ page }) => {
      await open(page, state);
      const before = await lists(page);
      await reread(page);
      await expect.poll(() => lists(page)).toBeGreaterThan(before);
      await settle(page);
      await expect(page.getByText("Limits", { exact: true })).toHaveCount(0);
      await expect(page.getByRole("alert")).toHaveCount(0);
      expect(await asked(page)).toBe(0);
    });
  }

  test("an account whose site is missing has no section and no failure", async ({ page }) => {
    await page.goto(`/accounts/${selector}`);
    await enroll(page, [alex("active")]);
    await set(page, { unreadableSites: ["linkedin"] });
    await running(page);
    await expect(page.getByText("Runs on", { exact: true })).toBeVisible();
    await settle(page);
    await expect(page.getByText("Limits", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("the section leaves with an account that was disconnected elsewhere, and focus goes to the sentence in place of the switch", async ({ page }) => {
    await open(page);
    await limit(page, "Messages").slider.focus();
    await enroll(page, [alex("disconnected")]);
    await reread(page);
    await expect(page.getByText("Limits", { exact: true })).toHaveCount(0);
    await expect(page.locator(":focus")).toHaveText("Assistants and apps cannot use this accountConnect again");
  });

  test("the section leaves with its account when its own answer comes before the list of accounts, and focus goes to the way back", async ({ page }) => {
    await open(page);
    await limit(page, "Messages").slider.focus();
    await settle(page);
    await set(page, { holding: ["account list"] });
    await reread(page);
    await expect.poll(() => heldReplies(page)).toBe(1);
    await enroll(page, []);
    await set(page, { holding: [] });
    await release(page);
    await expect(page.getByText("Limits", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Back to Integrations" })).toBeFocused();
  });

  test("a slider takes no change and keeps the focus while the account is gone and the list does not load, and the page says so", async ({ page }) => {
    await open(page);
    const { slider, row } = limit(page, "Messages");
    await slider.focus();
    await settle(page);
    const shown = await row.innerText();
    await enroll(page, []);
    await set(page, { accountsFailing: { _tag: "StoreLocked" } });
    await reread(page);
    await expect(page.getByRole("alert")).toHaveCount(1);
    await page.keyboard.press("ArrowRight");
    await settle(page);
    expect(await sent(page)).toEqual([]);
    expect(await row.innerText()).toBe(shown);
    await expect(slider).toBeFocused();
    await set(page, { accountsFailing: null });
    await reread(page);
    await expect(page.getByText("Limits", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Back to Integrations" })).toBeFocused();
  });

  test("limits that do not load say so in one line, the page stays, and a later read shows them", async ({ page }) => {
    await page.goto(`/accounts/${selector}`);
    await enroll(page, [alex("active")]);
    await change(page, { unread: { _tag: "StoreLocked" } });
    await running(page);
    const section = page.getByRole("region", { name: "Limits" });
    await expect(section).toHaveText("LimitsThe limits of this account did not load. OwnMCP cannot open your data. Quit OwnMCP and open it again.");
    await expect(page.getByRole("switch", { name: "Assistants and apps can use this account" })).toBeChecked();
    await expect(page.getByText("Runs on", { exact: true })).toBeVisible();
    await change(page, { unread: null });
    await reread(page);
    await expect(limit(page, "Messages").row).toHaveText("Messages20 a day");
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("a stopped engine is named once on the page", async ({ page }) => {
    await open(page);
    await expect(limit(page, "Messages").row).toBeVisible();
    await enter(page, "stopped");
    await expect(page.getByRole("alert")).toHaveText(["The engine is stopped, so this page may be out of date and changes do not work. Open Settings to restart the engine."]);
  });
});

test.describe("a drag", () => {
  test("moves the number, sends nothing on the way, and sends one change with the revision of the value that was there", async ({ page }) => {
    await open(page);
    const { slider, row } = limit(page, "Messages");
    await grab(page, "Messages");
    const pointer = await dragTo(page, "Messages", 40);
    await expect(row).toHaveText("Messages40 a day");
    const thumb = await boxOf(page, "Messages", "thumb");
    expect(Math.abs(thumb.x + thumb.width / 2 - pointer)).toBeLessThanOrEqual(1);
    await dragTo(page, "Messages", 35);
    await expect(row).toHaveText("Messages35 a day");
    await expect(slider).toHaveAttribute("aria-valuetext", "35 a day");
    await settle(page);
    expect(await sent(page)).toEqual([]);
    await page.mouse.up();
    await expect.poll(() => stored(page, "Messages")).toBe(35);
    await reread(page);
    await settle(page);
    await expect(row).toHaveText("Messages35 a day");
    expect(await sent(page)).toEqual([{ account: selector, key: "class", name: "message", limit: 35, expectedRevision: "message.1" }]);
  });

  test("of the day total names no class", async ({ page }) => {
    await open(page);
    const name = "All actions together";
    await grab(page, name);
    await dragTo(page, name, 1);
    await page.mouse.up();
    await expect(limit(page, name).row).toHaveText(`${name}1 a day`);
    await expect.poll(() => sent(page)).toEqual([{ account: selector, key: "day", limit: 1, expectedRevision: "day.1" }]);
  });

  test("back to where it began sends nothing", async ({ page }) => {
    await open(page);
    await grab(page, "Messages");
    await dragTo(page, "Messages", 40);
    await expect(limit(page, "Messages").row).toHaveText("Messages40 a day");
    await dragTo(page, "Messages", 20);
    await page.mouse.up();
    await expect(limit(page, "Messages").row).toHaveText("Messages20 a day");
    await settle(page);
    expect(await sent(page)).toEqual([]);
  });

  test("holds its handle through a read, and a limit that changed elsewhere shows and is not overwritten", async ({ page }) => {
    await open(page);
    const { row } = limit(page, "Messages");
    await grab(page, "Messages");
    await dragTo(page, "Messages", 40);
    await changeElsewhere(page, "Messages", 12);
    const before = await asked(page);
    await reread(page);
    await expect.poll(() => asked(page)).toBeGreaterThan(before);
    await settle(page);
    await expect(row).toHaveText("Messages40 a day");
    await page.mouse.up();
    await expect(row).toHaveText(`Messages12 a day${elsewhere}`);
    expect(await sent(page)).toEqual([{ account: selector, key: "class", name: "message", limit: 40, expectedRevision: "message.1" }]);
    expect(await stored(page, "Messages")).toBe(12);
    await grab(page, "Messages");
    await dragTo(page, "Messages", 30);
    await page.mouse.up();
    await expect.poll(() => stored(page, "Messages")).toBe(30);
    await expect(row).toHaveText("Messages30 a day");
  });

  test("that starts before the answer to the one before goes out after it, with the revision of that answer", async ({ page }) => {
    await open(page);
    const { row } = limit(page, "Messages");
    await set(page, { holding: ["limit set"] });
    await grab(page, "Messages");
    await dragTo(page, "Messages", 40);
    await page.mouse.up();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await grab(page, "Messages");
    await dragTo(page, "Messages", 30);
    await page.mouse.up();
    await settle(page);
    await expect(row).toHaveText("Messages30 a day");
    expect((await sent(page)).map(({ limit }) => limit)).toEqual([40]);
    await release(page);
    await expect.poll(() => stored(page, "Messages")).toBe(30);
    await expect(row).toHaveText("Messages30 a day");
    expect((await sent(page)).map(({ limit, expectedRevision }) => [limit, expectedRevision])).toEqual([
      [40, "message.1"],
      [30, "message.1+"],
    ]);
  });
});

test.describe("a change that is not saved", () => {
  test("puts the handle back and says why until the next good try", async ({ page }) => {
    await open(page);
    const { row, slider } = limit(page, "Messages");
    const thumb = await boxOf(page, "Messages", "thumb");
    await change(page, { refused: { _tag: "StorageFull", store: "settings", limit: "volume" } });
    await grab(page, "Messages");
    await dragTo(page, "Messages", 40);
    await page.mouse.up();
    await expect(row.getByRole("alert")).toHaveText("Changing this limit did not finish. Your device has no room to save this, so make space first. Move the slider to try again.");
    await expect(slider).toHaveAttribute("aria-valuetext", "20 a day");
    const back = await boxOf(page, "Messages", "thumb");
    expect([Math.round(back.x), Math.round(back.y)]).toEqual([Math.round(thumb.x), Math.round(thumb.y)]);
    await change(page, { refused: null });
    await grab(page, "Messages");
    await dragTo(page, "Messages", 40);
    await page.mouse.up();
    await expect(row).toHaveText("Messages40 a day");
  });

  test("for lack of an answer says that the limit may have changed", async ({ page }) => {
    await open(page);
    await change(page, { refused: { _tag: "OutcomeUnknown" } });
    await grab(page, "Messages");
    await dragTo(page, "Messages", 40);
    await page.mouse.up();
    await expect(limit(page, "Messages").row).toHaveText("Messages20 a dayChanging this limit did not finish. OwnMCP did not get an answer. The limit may already have changed. This page shows its real value within a minute.");
    await changeElsewhere(page, "Messages", 40);
    await reread(page);
    await expect(limit(page, "Messages").row).toHaveText("Messages40 a day");
  });

  test("but arrived without an answer shows the new value and no failure", async ({ page }) => {
    await open(page);
    await change(page, { refused: { _tag: "OutcomeUnknown" } });
    await set(page, { holding: ["limit set"] });
    await grab(page, "Messages");
    await dragTo(page, "Messages", 40);
    await page.mouse.up();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await changeElsewhere(page, "Messages", 40);
    const before = await asked(page);
    await release(page);
    await expect.poll(() => asked(page)).toBeGreaterThan(before);
    await settle(page);
    await expect(limit(page, "Messages").row).toHaveText("Messages40 a day");
  });
});

test.describe("the keyboard", () => {
  test("moves by one step, by a tenth and to both ends", async ({ page }) => {
    await open(page);
    const { slider } = limit(page, "Messages");
    await slider.focus();
    for (const [key, text] of [
      ["ArrowRight", "21 a day"],
      ["ArrowUp", "22 a day"],
      ["ArrowLeft", "21 a day"],
      ["ArrowDown", "20 a day"],
      ["PageUp", "25 a day"],
      ["PageDown", "20 a day"],
      ["End", "50 a day"],
      ["Home", "1 a day"],
    ] as const) {
      await page.keyboard.press(key);
      await expect(slider).toHaveAttribute("aria-valuetext", text);
    }
    await expect(slider).toBeFocused();
  });

  test("sends one change once it rests", async ({ page }) => {
    await page.clock.install();
    await open(page);
    await limit(page, "Messages").slider.focus();
    await page.clock.pauseAt(Date.now() + 60_000);
    for (const _ of [1, 2, 3]) {
      await page.keyboard.press("ArrowRight");
      await page.clock.runFor(700);
    }
    expect(await sent(page)).toEqual([]);
    await expect.poll(() => sentAfter(page, 800)).toEqual([23]);
    expect(await sentAfter(page, 2_000)).toEqual([23]);
    await expect(limit(page, "Messages").row).toHaveText("Messages23 a day");
  });

  test("sends the change at once when the focus leaves the slider", async ({ page }) => {
    await page.clock.install();
    await open(page);
    await limit(page, "Messages").slider.focus();
    await page.clock.pauseAt(Date.now() + 60_000);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Tab");
    await expect(limit(page, "Connection requests").slider).toBeFocused();
    await expect.poll(() => sentAfter(page, 10)).toEqual([21]);
  });
});

test.describe("a change whose page or drag ends early", () => {
  test("is saved when a person clicks on another page before the keyboard rests", async ({ page }) => {
    await open(page);
    await expect(limit(page, "Messages").row).toBeVisible();
    await set(page, { holding: ["rpc_open"] });
    await limit(page, "Messages").slider.press("ArrowRight");
    await page.getByRole("link", { name: "Assistants", exact: true }).click();
    await expect(page.getByRole("region", { name: "Limits" })).toHaveCount(0);
    expect(await stored(page, "Messages")).toBe(20);
    await release(page, "rpc_open");
    await expect.poll(() => stored(page, "Messages")).toBe(21);
    await page.goBack();
    await expect(limit(page, "Messages").row).toHaveText("Messages21 a day");
    expect((await sent(page)).map(({ limit }) => limit)).toEqual([21]);
  });

  test("is saved when a person goes back before the keyboard rests", async ({ page }) => {
    await page.goto("/accounts");
    await enroll(page, [alex("active")]);
    await running(page);
    const link = page.locator(`a[href="/accounts/${selector}"]`);
    await link.click();
    await limit(page, "Messages").slider.press("ArrowRight");
    await page.goBack();
    await expect(link).toBeVisible();
    await expect.poll(() => stored(page, "Messages")).toBe(21);
    await link.click();
    await expect(limit(page, "Messages").row).toHaveText("Messages21 a day");
    expect((await sent(page)).map(({ limit }) => limit)).toEqual([21]);
  });

  test("is saved at once when the person lets go outside the window", async ({ page }) => {
    await page.clock.install();
    await open(page);
    await expect(limit(page, "Messages").row).toBeVisible();
    await page.clock.pauseAt(Date.now() + 60_000);
    await grab(page, "Messages");
    await dragTo(page, "Messages", 40);
    await page.mouse.move(1400, 900);
    await page.mouse.up();
    await expect.poll(() => sentAfter(page, 10)).toEqual([50]);
    await expect(limit(page, "Messages").row).toHaveText("Messages50 a day");
  });

  test("is saved at once when the system cancels the drag", async ({ page }) => {
    await page.clock.install();
    await open(page);
    await expect(limit(page, "Messages").row).toBeVisible();
    await page.clock.pauseAt(Date.now() + 60_000);
    await grab(page, "Messages");
    await dragTo(page, "Messages", 40);
    await limit(page, "Messages").track.dispatchEvent("pointercancel", { pointerId: 1 });
    await expect.poll(() => sentAfter(page, 10)).toEqual([40]);
    await expect(limit(page, "Messages").row).toHaveText("Messages40 a day");
    await page.mouse.up();
  });
});

for (const { width, across } of [
  { width: 390, across: false },
  { width: 600, across: true },
  { width: 1120, across: true },
]) {
  test(`at ${width} px the word and the amount stand ${across ? "beside" : "above"} the slider, a long word wraps, and nothing scrolls sideways`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    const long = `Messages to people you are not connected with yet ${"Verbindungsanfragen".repeat(6)}`;
    await page.goto(`/accounts/${selector}`);
    await enroll(page, [alex("active")]);
    await page.evaluate((label) => {
      const { limits } = window.ownmcpShell;
      window.ownmcpShell.limits = { ...limits, rows: limits.rows.map((row) => (row.name === "invite" ? { ...row, label } : row)) };
    }, long);
    await running(page);
    for (const name of ["Messages", long]) {
      const { row, track } = limit(page, name);
      const word = await row.getByText(name, { exact: true }).boundingBox();
      const amount = await row.getByText(/^\d+ a (day|week)$/).boundingBox();
      const slider = await track.boundingBox();
      if (word === null || amount === null || slider === null) throw new Error(`The row of ${name} has a part without a box.`);
      if (across) {
        expect(word.x + word.width).toBeLessThanOrEqual(slider.x);
        expect(slider.x + slider.width).toBeLessThanOrEqual(amount.x);
      } else {
        expect(Math.max(word.y + word.height, amount.y + amount.height)).toBeLessThanOrEqual(slider.y);
        expect(slider.width).toBeGreaterThan(300);
      }
    }
    const spill = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll("[data-part=limits] :is(ul, li, p)")].filter((element) => element.scrollWidth > element.clientWidth).map((element) => `${element.tagName} ${element.clientWidth} of ${element.scrollWidth}`));
    expect(spill).toEqual([]);
  });
}
