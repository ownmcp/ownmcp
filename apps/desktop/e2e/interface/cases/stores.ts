import type { Page } from "@playwright/test";
import { type Engine, expect, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active", Ben: "active" } });

const second = "A message that was already sent can be sent a second time.";

const view = (page: Page) => {
  const place = page.locator("[data-location] [data-part=stores]");
  const dialog = page.getByRole("dialog");
  return {
    notice: place.locator("[data-part=locked]"),
    started: place.getByRole("status"),
    without: place.getByRole("button", { name: /^Start without (it|them)$/ }),
    fresh: place.getByRole("button", { name: "Start fresh", exact: true }),
    again: place.getByRole("button", { name: "Try again", exact: true }),
    badge: page.locator("[data-location] [data-slot=badge]").first(),
    limit: page.getByRole("region", { name: "Limits" }).getByRole("listitem").filter({ hasText: "message" }),
    dialog,
    confirm: dialog.getByRole("button", { name: /^Start without (it|them)$/ }),
  };
};

const without = async (engine: Engine, ...stores: ReadonlyArray<Parameters<Engine["lose"]>[0]>) => {
  await engine.stop();
  for (const store of stores) engine.lose(store);
  await engine.start();
};

const checked = async (engine: Engine) => Object.fromEntries((await engine.ask("storage check", {})).stores.map(({ store, state, renewedAt }) => [store, renewedAt === null ? state : `${state}, new`]));

const setLimit = async (engine: Engine, account: string, limit: number) => {
  const held = (await engine.ask("limit show", { account })).limits.find(({ name }) => name === "message");
  if (held === undefined) throw new Error("The engine has no limit for messages.");
  await engine.ask("limit set", { account, key: "class", name: "message", limit, expectedRevision: held.configured.revision });
};

test("a record that was moved comes back with its file, and a person can also start a new one", async ({ page, engine }) => {
  const ada = await engine.selectorOf("Ada");
  await setLimit(engine, ada, 7);
  await without(engine, "journal");
  await page.goto(`/accounts/${ada}`);
  const { notice, again, badge, limit, dialog, confirm, started } = view(page);
  await expect(notice).toContainText("The record of sent messages and used limits is missing from your device.");
  await expect(badge).toHaveText("Not available");
  await expect(page.getByText("The limits of this account did not load.", { exact: true })).toBeVisible();

  await engine.stop();
  engine.putBack("journal");
  await engine.start();
  await expect(notice).toHaveCount(0);
  await expect(badge).toHaveText("Connected");
  await expect(limit).toHaveText("message7 a week");

  await without(engine, "journal");
  await expect(notice).toBeVisible();
  await again.click();
  await expect(again).toBeEnabled();
  await expect(notice).toBeVisible();
  await view(page).without.click();
  await expect(dialog).toContainText(/Assistants can use your accounts again (today|tomorrow|on \w+) at \d\d:\d\d\./);
  await expect(dialog.getByText(second, { exact: true })).toBeVisible();
  expect(await checked(engine)).toEqual({ journal: "missing", settings: "ready", accounts: "ready", account_list: "ready" });
  await confirm.click();
  await expect(started).toContainText("OwnMCP started a new recordEvery limit counts as used up until it resets.");
  await expect(badge).toHaveText("Limit reached");
  await expect(limit).toHaveText(/^message7 a weekUsed up until .+ at \d\d:\d\d$/);
  expect(await checked(engine)).toEqual({ journal: "ready, new", settings: "ready", accounts: "ready", account_list: "ready" });
});

test("new settings bring back the limits of the site and leave the record alone", async ({ page, engine }) => {
  const ada = await engine.selectorOf("Ada");
  await setLimit(engine, ada, 7);
  await without(engine, "settings");
  await page.goto(`/accounts/${ada}`);
  const { notice, dialog, confirm, started, limit } = view(page);
  await expect(notice).toContainText("The file with your limits and active times is missing from your device.");
  await expect(page.getByText("The limits and active times of this account did not load.", { exact: true })).toBeVisible();
  await view(page).without.click();
  await expect(dialog.getByText(second, { exact: true })).toHaveCount(0);
  await confirm.click();
  await expect(started).toContainText("OwnMCP started with new settingsThe limits that come with OwnMCP apply again");
  await expect(limit).toHaveText("message20 a week");
  expect(await checked(engine)).toEqual({ journal: "ready", settings: "ready, new", accounts: "ready", account_list: "ready" });
});

test("a lost list of the assistants on the private network leaves the accounts in use, and a person can start a new one", async ({ page, engine }) => {
  await engine.stop();
  engine.hadPrivateNetwork();
  await engine.start();
  await page.goto("/accounts");
  const { notice, dialog, confirm, started, badge } = view(page);
  await expect(badge).toHaveText("Connected");
  await page.screenshot({ path: test.info().outputPath("lost.png") });
  await expect(notice).toContainText("The file with the assistants on your private network is missing from your device.");
  expect(await checked(engine)).toEqual({ journal: "ready", settings: "ready", accounts: "ready", account_list: "ready", registrations: "missing" });
  await view(page).without.click();
  await expect(dialog).toContainText("Each assistant on your private network has to sign in again.");
  await expect(dialog.getByText(second, { exact: true })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("asked.png") });
  await confirm.click();
  await expect(started).toHaveText("OwnMCP started a new list of assistantsEach assistant on your private network has to sign in again.");
  await expect(notice).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("started.png") });
  expect(await checked(engine)).toEqual({ journal: "ready", settings: "ready", accounts: "ready", account_list: "ready", registrations: "ready, new" });
  await page.goto("/activity");
  await expect(page.getByText("Started a new list of assistants on your private network", { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("activity.png") });
});

