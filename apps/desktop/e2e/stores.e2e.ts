import type { Page } from "@playwright/test";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import type { CheckedStore } from "@ownmcp.dev/contracts/storage";
import { account, closeSlowly, enroll, enter, heldReplies, lists, release, reread, set } from "./accounts.ts";
import { clipboard, copiedTexts, expect, placesOpened, resize, running, settle, test } from "./fixture.ts";
import { schedules } from "./schedules.ts";

type Store = CheckedStore["store"];

type Change = Partial<Omit<typeof CheckedStore.Encoded, "store">>;

type Changes = Partial<Record<Store, Change>>;

const names = ["journal", "settings", "accounts", "account_list"] as const;

const storesWith = (changes: Changes) => [...names, ...(changes.registrations === undefined ? [] : (["registrations"] as const))].map((store) => ({ store, state: "ready" as const, restartFirst: false, canRenew: false, reason: null, renewedAt: null, ...changes[store] }));

const missing = { state: "missing", canRenew: true } as const;

const lose = (page: Page, changes: Changes) => set(page, { stores: storesWith(changes) });

const alex = (state: AccountState) => account("linkedin-1", "alex-morgan", "linkedin", state);

const sam = (state: AccountState) => account("linkedin-2", "sam-lee", "linkedin", state);

const cannot = "OwnMCP cannot open your data";
const second = "A message that was already sent can be sent a second time.";
const rights = "Each assistant can then read and write until you change it under Assistants.";

const view = (page: Page) => {
  const panel = page.locator("[data-location]");
  const place = panel.locator("[data-part=stores]");
  const dialog = page.getByRole("dialog");
  return {
    place,
    notice: place.locator("[data-part=locked]"),
    buttons: place.getByRole("button"),
    without: place.getByRole("button", { name: /^Start without (it|them)$/ }),
    fresh: place.getByRole("button", { name: "Start fresh", exact: true }),
    again: place.getByRole("button", { name: "Try again", exact: true }),
    started: place.getByRole("status"),
    failure: place.locator("p[role=alert]"),
    badges: panel.locator("[data-slot=badge]"),
    limits: page.getByRole("region", { name: "Limits" }),
    times: page.getByRole("region", { name: "Active times" }),
    use: page.getByRole("switch", { name: "Assistants and apps can use this account" }),
    more: page.getByRole("button", { name: "More", exact: true }),
    dialog,
    confirm: dialog.getByRole("button", { name: /^Start without (it|them)$/ }),
    cancel: dialog.getByRole("button", { name: "Cancel", exact: true }),
  };
};

const open = async (page: Page, changes: Changes, place = "/accounts") => {
  await page.goto(place);
  await enroll(page, [alex("active"), sam("paused")]);
  await lose(page, changes);
  await running(page);
  await expect(view(page).badges.first()).toBeVisible();
  return view(page);
};

const renewals = (page: Page) => page.evaluate(() => window.ownmcpShell.renewals);

const checks = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((sent) => sent === "storage check").length);

const looksAgain = async (page: Page) => {
  const before = await checks(page);
  await reread(page);
  await expect.poll(() => checks(page)).toBeGreaterThan(before);
  await settle(page);
};

const full = { _tag: "StorageFull", store: "the device journal", limit: "volume" } as const;

