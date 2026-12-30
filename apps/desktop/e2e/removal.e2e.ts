import type { Locator, Page } from "@playwright/test";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import { account, closeSlowly, enroll, enter, heldReplies, lists, release, reread, set } from "./accounts.ts";
import { expect, pauseClock, running, settle, test } from "./fixture.ts";

const alex = (state: AccountState) => account("linkedin-1", "alex-morgan", "linkedin", state);

const sam = (state: AccountState) => account("linkedin-2", "sam-lee", "linkedin", state);

const soon = "A change that is running has 5 seconds to finish, then the browser of this account closes.";
const late = "The browser of this account does not answer. This can take up to a minute.";
const unanswered = "Removing alex-morgan did not finish. OwnMCP did not get an answer. The account may already be removed. This page shows its real state within a minute.";
const refused = 'Removing alex-morgan did not finish. Your device has no room to save this, so make space first. You can select "Remove account" to try again.';

const list = {
  name: "the list",
  path: "/accounts",
  more: "More for alex-morgan",
  part: (page: Page) => page.locator("[data-location]").getByRole("listitem").filter({ hasText: "alex-morgan" }),
  kept: (page: Page) => page.getByRole("link", { name: /alex-morgan/ }),
  keepsMenu: false,
  above: 1,
};

const own = {
  name: "the page of the account",
  path: "/accounts/linkedin-1",
  more: "More",
  part: (page: Page) => page.locator("[data-location]"),
  kept: (page: Page) => page.locator("[data-part=use]"),
  keepsMenu: true,
  above: 2,
};

type Place = typeof list | typeof own;

const view = (page: Page, place: Place) => {
  const dialog = page.getByRole("dialog", { name: "Remove this account?" });
  return {
    more: page.getByRole("button", { name: place.more, exact: true }),
    entry: page.getByRole("menuitem", { name: "Remove account", exact: true }),
    dialog,
    confirm: dialog.getByRole("button", { name: "Remove account", exact: true }),
    badge: place.part(page).locator("[data-slot=badge]"),
    kept: place.kept(page),
    failure: page.getByRole("alert"),
  };
};

const open = async (page: Page, place: Place, state: AccountState = "active") => {
  await page.goto(place.path);
  await enroll(page, [alex(state), sam("paused")]);
  await running(page);
  await expect(view(page, place).badge).toBeVisible();
  return view(page, place);
};

const reached = async (page: Page, place: Place) => {
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  for (let step = 0; step < place.above; step += 1) await page.keyboard.press("ArrowDown");
  await expect(view(page, place).entry).toBeFocused();
};

const ask = async (page: Page, place: Place) => {
  const shown = await open(page, place);
  await shown.more.click();
  await shown.entry.click();
  await expect(shown.dialog).toBeVisible();
  return shown;
};

const disconnects = (page: Page) => page.evaluate(() => window.ownmcpShell.disconnects);