test("one agreement starts both files anew, one after the other", async ({ page, engine }) => {
  await without(engine, "journal", "settings");
  await page.goto("/accounts");
  const { notice, dialog, confirm, started, badge } = view(page);
  await expect(notice).toContainText("The files with your limits, your active times and the record of sent messages are missing from your device.");
  await expect(badge).toHaveText("Not available");
  await view(page).without.click();
  await expect(dialog).toHaveAccessibleName("Start without the missing files?");
  await confirm.click();
  await expect(started).toContainText("OwnMCP started with new files");
  await expect(badge).toHaveText("Limit reached");
  expect(await checked(engine)).toEqual({ journal: "ready, new", settings: "ready, new", accounts: "ready", account_list: "ready" });
});

test("a missing register offers no new file and no deletion, and its accounts come back with it", async ({ page, engine }) => {
  const ada = await engine.selectorOf("Ada");
  await without(engine, "accounts");
  await page.goto(`/accounts/${ada}`);
  const { notice, fresh, again, dialog, badge } = view(page);
  await expect(notice).toContainText("The file that links your accounts to their sign-ins and saved data is missing from your device.");
  await expect(view(page).without).toHaveCount(0);
  await expect(again).toHaveCount(0);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Show activity", "Remove account"]);
  await page.keyboard.press("Escape");
  await fresh.click();
  await expect(dialog).toContainText(second);
  await dialog.getByRole("button", { name: "Close", exact: true }).first().click();

  await engine.stop();
  engine.putBack("accounts");
  await engine.start();
  await expect(notice).toHaveCount(0);
  await expect(badge).toHaveText("Connected");
  await expect(page.getByText("Ada", { exact: true })).toBeVisible();
});

test("a locked key store opens with the next try after a person unlocked it", async ({ page, engine }) => {
  await engine.stop();
  await engine.start("locked");
  await page.goto("/accounts");
  const { notice, again, badge } = view(page);
  await expect(notice).toContainText("is locked. Unlock it, then try again.");
  await expect(badge).toHaveText("Not available");
  await expect(page.getByText("Ada", { exact: true })).toHaveCount(0);
  await engine.mend();
  await again.click();
  await expect(notice).toHaveCount(0);
  await expect(badge).toHaveText("Connected");
  await expect(page.getByText("Ada", { exact: true })).toBeVisible();
});

test("a full disk asks for space and nothing else, and every account comes back without a restart", async ({ page, engine }) => {
  await engine.stop();
  await engine.start("full");
  await page.goto("/accounts");
  const { notice, again, badge } = view(page);
  await expect(notice).toContainText("Your device has no room for the data of OwnMCP. Make space, then try again.");
  await expect(notice.getByRole("button")).toHaveText(["Try again"]);
  await expect(badge).toHaveText("Not available");
  await engine.mend();
  await again.click();
  await expect(notice).toHaveCount(0);
  await expect(badge).toHaveText("Connected");
  await expect(page.getByText("Ada", { exact: true })).toBeVisible();
});

test("data of a newer version asks for an update and nothing else, and the accounts come back with it", async ({ page, engine }) => {
  await engine.stop();
  engine.keep("account_list");
  await engine.start("newer");
  await page.goto("/accounts");
  const { notice } = view(page);
  await expect(notice).toContainText("Your data is from a newer version of OwnMCP. Update OwnMCP, then open it again.");
  await expect(notice.getByRole("button")).toHaveText(["Try again"]);
  await expect(page.locator("[data-location]").getByRole("alert")).toHaveCount(1);
  await engine.stop();
  engine.putBack("account_list");
  await engine.start();
  await expect(notice).toHaveCount(0);
  await expect(page.getByText("Ada", { exact: true })).toBeVisible();
});