test.describe("the notice", () => {
  test("is absent on both pages while every store is open", async ({ page }) => {
    for (const place of ["/accounts", "/accounts/linkedin-1"]) {
      const { notice, badges, place: held } = await open(page, {}, place);
      await expect.poll(() => checks(page)).toBeGreaterThan(0);
      await settle(page);
      await expect(notice).toHaveCount(0);
      await expect(held).toHaveText("");
      await expect(badges.first()).toHaveText("Connected");
    }
  });

  for (const [name, changes, text, offered] of [
    ["the record is missing", { journal: missing }, "The record of sent messages and used limits is missing from your device. If you moved the file, put it back, then try again.", ["Start without it", "Try again"]],
    ["the settings are missing", { settings: missing }, "The file with your limits and active times is missing from your device. If you moved it or have a backup, put it back, then try again.", ["Start without it", "Try again"]],
    [
      "both are missing",
      { journal: missing, settings: missing },
      "The files with your limits, your active times and the record of sent messages are missing from your device. If you moved them, put them back, then try again.",
      ["Start without them", "Try again"],
    ],
    ["the key of the record is gone", { journal: { state: "key_missing", canRenew: true } }, "Your keyring no longer has the key for the record of sent messages and used limits. If you have a backup of your keyring, restore it, then try again.", ["Start without it", "Try again"]],
    ["the settings are damaged", { settings: { state: "unreadable", canRenew: true } }, "The file with your limits and active times is damaged, or its key does not fit. If you have a backup of the file, put it back, then try again.", ["Start without it", "Try again"]],
    ["the keyring is locked", { journal: { state: "locked" }, settings: { state: "locked" }, accounts: { state: "locked" } }, "Your keyring is locked. Unlock it, then try again.", ["Try again"]],
    ["the keyring holds something that is no key", { accounts: { state: "key_malformed" } }, "Your keyring has an entry of OwnMCP that is not a key, so OwnMCP cannot open the file that links your accounts to their sign-ins and saved data.", ["Try again"]],
    [
      "the register is missing",
      { accounts: { state: "missing" } },
      "The file that links your accounts to their sign-ins and saved data is missing from your device. If you moved it or have a backup, quit OwnMCP, put the file back, then open OwnMCP again. That is the best way, because it keeps your data.",
      ["Start fresh"],
    ],
    ["the state is unknown", { journal: { state: "unknown" } }, "Quit OwnMCP and open it again. Your data stays as it is. If you see this again, you can start fresh.", ["Start fresh", "Try again"]],
    ["the device has no room", { journal: missing, settings: { state: "unknown", reason: "storage_full" } }, "Your device has no room for the data of OwnMCP. Make space, then try again.", ["Try again"]],
    ["the data is from a newer version behind a locked keyring", { journal: { state: "locked", reason: "newer_version" } }, "Your data is from a newer version of OwnMCP. Update OwnMCP, then open it again.", ["Open page"]],
    [
      "the record went missing while OwnMCP ran",
      { journal: { state: "missing", restartFirst: true }, settings: missing },
      "The record of sent messages and used limits went missing while OwnMCP was running. Quit OwnMCP. If you moved the file, put it back, then open OwnMCP again.",
      [],
    ],
    ["a file changed or broke while OwnMCP ran", { settings: { state: "unknown", restartFirst: true } }, "OwnMCP cannot use a file with your data right now. Quit OwnMCP and open it again.", []],
  ] as const) {
    test(`says that ${name}, and offers only what helps`, async ({ page }) => {
      const { notice, buttons, badges } = await open(page, changes);
      await expect(notice.locator("p")).toHaveText([cannot, text]);
      await expect(buttons).toHaveText([...offered]);
      await expect(badges).toHaveText(["Not available", "Paused"]);
    });
  }

  for (const opens of [true, false])
    test(`leads from data of a newer version to ${opens ? "the page of the newest version" : "its link when the page does not open"}`, async ({ page }) => {
      const { notice, buttons } = await open(page, { journal: { state: "unknown", reason: "newer_version" } });
      await set(page, { opensPlaces: opens });
      await clipboard(page, true);
      await expect(buttons).toHaveText(["Open page"]);
      await buttons.first().click();
      await expect.poll(() => placesOpened(page)).toEqual(["newestVersion"]);
      if (opens) return expect(buttons).toHaveText(["Open page"]);
      await expect(notice).toContainText("Your browser did not open. Copy the link instead.");
      await buttons.first().click();
      await expect(notice).toContainText("Paste the link in your browser.");
      expect(await copiedTexts(page)).toEqual(["https://ownmcp.dev"]);
    });

  test("stands alone when the list of accounts itself is missing", async ({ page }) => {
    await page.goto("/accounts");
    await set(page, { accountsFailing: { _tag: "StoreMissing", store: "account_list" } });
    await lose(page, { account_list: { state: "missing" } });
    await running(page);
    const { notice, buttons } = view(page);
    await expect(notice).toBeVisible();
    await expect(buttons).toHaveText(["Start fresh"]);
    await expect(page.locator("[data-location]").getByRole("alert")).toHaveCount(1);
  });

  test("leaves no new sign-in in the list while a store is not open", async ({ page }) => {
    const { notice } = await open(page, {});
    const more = page.getByRole("button", { name: "More for alex-morgan", exact: true });
    const entry = page.getByRole("menuitem", { name: "Sign in again", exact: true });
    await more.click();
    await expect(entry).toBeVisible();
    await page.keyboard.press("Escape");
    await lose(page, { settings: missing });
    await looksAgain(page);
    await expect(notice).toBeVisible();
    await more.click();
    await expect(page.getByRole("menuitem").first()).toBeVisible();
    await expect(entry).toHaveCount(0);
  });

  for (const [place, unread] of [
    ["/accounts", "Your accounts could not be loaded."],
    ["/accounts/linkedin-1", "This account did not load."],
  ] as const) {
    test(`says the reason of a failed read once on ${place}, and leaves the new one below it when it knows none`, async ({ page }) => {
      await page.goto(place);
      await set(page, { accountsFailing: { _tag: "StorageFull", store: "the list of accounts", limit: "volume" } });
      await lose(page, { account_list: { state: "unknown", reason: "storage_full" } });
      await running(page);
      const { notice, again, buttons } = view(page);
      const alerts = page.locator("[data-location]").getByRole("alert");
      await expect(notice).toContainText("Make space, then try again.");
      await settle(page);
      await expect(alerts).toHaveCount(1);
      await set(page, { accountsFailing: { _tag: "StoreRefused" } });
      await lose(page, { account_list: { state: "unknown" } });
      await again.click();
      await expect(buttons).toHaveText(["Start fresh", "Try again"]);
      await expect(alerts.last()).toHaveText(`${unread} OwnMCP cannot open your data. Quit OwnMCP and open it again.`);
      await expect(alerts).toHaveCount(2);
    });
  }

  test("goes with the next look after the file is back, and the accounts are read again", async ({ page }) => {
    const { notice, badges } = await open(page, { accounts: { state: "locked" } });
    await expect(notice).toBeVisible();
    await enroll(page, [account("linkedin-1", "alex-morgan-real", "linkedin", "active")]);
    await lose(page, {});
    const before = await lists(page);
    await view(page).again.click();
    await expect(notice).toHaveCount(0);
    await expect.poll(() => lists(page)).toBeGreaterThan(before);
    await expect(badges).toHaveText(["Connected"]);
    await expect(page.getByText("alex-morgan-real", { exact: true })).toBeVisible();
    await expect(view(page).place).toBeFocused();
  });

  test("keeps its button busy during a new try, and the try looks once", async ({ page }) => {
    const { again, without, notice } = await open(page, { journal: missing });
    await expect(notice).toBeVisible();
    await settle(page);
    const before = await checks(page);
    await set(page, { holding: ["storage check"] });
    await again.click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await expect(again).toBeDisabled();
    await expect(without).toBeDisabled();
    await release(page);
    await expect(again).toBeEnabled();
    expect(await checks(page)).toBe(before + 1);
    await expect(again).toBeFocused();
  });

  test("leaves with a stopped engine", async ({ page }) => {
    const { notice, without, dialog } = await open(page, { journal: missing });
    await without.click();
    await expect(dialog).toBeVisible();
    await enter(page, "stopped");
    await expect(dialog).toHaveCount(0);
    await expect(notice).toHaveCount(0);
  });
});