for (const place of [list, own]) {
  test.describe(`from ${place.name}`, () => {
    test("the dialog names the account, what ends and what stays, and removes it once confirmed", async ({ page }) => {
      const { dialog, confirm, badge, more } = await ask(page, place);
      await expect(dialog).toHaveAccessibleDescription("alex-morgan on LinkedIn");
      await expect(dialog).toContainText("EndsAssistants and apps can no longer use it. A change that is running has 5 seconds to finish, then the browser of this account closes.");
      await expect(dialog).toContainText('StaysIts data, limits and active times, and which assistants may use it. The account stays in the list as "Disconnected" until you connect it again.');
      await confirm.click();
      await expect(badge).toHaveText("Disconnected");
      await expect(dialog).toHaveCount(0);
      await expect(more).toHaveCount(place.keepsMenu ? 1 : 0);
      await expect(page.locator("[data-location]")).toHaveAttribute("data-location", place.path);
      expect(await disconnects(page)).toEqual(["linkedin-1"]);
    });

    test("by keyboard, Enter and Space right after the dialog opens remove nothing, and Escape leads back to the menu", async ({ page }) => {
      const { more, dialog, badge } = await open(page, place);
      await more.focus();
      await page.keyboard.press("Enter");
      await reached(page, place);
      await page.keyboard.press("Enter");
      await expect(dialog).toBeFocused();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Space");
      await settle(page);
      await expect(dialog).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(more).toBeFocused();
      await expect(badge).toHaveText("Connected");
      expect(await disconnects(page)).toEqual([]);
    });

    for (const [name, leave] of [
      ["Cancel", (page: Page) => page.getByRole("button", { name: "Cancel", exact: true }).click()],
      ["the cross", (page: Page) => page.getByRole("button", { name: "Close", exact: true }).click()],
      ["a click beside the dialog", (page: Page) => page.mouse.click(20, 400)],
    ] as const) {
      test(`${name} closes the dialog, sends nothing and gives the focus back to the menu`, async ({ page }) => {
        const { dialog, more, badge } = await ask(page, place);
        await leave(page);
        await expect(dialog).toHaveCount(0);
        await expect(more).toBeFocused();
        await expect(badge).toHaveText("Connected");
        expect(await disconnects(page)).toEqual([]);
      });
    }

    for (const [name, press] of [
      ["a double click", (button: Locator) => button.dblclick()],
      ["two presses before the page draws again", (button: Locator) => button.evaluate((element: HTMLButtonElement) => [element.click(), element.click()])],
    ] as const) {
      test(`${name} sends one removal, stays, and leaves the focus on the account`, async ({ page }) => {
        const { dialog, confirm, badge, kept } = await ask(page, place);
        await set(page, { holding: ["account disconnect"] });
        await press(confirm);
        await expect(dialog).toHaveCount(0);
        await expect(badge).toHaveText("Removing");
        await expect(kept).toBeFocused();
        await settle(page);
        await release(page);
        await expect(badge).toHaveText("Disconnected");
        await settle(page);
        await expect(kept).toBeFocused();
        await expect(page.locator("[data-location]")).toHaveAttribute("data-location", place.path);
        expect(await disconnects(page)).toEqual(["linkedin-1"]);
      });
    }

    test("a removal that takes 55 seconds stays a removal until its answer, while the engine answers the heartbeat", async ({ page }) => {
      await page.clock.install();
      const { confirm, badge, failure, more } = await ask(page, place);
      await set(page, { holding: ["account disconnect"] });
      await confirm.click();
      for (let seconds = 5; seconds <= 55; seconds += 5) {
        await page.clock.runFor("00:05");
        await expect(badge).toHaveText("Removing");
        await expect(more).toHaveCount(0);
      }
      await release(page);
      await page.clock.runFor(100);
      await expect(badge).toHaveText("Disconnected");
      await expect(failure).toHaveCount(0);
    });

    test("a read in between that already says disconnected does not end the removal", async ({ page }) => {
      const { confirm, badge, more } = await ask(page, place);
      await set(page, { holding: ["account disconnect"] });
      await confirm.click();
      await expect.poll(() => heldReplies(page)).toBe(1);
      const before = await lists(page);
      await reread(page);
      await expect.poll(() => lists(page)).toBeGreaterThan(before);
      await settle(page);
      await expect(badge).toHaveText("Removing");
      await expect(more).toHaveCount(0);
      await release(page);
      await expect(badge).toHaveText("Disconnected");
    });

    test("a missing answer says that the account may already be removed, until a read shows it", async ({ page }) => {
      const { confirm, badge, failure, more } = await ask(page, place);
      await set(page, { disconnect: { refused: { _tag: "OutcomeUnknown" } } });
      await confirm.click();
      await expect(failure).toHaveText(unanswered);
      await expect(badge).toHaveText("Connected");
      await expect(more).toBeVisible();
      await enroll(page, [alex("disconnected"), sam("paused")]);
      await reread(page);
      await expect(badge).toHaveText("Disconnected");
      await expect(failure).toHaveCount(0);
    });

    test("a missing answer to a removal that arrived shows the account disconnected and no failure", async ({ page }) => {
      const { confirm, badge, failure } = await ask(page, place);
      await set(page, { disconnect: { refused: { _tag: "OutcomeUnknown" } }, holding: ["account disconnect"] });
      await confirm.click();
      await expect.poll(() => heldReplies(page)).toBe(1);
      await enroll(page, [alex("disconnected"), sam("paused")]);
      await release(page);
      await expect(badge).toHaveText("Disconnected");
      await settle(page);
      await expect(failure).toHaveCount(0);
    });

    test("a refused removal keeps the account, says why and can be tried again", async ({ page }) => {
      const { confirm, badge, failure, more, entry } = await ask(page, place);
      await set(page, { disconnect: { refused: { _tag: "StorageFull", store: "accounts", limit: "volume" } } });
      await confirm.click();
      await expect(failure).toHaveText(refused);
      await expect(badge).toHaveText("Connected");
      await reread(page);
      await settle(page);
      await expect(failure).toHaveCount(1);
      await set(page, { disconnect: { state: "disconnected" } });
      await more.click();
      await entry.click();
      await confirm.click();
      await expect(badge).toHaveText("Disconnected");
      await expect(failure).toHaveCount(0);
    });

    for (const key of ["Enter", "Space"]) {
      test(`a second ${key} on the button while its dialog closes sends nothing after a refusal`, async ({ page }) => {
        const { confirm, failure } = await ask(page, place);
        await settle(page);
        await set(page, { disconnect: { refused: { _tag: "StorageFull", store: "accounts", limit: "volume" } } });
        await closeSlowly(page);
        await confirm.focus();
        await page.keyboard.press(key);
        await expect(failure).toHaveText(refused);
        await page.keyboard.press(key);
        await settle(page);
        expect(await disconnects(page)).toEqual(["linkedin-1"]);
      });
    }

    test("an account disconnected elsewhere closes the open dialog, and the focus stays with the account", async ({ page }) => {
      const { dialog, badge, kept, more } = await ask(page, place);
      await enroll(page, [alex("disconnected"), sam("paused")]);
      await reread(page);
      await expect(badge).toHaveText("Disconnected");
      await expect(dialog).toHaveCount(0);
      await expect(place.keepsMenu ? more : kept).toBeFocused();
    });

    test(`an account disconnected elsewhere ${place.keepsMenu ? "keeps its menu" : "takes its menu along"}, and the focus stays with the account`, async ({ page }) => {
      const { more, badge, kept } = await open(page, place);
      await more.focus();
      await enroll(page, [alex("disconnected"), sam("paused")]);
      await reread(page);
      await expect(badge).toHaveText("Disconnected");
      await expect(more).toHaveCount(place.keepsMenu ? 1 : 0);
      await expect(place.keepsMenu ? more : kept).toBeFocused();
    });

    test("a read leaves the open menu and its focus alone", async ({ page }) => {
      const { more, entry } = await open(page, place);
      await more.press("Enter");
      await reached(page, place);
      const before = await lists(page);
      await reread(page);
      await expect.poll(() => lists(page)).toBeGreaterThan(before);
      await settle(page);
      await expect(entry).toBeFocused();
    });

    test("an account whose site cannot be read is removed under its label", async ({ page }) => {
      await page.goto(place.path);
      await enroll(page, [alex("active"), sam("paused")]);
      await set(page, { unreadableSites: ["linkedin"] });
      await running(page);
      const { more, entry, dialog, confirm, badge } = view(page, place);
      await more.click();
      await entry.click();
      await expect(dialog).toHaveAccessibleDescription("alex-morgan");
      await confirm.click();
      await expect(badge).toHaveText("Disconnected");
    });

    test("waits while the engine restarts", async ({ page }) => {
      const { dialog, confirm } = await ask(page, place);
      await enter(page, "restarting");
      await expect(confirm).toBeDisabled();
      await confirm.click({ force: true });
      await running(page);
      await expect(confirm).toBeEnabled();
      await expect(dialog).toBeVisible();
      expect(await disconnects(page)).toEqual([]);
    });

    for (const [state, offered] of [
      ["active", true],
      ["paused", true],
      ["checkpoint", true],
      ["signedOut", true],
      ["disconnected", place.keepsMenu],
      ["deleting", false],
      ["unsupported", false],
    ] as const) {
      test(`an account in the state ${state} has ${offered ? "a menu" : "no menu"}`, async ({ page }) => {
        const { more } = await open(page, place, state);
        await expect(more).toHaveCount(offered ? 1 : 0);
      });
    }

    test("at 390 px the menu and the dialog stand inside the window", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 720 });
      const { more, entry, dialog, confirm } = await open(page, place);
      await expect(more).toBeInViewport({ ratio: 1 });
      await more.click();
      await settle(page);
      await expect(entry).toBeInViewport({ ratio: 1 });
      await entry.click();
      await settle(page);
      for (const part of [dialog, confirm, dialog.getByRole("button", { name: "Cancel" }), dialog.getByRole("button", { name: "Close" })]) await expect(part).toBeInViewport({ ratio: 1 });
    });
  });
}