test.describe("Start without it", () => {
  test("asks first, names what is lost and sends nothing until the person agrees", async ({ page }) => {
    const { without, dialog, cancel, confirm } = await open(page, { journal: missing });
    await without.click();
    await expect(dialog).toHaveAccessibleName("Start without the missing file?");
    await expect(page.locator("[data-slot=dialog-overlay]")).toBeVisible();
    await expect(dialog).toContainText("If you moved the file, put it back instead. Then you keep everything. An older copy does not know what was sent after it.");
    await expect(dialog.getByRole("definition")).toHaveText([
      "The record of sent messages and used limits. OwnMCP also reads your messages and profiles from the sites again.",
      "Every limit counts as used up until it resets.",
      "Your accounts, the limits you set and your active times.",
    ]);
    const [warning, button] = [await dialog.getByText(second, { exact: true }).boundingBox(), await confirm.boundingBox()];
    expect(warning !== null && button !== null && warning.y + warning.height <= button.y).toBe(true);
    await cancel.click();
    await expect(dialog).toHaveCount(0);
    await expect(without).toBeFocused();
    expect(await renewals(page)).toEqual([]);
  });

  test("names what a new list of assistants on the private network loses, and leaves the accounts in use", async ({ page }) => {
    const { without, notice, dialog, confirm, started, badges } = await open(page, { registrations: missing });
    await expect(notice).toContainText("The file with the assistants on your private network is missing from your device. If you moved it, put it back, then try again.");
    await expect(badges).toHaveText(["Connected", "Paused"]);
    await without.click();
    await expect(dialog).toHaveAccessibleName("Start without the missing file?");
    await expect(dialog).toContainText("If you moved the file, put it back instead. Then these assistants stay signed in. With an older copy, assistants that you removed since then have access again.");
    await expect(dialog.getByRole("definition")).toHaveText([
      "The sign-ins and the rights of the assistants on your private network.",
      "Each assistant on your private network has to sign in again. It can then read and write until you change it under Assistants.",
      "Your accounts, your limits and the assistants on this device.",
    ]);
    await expect(dialog.getByText(second, { exact: true })).toHaveCount(0);
    await settle(page);
    await confirm.click();
    await expect(started).toHaveText("OwnMCP started a new list of assistantsEach assistant on your private network has to sign in again.");
    await expect(notice).toHaveCount(0);
    expect(await renewals(page)).toEqual(["registrations"]);
  });

  test("shows the times of the engine", async ({ page }) => {
    await page.clock.install({ time: new Date(2026, 11, 24, 15) });
    const until = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();
    const limit = { account: "linkedin-1", integration: "linkedin", key: "class", name: "message", label: "Messages" } as const;
    const { without, dialog } = await open(page, { journal: missing });
    await set(page, { usedLimits: [{ ...limit, window: "utcDay", until: until(25, 3) }, { ...limit, name: "invite", window: "utcWeek", until: until(28, 2) }] });
    await without.click();
    await expect(dialog).toContainText("Every limit counts as used up until it resets. Assistants can use your accounts again tomorrow at 03:00. Weekly limits reset on Monday at 02:00.");
    expect(await renewals(page)).toEqual([]);
  });

  test("starts one new store once for a double click, and says so afterwards", async ({ page }) => {
    const { without, confirm, notice, started, badges, place } = await open(page, { settings: missing });
    await without.click();
    await expect(confirm).toBeVisible();
    await settle(page);
    await confirm.dblclick();
    await expect(started).toHaveText("OwnMCP started with new settingsThe limits that come with OwnMCP apply again, and assistants can act at any time. Open an account to set your own limits.");
    await expect(notice).toHaveCount(0);
    await expect(badges).toHaveText(["Connected", "Paused"]);
    await expect(place).toBeFocused();
    expect(await renewals(page)).toEqual(["settings"]);
  });

  for (const key of ["Enter", "Space"]) {
    test(`sends nothing for a second ${key} while its dialog closes`, async ({ page }) => {
      const { without, confirm, failure } = await open(page, { journal: missing });
      await set(page, { renewal: full });
      await closeSlowly(page);
      await without.click();
      await confirm.focus();
      await page.keyboard.press(key);
      await expect(failure).toBeVisible();
      await page.keyboard.press(key);
      await settle(page);
      expect(await renewals(page)).toEqual(["journal"]);
    });
  }

  test("starts two new stores one after the other, with a look before each", async ({ page }) => {
    const { without, dialog, confirm, notice } = await open(page, { journal: missing, settings: missing });
    await without.click();
    await expect(dialog).toHaveAccessibleName("Start without the missing files?");
    await expect(dialog.getByRole("term")).toHaveText(["Lost", "Limits", "Then", "Stays"]);
    await expect(dialog).toContainText(second);
    await settle(page);
    const before = await page.evaluate(() => window.ownmcpShell.requests.length);
    await confirm.click();
    await expect(notice).toHaveCount(0);
    expect(await renewals(page)).toEqual(["journal", "settings"]);
    const sent = await page.evaluate((from) => window.ownmcpShell.requests.slice(from).filter((tag) => tag.startsWith("storage")), before);
    expect(sent.slice(0, 5)).toEqual(["storage check", "storage renew", "storage check", "storage renew", "storage check"]);
  });

  test("goes on to the second store after the person left the page", async ({ page }) => {
    const { without, confirm } = await open(page, { journal: missing, settings: missing });
    await without.click();
    await set(page, { holding: ["storage renew"] });
    await confirm.click();
    await expect.poll(() => renewals(page)).toEqual(["journal"]);
    await page.getByRole("link", { name: "Assistants" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Assistants");
    await release(page);
    await expect.poll(() => renewals(page)).toEqual(["journal", "settings"]);
  });

  test("sends nothing when the file came back and the page does not know it yet", async ({ page }) => {
    const { without, confirm, dialog, notice } = await open(page, { journal: missing });
    await without.click();
    await expect(confirm).toBeVisible();
    await lose(page, {});
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    expect(await renewals(page)).toEqual([]);
  });

  test("sends nothing for a store that the person did not read about", async ({ page }) => {
    const { without, confirm, notice } = await open(page, { journal: missing });
    await without.click();
    await expect(confirm).toBeVisible();
    await lose(page, { journal: missing, settings: missing });
    await confirm.click();
    await expect(notice).toContainText("The files with your limits, your active times and the record of sent messages are missing");
    expect(await renewals(page)).toEqual([]);
  });

  test("leaves the second store alone when it came back after the first", async ({ page }) => {
    const { without, confirm, notice } = await open(page, { journal: missing, settings: missing });
    await without.click();
    await set(page, { holding: ["storage renew"] });
    await confirm.click();
    await expect.poll(() => renewals(page)).toEqual(["journal"]);
    await lose(page, { journal: { renewedAt: new Date().toISOString() } });
    await release(page);
    await expect(notice).toHaveCount(0);
    expect(await renewals(page)).toEqual(["journal"]);
  });

  for (const [name, after] of [
    ["the file is back", {}],
    ["the register is lost too", { journal: missing, accounts: { state: "missing" } }],
    ["the device has no room", { journal: { state: "missing", reason: "storage_full" } }],
  ] as const) {
    test(`leaves the focus at its place when its button goes under the dialog because ${name}`, async ({ page }) => {
      const { without, dialog, place } = await open(page, { journal: missing });
      await without.click();
      await expect(dialog).toBeVisible();
      await settle(page);
      await lose(page, after);
      await looksAgain(page);
      await expect(dialog).toHaveCount(0);
      await expect(without).toHaveCount(0);
      await expect(place).toBeFocused();
    });
  }

  test("closes its dialog when the state changes, and does not open it again by itself", async ({ page }) => {
    const { without, dialog, notice } = await open(page, { journal: missing });
    await without.click();
    await expect(dialog).toBeVisible();
    await lose(page, { journal: { state: "key_missing", canRenew: true } });
    await looksAgain(page);
    await expect(dialog).toHaveCount(0);
    await lose(page, { journal: missing });
    await looksAgain(page);
    await expect(notice).toContainText("is missing from your device");
    await expect(dialog).toHaveCount(0);
    expect(await renewals(page)).toEqual([]);
  });

  test("says why it did not finish, and can be tried again", async ({ page }) => {
    const { without, confirm, failure, notice } = await open(page, { journal: missing });
    await set(page, { renewal: full });
    await without.click();
    await confirm.click();
    await expect(failure).toHaveText("Starting with a new file did not finish. Your device has no room to save this, so make space first. You can try again.");
    await expect(notice).toBeVisible();
    await expect(without).toBeFocused();
    await set(page, { renewal: null });
    await without.click();
    await confirm.click();
    await expect(notice).toHaveCount(0);
    await expect(failure).toHaveCount(0);
    expect(await renewals(page)).toEqual(["journal", "journal"]);
  });

  const ends: ReadonlyArray<readonly [name: string, act: (page: Page) => Promise<unknown>]> = [
    ["the file is back", (page) => lose(page, {}).then(() => looksAgain(page))],
    ["the keyring is locked", (page) => lose(page, { journal: { state: "locked" } }).then(() => looksAgain(page))],
    ["the person tries again", (page) => view(page).again.click()],
    ["the engine stopped", (page) => enter(page, "stopped")],
  ];

  for (const [name, act] of ends) {
    test(`no longer says why it did not finish once ${name}`, async ({ page }) => {
      const { without, confirm, failure } = await open(page, { journal: missing });
      await set(page, { renewal: full });
      await without.click();
      await confirm.click();
      await expect(failure).toBeVisible();
      await act(page);
      await expect(failure).toHaveCount(0);
      expect(await renewals(page)).toEqual(["journal"]);
    });
  }

  test("says why it did not finish also when the state changed in the meantime", async ({ page }) => {
    const { without, confirm, failure, notice } = await open(page, { journal: missing });
    await without.click();
    await set(page, { renewal: full, holding: ["storage renew"] });
    await confirm.click();
    await expect.poll(() => renewals(page)).toEqual(["journal"]);
    await lose(page, { journal: { state: "missing", reason: "storage_full" } });
    await release(page);
    await expect(notice).toContainText("Make space, then try again.");
    await expect(failure).toHaveText("Starting with a new file did not finish. Your device has no room to save this, so make space first. You can try again.");
  });

  test("speaks of the key and not of a missing file when the key is gone", async ({ page }) => {
    const { without, dialog } = await open(page, { journal: { state: "key_missing", canRenew: true } });
    await without.click();
    await expect(dialog).toHaveAccessibleName("Start with a new record?");
    await expect(dialog).toContainText("Nothing can open the old record without its key. OwnMCP puts it aside and deletes nothing.");
    await expect(dialog).toContainText(second);
  });

  test("keeps the warning, its buttons and a scroll bar in view in the smallest window", async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 480 });
    const { without, dialog, confirm } = await open(page, { journal: missing, settings: missing });
    await without.click();
    await settle(page);
    await expect(dialog.getByText(second, { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(confirm).toBeInViewport({ ratio: 1 });
    const bar = dialog.locator("[data-slot=scroll-area-thumb]");
    await expect(bar).toBeInViewport();
    await resize(page, { width: 1120, height: 900 });
    await expect(bar).toBeHidden();
  });
});

test.describe("Start fresh", () => {
  const path = "/opt/OwnMCP/guides/start-fresh.txt";

  const guided = async (page: Page, changes: Changes) => {
    const shown = await open(page, {});
    await set(page, { startFresh: path });
    await lose(page, changes);
    await looksAgain(page);
    await expect(shown.notice).toBeVisible();
    return shown;
  };

  test("opens the guide first", async ({ page }) => {
    const { fresh, dialog } = await guided(page, { accounts: { state: "missing" } });
    await fresh.click();
    await expect(dialog).toHaveAccessibleName("Start fresh?");
    await expect(dialog.getByRole("definition").last()).toHaveText("Everything on LinkedIn. Your old data stays on your device.");
    await expect(dialog.getByRole("listitem")).toHaveText([
      "1.Open the guide first.",
      "2.Quit OwnMCP from its tray icon.",
      "3.Move its data folder away, as the guide shows.",
      `4.Open OwnMCP. Add your accounts and connect your assistants again.${rights}`,
    ]);
    await expect(dialog.getByText(second, { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Open the guide", exact: true }).click();
    await expect.poll(() => placesOpened(page)).toEqual(["freshStartGuide"]);
    await expect(dialog.getByRole("button", { name: "Open the guide", exact: true })).toBeVisible();
  });

  test("copies no path at a double click when the guide does not open", async ({ page }) => {
    const { fresh, dialog } = await guided(page, { accounts: { state: "missing" } });
    await set(page, { opensPlaces: false });
    await clipboard(page, true);
    await fresh.click();
    await dialog.getByRole("button", { name: "Open the guide", exact: true }).click();
    await expect(dialog.getByRole("status")).toHaveText("The guide did not open.");
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await settle(page);
    await expect(dialog.getByRole("button", { name: "Copy path", exact: true })).toBeEnabled();
    expect(await copiedTexts(page)).toEqual([]);
    expect(await placesOpened(page)).toEqual(["freshStartGuide"]);
  });

  for (const late of [false, true])
    test(`forgets a guide that did not open once the question closes${late ? ", also when the answer comes later" : ""}`, async ({ page }) => {
      const { fresh, dialog } = await guided(page, { accounts: { state: "missing" } });
      const guide = dialog.getByRole("button", { name: "Open the guide", exact: true });
      await set(page, { opensPlaces: false, holding: late ? ["place_open"] : [] });
      await fresh.click();
      await guide.click();
      if (late) await expect(guide).toBeDisabled();
      else await expect(dialog.getByRole("status")).toHaveText("The guide did not open.");
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await fresh.click();
      await release(page);
      await settle(page);
      await expect(guide).toBeEnabled();
      await expect(dialog.getByText(path, { exact: true })).toHaveCount(0);
      expect(await placesOpened(page)).toEqual(["freshStartGuide"]);
    });

  for (const [works, label, note] of [
    [true, "Copied", "Copied"],
    [false, "Copy path", "Copying did not work. Select the path and copy it yourself."],
  ] as const)
    test(`shows the path of a guide that does not open, ${works ? "and copies it" : "also when copying fails"}`, async ({ page }) => {
      const { fresh, dialog } = await guided(page, { accounts: { state: "missing" } });
      await set(page, { opensPlaces: false });
      await clipboard(page, works);
      await fresh.click();
      await dialog.getByRole("button", { name: "Open the guide", exact: true }).click();
      await expect(dialog.getByRole("status")).toHaveText("The guide did not open.");
      await expect(dialog.getByRole("listitem").first()).toContainText(`1.Open the guide first. In your file manager, press Ctrl and L together, and paste this path. Then open the file.${path}`);
      await dialog.getByRole("button", { name: "Copy path", exact: true }).click();
      await expect(dialog.getByRole("status")).toHaveText(note);
      await expect(dialog.getByRole("button", { name: label, exact: true })).toBeVisible();
      expect(await copiedTexts(page)).toEqual(works ? [path] : []);
      expect(await placesOpened(page)).toEqual(["freshStartGuide"]);
    });

  test("is no way out of a broken key: the guide shows the entry, and the notice changes once the entry is gone", async ({ page }) => {
    const { notice, buttons, dialog, again } = await guided(page, { journal: { state: "key_malformed" } });
    await expect(notice).toContainText("Remove exactly this entry, as the guide shows.");
    await expect(buttons).toHaveText(["Show how", "Try again"]);
    await buttons.first().click();
    await expect(dialog).toHaveAccessibleName("Remove the damaged entry");
    await expect(dialog).toContainText("Your keyring has more entries of OwnMCP, and they look alike. Each of them opens a part of your data.Remove only this one entry.");
    await expect(dialog.getByRole("listitem")).toHaveText([
      '1.Open the guide.Go to the part "If an entry is not a key".',
      "2.Quit OwnMCP from its tray icon.",
      "3.Remove the entry for the record of sent messages and used limits, as the guide shows.",
      "4.Open OwnMCP again. It then shows you how to go on.",
    ]);
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
    await lose(page, { journal: { state: "key_missing", canRenew: true } });
    await again.click();
    await expect(notice).toContainText("Your keyring no longer has the key for the record of sent messages and used limits.");
    await expect(buttons).toHaveText(["Start without it", "Try again"]);
    expect(await renewals(page)).toEqual([]);
  });

  test("names the folder when this copy has no guide", async ({ page }) => {
    const { fresh, dialog } = await open(page, { journal: { state: "unknown" } });
    await fresh.click();
    await expect(dialog.getByRole("listitem")).toHaveText(["1.Quit OwnMCP from its tray icon.", "2.Move its data folder away. The folder is named dev.ownmcp.desktop.", `3.Open OwnMCP. Add your accounts and connect your assistants again.${rights}`]);
    await expect(dialog.getByText(second, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Open the guide" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
    await expect(fresh).toBeFocused();
    expect(await renewals(page)).toEqual([]);
  });
});

test.describe("the page of an account", () => {
  const work = (page: Page, changes: Changes) => open(page, changes, "/accounts/linkedin-1");

  for (const [name, changes, title, reason, keepsTimes] of [
    ["the record is missing", { journal: missing }, "The limits of this account did not load.", "OwnMCP needs the missing file for them.", true],
    ["the settings are missing", { settings: missing }, "The limits and active times of this account did not load.", "They are in the missing file.", false],
    ["the keyring is locked", { journal: { state: "locked" }, settings: { state: "locked" }, accounts: { state: "locked" } }, "The limits and active times of this account did not load.", "They are stored with your data and come back once it is open.", false],
    ["the key of the record is gone", { journal: { state: "key_missing", canRenew: true } }, "The limits of this account did not load.", "OwnMCP cannot open the file it needs for them.", true],
  ] as const) {
    test(`has a sentence in place of its switch and says why a part is not shown when ${name}`, async ({ page }) => {
      await page.goto("/accounts/linkedin-1");
      await set(page, { schedule: schedules.open });
      const { notice, use, limits, times, badges } = await work(page, changes);
      await set(page, { schedule: schedules.open });
      await reread(page);
      await expect(notice).toBeVisible();
      await expect(use).toHaveCount(0);
      await expect(page.locator("[data-part=use]")).toHaveText("Assistants and apps cannot use this account");
      await expect(badges).toHaveText("Not available");
      await expect(page.getByText(title, { exact: true })).toBeVisible();
      await expect(page.getByText(reason, { exact: true })).toBeVisible();
      await expect(limits).toHaveCount(0);
      await expect(times).toHaveCount(keepsTimes ? 1 : 0);
      await expect(page.locator("[data-location]").getByRole("alert")).toHaveCount(1);
      await expect(page.locator("[data-part=hint]")).toHaveCount(0);
    });
  }

  for (const [name, changes, offered] of [
    ["while the record is missing", { journal: missing }, ["Remove account", "Delete data on this device"]],
    ["but no deletion while the register is missing", { accounts: { state: "missing" } }, ["Remove account"]],
    ["but no deletion while the keyring is locked", { accounts: { state: "locked" } }, ["Remove account"]],
  ] as const) {
    test(`offers to remove the account ${name}`, async ({ page }) => {
      const { more, notice } = await work(page, changes);
      await expect(notice).toBeVisible();
      await more.click();
      await expect(page.getByRole("menuitem")).toHaveText(["Show activity", ...offered]);
    });
  }

  test("does not offer to go on with a deletion while the register is missing", async ({ page }) => {
    await page.goto("/accounts/linkedin-1");
    await enroll(page, [alex("deleting")]);
    await running(page);
    const again = page.locator("[data-part=use]").getByRole("button", { name: "Try again", exact: true });
    await expect(again).toBeEnabled();
    await lose(page, { accounts: { state: "missing" } });
    await looksAgain(page);
    await expect(view(page).notice).toBeVisible();
    await expect(again).toBeDisabled();
  });

  test("closes the dialog of a deletion that the engine would refuse", async ({ page }) => {
    const { more, dialog, notice } = await work(page, {});
    await more.click();
    await page.getByRole("menuitem", { name: "Delete data on this device", exact: true }).click();
    await expect(dialog).toBeVisible();
    await lose(page, { accounts: { state: "missing" } });
    await looksAgain(page);
    await expect(dialog).toHaveCount(0);
    await expect(notice).toBeVisible();
    expect(await page.evaluate(() => [window.ownmcpShell.disconnects, window.ownmcpShell.deletions])).toEqual([[], []]);
  });

  test("gives the focus of a hidden limit to the panel that stays", async ({ page }) => {
    const { limits, notice, use } = await work(page, {});
    await limits.getByRole("slider").first().focus();
    await lose(page, { settings: missing });
    await looksAgain(page);
    await expect(notice).toBeVisible();
    await expect(page.locator("[data-part=use]")).toBeFocused();
    await expect(use).toHaveCount(0);
  });

  test("says until when each limit is used up after a new record, and is quiet once the engine frees them", async ({ page }) => {
    await page.clock.install({ time: new Date(2026, 11, 24, 15) });
    const until = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();
    await page.goto("/accounts/linkedin-1");
    const rows = await page.evaluate(() => window.ownmcpShell.limits.rows);
    const spent = rows.map((row) => (row.window === "minute" ? row : { ...row, spentReason: "journal_renewed" as const, resetAt: row.window === "utcWeek" ? until(28, 1) : until(25, 1) }));
    await set(page, { limits: { rows: spent, unread: null, refused: null }, stores: storesWith({ journal: { renewedAt: new Date(2026, 11, 24, 14).toISOString() } }) });
    await enroll(page, [alex("active")]);
    await running(page);
    const { started, limits, badges } = view(page);
    await expect(started).toHaveText("OwnMCP started a new recordEvery limit counts as used up until it resets. Assistants can use your accounts again tomorrow at 01:00.");
    await expect(badges).toHaveText("Connected");
    await expect(limits.getByRole("listitem")).toHaveText([
      "Messages20 a dayUsed up until tomorrow at 01:00",
      "Connection requests100 a weekUsed up until Monday at 01:00",
      "Sending6 a minute",
      "All actions together2,000 a dayUsed up until tomorrow at 01:00",
    ]);
    await set(page, { limits: { rows, unread: null, refused: null } });
    await looksAgain(page);
    await expect(started).toHaveCount(0);
    await expect(limits.getByRole("listitem").first()).toHaveText("Messages20 a day");
  });

  test("names its own limits and the assistant after new settings, for one day", async ({ page }) => {
    await page.clock.install({ time: new Date(2026, 11, 24, 15) });
    const { started } = await work(page, { settings: { renewedAt: new Date(2026, 11, 24, 14).toISOString() } });
    await expect(started).toHaveText(
      "OwnMCP started with new settingsThe limits that come with OwnMCP apply again, and assistants can act at any time. Set your own limits below, and tell your assistant your active times.",
    );
    await lose(page, { settings: { renewedAt: new Date(2026, 11, 23, 14).toISOString() } });
    await looksAgain(page);
    await expect(started).toHaveCount(0);
  });
});