test("the page of the account says what happens, and after 10 seconds that the browser does not answer", async ({ page }) => {
  await page.clock.install();
  const { confirm, badge, failure } = await ask(page, own);
  await set(page, { holding: ["account disconnect"] });
  await pauseClock(page);
  await confirm.click();
  await expect(page.getByText("Removing this account", { exact: true })).toBeVisible();
  await expect(page.getByText(soon, { exact: true })).toBeVisible();
  await expect(page.getByRole("switch")).toHaveCount(0);
  await page.clock.runFor("00:09");
  await expect(page.getByText(soon, { exact: true })).toBeVisible();
  await page.clock.runFor("00:02");
  await expect(page.getByText(late, { exact: true })).toBeVisible();
  await release(page);
  await page.clock.resume();
  await expect(badge).toHaveText("Disconnected");
  await expect(page.getByText("Assistants and apps cannot use this account", { exact: true })).toBeVisible();
  await expect(page.getByText("Removing this account", { exact: true })).toHaveCount(0);
  await expect(failure).toHaveCount(0);
});

test("a pause that ends during a removal does not end the removal", async ({ page }) => {
  const { more, entry, confirm, badge } = await open(page, own);
  await set(page, { holding: ["account pause", "account disconnect"] });
  await page.getByRole("switch").click();
  await expect.poll(() => heldReplies(page)).toBe(1);
  await more.click();
  await entry.click();
  await confirm.click();
  await expect.poll(() => heldReplies(page)).toBe(2);
  const before = await lists(page);
  await release(page, "account pause");
  await expect.poll(() => lists(page)).toBeGreaterThan(before);
  await settle(page);
  await expect(badge).toHaveText("Removing");
  await release(page);
  await expect(badge).toHaveText("Disconnected");
});

test("the end of a removal leaves the focus where a person moved it after another account left", async ({ page }) => {
  const { confirm, badge, kept } = await ask(page, list);
  await set(page, { holding: ["account disconnect"] });
  await confirm.click();
  await expect.poll(() => heldReplies(page)).toBe(1);
  await page.getByRole("button", { name: "More for sam-lee", exact: true }).focus();
  const row = page.getByRole("link", { name: /sam-lee/ });
  await row.evaluate((link, target) => link.addEventListener("focus", () => (target as HTMLElement).focus(), { once: true }), await kept.elementHandle());
  await enroll(page, [alex("disconnected"), sam("disconnected")]);
  await release(page);
  await expect(badge).toHaveText("Disconnected");
  await expect(row).toContainText("Disconnected");
  await settle(page);
  await expect(kept).toBeFocused();
});

test("while one account of the list is being removed, the others resume and leave", async ({ page }) => {
  const { confirm, badge } = await ask(page, list);
  await set(page, { holding: ["account disconnect"] });
  await confirm.click();
  await expect(badge).toHaveText("Removing");
  const other = page.locator("[data-location]").getByRole("listitem").filter({ hasText: "sam-lee" });
  await other.getByRole("button", { name: "Resume sam-lee" }).click();
  await expect(other).toContainText("Connected");
  await other.getByRole("button", { name: "More for sam-lee" }).click();
  await page.getByRole("menuitem", { name: "Remove account" }).click();
  await expect(page.getByRole("dialog")).toHaveAccessibleDescription("sam-lee on LinkedIn");
  await page.getByRole("dialog").getByRole("button", { name: "Remove account" }).click();
  await expect(other).toContainText("Removing");
  await expect(badge).toHaveText("Removing");
  await release(page);
  await expect(other).toContainText("Disconnected");
  await expect(badge).toHaveText("Disconnected");
  expect(await disconnects(page)).toEqual(["linkedin-1", "linkedin-2"]);
});
