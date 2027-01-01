import type { Page } from "@playwright/test";
import type { ClassResult, HeldCause } from "@ownmcp.dev/contracts/account-data";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import { account, closeSlowly, enroll, enter, heldReplies, lists, release, reread, set } from "./accounts.ts";
import { expect, pauseClock, running, settle, test } from "./fixture.ts";
import { schedules } from "./schedules.ts";

const alex = (state: AccountState) => account("linkedin-1", "alex-morgan", "linkedin", state);

const sam = (state: AccountState) => account("linkedin-2", "sam-lee", "linkedin", state);

const request = { account: "linkedin-1", files: "keep" };

const retried = "OwnMCP also tries again by itself every 30 seconds.";

const view = (page: Page) => {
  const panel = page.locator("[data-location]");
  const dialog = page.getByRole("dialog");
  return {
    more: page.getByRole("button", { name: "More", exact: true }),
    entries: page.getByRole("menuitem"),
    entry: page.getByRole("menuitem", { name: "Delete data on this device", exact: true }),
    dialog,
    confirm: dialog.getByRole("button", { name: /^(Remove and delete|Delete) data$/ }),
    badge: panel.locator("[data-slot=badge]"),
    use: panel.locator("[data-part=use]"),
    data: page.getByRole("region", { name: "Data on this device" }),
    again: page.getByRole("button", { name: "Try again", exact: true }),
    gone: page.getByText("This account is no longer on this device", { exact: true }),
    done: page.getByRole("group", { name: "Account deleted from this device. alex-morgan on LinkedIn", exact: true }),
    rows: panel.getByRole("listitem"),
    failure: page.getByRole("alert"),
  };
};

const open = async (page: Page, state: AccountState) => {
  await page.goto("/accounts/linkedin-1");
  await enroll(page, [alex(state), sam("paused")]);
  await running(page);
  await expect(view(page).badge).toBeVisible();
  return view(page);
};

const ask = async (page: Page, state: AccountState) => {
  const shown = await open(page, state);
  await shown.more.click();
  await shown.entry.click();
  await expect(shown.dialog).toBeVisible();
  return shown;
};

const sent = (page: Page) => page.evaluate(() => ({ disconnects: window.ownmcpShell.disconnects, deletions: window.ownmcpShell.deletions }));

const sized = (page: Page, apparent: number) =>
  set(page, { storage: { shown: { destinations: [], selections: [], accounts: [{ selector: "linkedin-2", apparent: 5_000_000, allocated: 5_000_000 }, { selector: "linkedin-1", apparent, allocated: apparent }], other: { apparent: 0, allocated: 0 } }, unread: null, keeps: {}, refusals: {} } });

const part = (name: "mirror" | "browser", cause?: HeldCause): ClassResult => (cause === undefined ? { name, result: "erased" } : { name, result: "held", cause });

const holds = (page: Page, mirror?: HeldCause, browser?: HeldCause, state: "deleting" | "disconnected" = "deleting") => set(page, { deletion: { state, classes: [part("browser", browser), part("mirror", mirror)] } });

const full = { refused: { _tag: "StorageFull", store: "accounts", limit: "volume" } } as const;

const erases = (page: Page) => set(page, { deletion: { state: "erased", classes: [part("browser"), part("mirror")] } });

test.describe("the menu on the page of the account", () => {
  for (const [state, offered] of [
    ["active", ["Sign in again", "Remove account", "Delete data on this device"]],
    ["paused", ["Remove account", "Delete data on this device"]],
    ["checkpoint", ["Remove account", "Delete data on this device"]],
    ["signedOut", ["Remove account", "Delete data on this device"]],
    ["disconnected", ["Delete data on this device"]],
  ] as const) {
    test(`offers an account in the state ${state} ${offered.join(" and ")}, in the list too`, async ({ page }) => {
      const { more, entries, rows } = await open(page, state);
      await more.click();
      await expect(entries).toHaveText(["Show activity", ...offered]);
      await page.keyboard.press("Escape");
      await crumb(page).click();
      await rows.getByRole("button", { name: "More for alex-morgan", exact: true }).click();
      await expect(entries).toHaveText(["Show activity", ...offered]);
    });
  }

  for (const state of ["deleting", "unsupported"] as const) {
    test(`is not there for an account in the state ${state}`, async ({ page }) => {
      const { more } = await open(page, state);
      await expect(more).toHaveCount(0);
    });
  }

  test("a double click on the entry leaves the dialog open and deletes nothing", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 480 });
    const { more, entry, dialog } = await open(page, "disconnected");
    await more.click();
    await settle(page);
    await entry.dblclick();
    await settle(page);
    await expect(dialog).toBeVisible();
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [] });
  });
});

test.describe("the menu in the list", () => {
  const list = async (page: Page, state: AccountState) => {
    await page.goto("/accounts");
    await enroll(page, [alex(state), sam("paused")]);
    await running(page);
    await view(page).rows.getByRole("button", { name: "More for alex-morgan", exact: true }).click();
    await settle(page);
    return view(page);
  };

  for (const [state, title] of [
    ["active", "Remove this account and delete its data?"],
    ["disconnected", "Delete the data of this account?"],
  ] as const)
    test(`leads from an account in the state ${state} to its page with the question, also after a double click, and Cancel deletes nothing`, async ({ page }) => {
      const { entry, dialog } = await list(page, state);
      await entry.dblclick();
      await at(page, "/accounts/linkedin-1");
      await expect(dialog).toHaveAccessibleName(title);
      await settle(page);
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      expect(await sent(page)).toEqual({ disconnects: [], deletions: [] });
    });

  test("gives the focus to the heading after Cancel, and asks nothing on the page of the account at the next visit", async ({ page }) => {
    const { entry, dialog, rows, badge } = await list(page, "active");
    await entry.press("Enter");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(heading(page)).toBeFocused();
    await crumb(page).click();
    await rows.getByRole("link", { name: /alex-morgan/ }).click();
    await expect(badge).toHaveText("Connected");
    await settle(page);
    await expect(dialog).toHaveCount(0);
  });

  test("asks nothing again after Cancel when the account is connected and disconnected later", async ({ page }) => {
    const { entry, dialog, badge } = await list(page, "disconnected");
    await entry.click();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    for (const [state, word] of [
      ["active", "Connected"],
      ["disconnected", "Disconnected"],
    ] as const) {
      await enroll(page, [alex(state), sam("paused")]);
      await reread(page);
      await expect(badge).toHaveText(word);
    }
    await settle(page);
    await expect(dialog).toHaveCount(0);
  });

  test("offers no way to the data while OwnMCP cannot open the file with the accounts", async ({ page }) => {
    await page.goto("/accounts");
    await set(page, { stores: [{ store: "accounts", state: "locked", restartFirst: false, canRenew: false, reason: null, renewedAt: null }] });
    await enroll(page, [alex("active"), sam("paused")]);
    await running(page);
    const { entries, rows } = view(page);
    await rows.getByRole("button", { name: "More for alex-morgan", exact: true }).click();
    await expect(entries).toHaveText(["Show activity", "Remove account"]);
  });

  test("leads to the activity of the account", async ({ page }) => {
    await list(page, "active");
    await page.getByRole("menuitem", { name: "Show activity", exact: true }).click();
    await at(page, "/activity/linkedin-1");
  });
});

test("the list says that the data is not deleted yet once the deletion waits for a person", async ({ page }) => {
  const { confirm, rows } = await ask(page, "active");
  await holds(page, "locked");
  await set(page, { holding: ["account delete"] });
  await confirm.click();
  await expect.poll(() => heldReplies(page)).toBe(1);
  await enroll(page, [alex("deleting"), sam("paused")]);
  await crumb(page).click();
  const badge = rows.filter({ hasText: "alex-morgan" }).locator("[data-slot=badge]");
  await expect(badge).toHaveText("Deleting");
  await release(page);
  await expect(badge).toHaveText("Not deleted yet");
});

test.describe("the dialog", () => {
  test("of a connected account names what ends, what is deleted, what stays and what comes later", async ({ page }) => {
    const { dialog, confirm } = await ask(page, "active");
    await expect(dialog).toHaveAccessibleName("Remove this account and delete its data?");
    await expect(dialog).toHaveAccessibleDescription("alex-morgan on LinkedIn");
    await expect(dialog.getByRole("term")).toHaveText(["Ends", "Deleted", "Stays", "Later"]);
    await expect(dialog.getByRole("definition")).toHaveText([
      "Assistants and apps can no longer use it.",
      "Saved messages and profiles, and the sign-in. This cannot be undone.",
      "Your account on LinkedIn. OwnMCP also keeps the limits, the active times, a record of changes, and which assistants could use it.",
      "If you sign in again, it starts as a new account. Used limits still count until they reset.",
    ]);
    await expect(confirm).toHaveText("Remove and delete data");
  });

  test("of a disconnected account has nothing left to end", async ({ page }) => {
    const { dialog, confirm } = await ask(page, "disconnected");
    await expect(dialog).toHaveAccessibleName("Delete the data of this account?");
    await expect(dialog.getByRole("term")).toHaveText(["Deleted", "Stays", "Later"]);
    await expect(confirm).toHaveText("Delete data");
  });

  test("shows the size of the data once the engine reports it, and waits for nothing until then", async ({ page }) => {
    const { more, entry, dialog, confirm } = await open(page, "disconnected");
    await sized(page, 412_345_678);
    await set(page, { holding: ["storage show"] });
    await more.click();
    await entry.click();
    await expect(dialog).toContainText("Saved messages and profiles, and the sign-in. This cannot be undone.");
    await expect(confirm).toBeEnabled();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await release(page);
    await expect(dialog).toContainText("Saved messages and profiles, and the sign-in: 412 MB on this device. This cannot be undone.");
  });

  test("has its sentence without a number when the size cannot be read", async ({ page }) => {
    const { more, entry, dialog, confirm } = await open(page, "disconnected");
    await set(page, { storage: { shown: null, unread: { _tag: "StoreRefused" }, keeps: {}, refusals: {} } });
    await more.click();
    await entry.click();
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.requests.includes("storage show"))).toBe(true);
    await settle(page);
    await expect(dialog).toContainText("Saved messages and profiles, and the sign-in. This cannot be undone.");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(confirm).toBeEnabled();
  });

  for (const [name, recorded, deleted] of [
    ["names the recordings of an account that has some", [{ account: "linkedin-1", bytes: 640, opens: true }], "Saved messages and profiles, recordings, and the sign-in"],
    ["names no recordings of another account or of a site", [{ account: "linkedin-2", bytes: 640, opens: true }, { site: "www.linkedin.com", bytes: 640, opens: true }], "Saved messages and profiles, and the sign-in"],
    ["names recordings while nobody can tell whether the account has some", { refused: { _tag: "StoreLocked", store: "accounts", cause: "locked" } }, "Saved messages and profiles, recordings, and the sign-in"],
  ] as const) {
    test(name, async ({ page }) => {
      const { more, entry, dialog, confirm } = await open(page, "disconnected");
      await set(page, { recorded });
      await more.click();
      await entry.click();
      await expect.poll(() => page.evaluate(() => window.ownmcpShell.requests.includes("capture delete"))).toBe(true);
      await settle(page);
      await expect(dialog).toContainText(`${deleted}. This cannot be undone.`);
      await expect(confirm).toBeEnabled();
    });
  }

  test("waits for the answer whether the account has recordings, each time it opens, and names them before anyone can delete", async ({ page }) => {
    const { more, entry, dialog, confirm } = await open(page, "disconnected");
    await more.click();
    await entry.click();
    await expect(confirm).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await set(page, { recorded: [{ account: "linkedin-1", bytes: 640, opens: true }], holding: ["capture delete"] });
    await more.click();
    await entry.click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await expect(confirm).toBeDisabled();
    await release(page);
    await expect(confirm).toBeEnabled();
    await expect(dialog).toContainText("Saved messages and profiles, recordings, and the sign-in. This cannot be undone.");
  });

  test("names recordings and deletes when that answer stays out", async ({ page }) => {
    const { more, entry, dialog, confirm, done } = await open(page, "disconnected");
    await set(page, { holding: ["capture delete"] });
    await more.click();
    await entry.click();
    await expect(confirm).toBeEnabled();
    await expect(dialog).toContainText("Saved messages and profiles, recordings, and the sign-in. This cannot be undone.");
    await confirm.click();
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
  });

  for (const [name, leave] of [
    ["Cancel", (page: Page) => page.getByRole("button", { name: "Cancel", exact: true }).click()],
    ["Escape", (page: Page) => page.keyboard.press("Escape")],
    ["Enter right after it opens, then Escape", (page: Page) => page.keyboard.press("Enter").then(() => page.keyboard.press("Escape"))],
  ] as const) {
    test(`${name} deletes nothing and gives the focus back to the menu`, async ({ page }) => {
      const { dialog, more, badge } = await ask(page, "active");
      await expect(dialog).toBeFocused();
      await leave(page);
      await expect(dialog).toHaveCount(0);
      await expect(more).toBeFocused();
      await expect(badge).toHaveText("Connected");
      expect(await sent(page)).toEqual({ disconnects: [], deletions: [] });
    });
  }

  test("waits while the engine restarts", async ({ page }) => {
    const { confirm } = await ask(page, "active");
    await enter(page, "restarting");
    await expect(confirm).toBeDisabled();
    await confirm.click({ force: true });
    await running(page);
    await expect(confirm).toBeEnabled();
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [] });
  });

  test("closes when the account is removed elsewhere, and its menu then offers only the deletion", async ({ page }) => {
    const { more, entries, dialog, badge } = await open(page, "active");
    await more.click();
    await page.getByRole("menuitem", { name: "Remove account" }).click();
    await expect(dialog).toBeVisible();
    await enroll(page, [alex("disconnected"), sam("paused")]);
    await reread(page);
    await expect(badge).toHaveText("Disconnected");
    await expect(dialog).toHaveCount(0);
    await more.click();
    await expect(entries).toHaveText(["Show activity", "Delete data on this device"]);
  });

  test("keeps its buttons in view in the smallest window and scrolls to its last line", async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 480 });
    const { dialog, confirm } = await ask(page, "active");
    await settle(page);
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole("heading")).toBeInViewport({ ratio: 1 });
    expect(await dialog.locator("span").first().boundingBox()).toMatchObject({ width: 40, height: 40 });
    const last = dialog.getByRole("definition").last();
    await expect(last).not.toBeInViewport({ ratio: 0.9 });
    await page.keyboard.press("Tab");
    await page.keyboard.press("End");
    await expect(last).toBeInViewport({ ratio: 0.9 });
    await expect(confirm).toBeInViewport({ ratio: 1 });
  });
});

for (const [name, press, release] of [
  ["the mouse", (page: Page) => page.mouse.down(), (page: Page) => page.mouse.up()],
  ["Space", (page: Page) => page.keyboard.down("Space"), (page: Page) => page.keyboard.up("Space")],
] as const) {
  test(`an account that was connected elsewhere closes the dialog under a button that ${name} holds, and the release sends nothing`, async ({ page }) => {
    const { confirm, dialog, badge } = await ask(page, "disconnected");
    await settle(page);
    await expect(confirm).toBeEnabled();
    await confirm.hover();
    await confirm.focus();
    await press(page);
    await enroll(page, [alex("active"), sam("paused")]);
    await reread(page);
    await expect(badge).toHaveText("Connected");
    await release(page);
    await expect(dialog).toHaveCount(0);
    await settle(page);
    await expect(badge).toHaveText("Connected");
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [] });
  });
}

test("an account that was removed elsewhere closes the dialog that would remove it too", async ({ page }) => {
  const { dialog, badge } = await ask(page, "active");
  await enroll(page, [alex("disconnected"), sam("paused")]);
  await reread(page);
  await expect(badge).toHaveText("Disconnected");
  await expect(dialog).toHaveCount(0);
});

test("a press that arrives while the dialog closes for a new state sends nothing", async ({ page }) => {
  const { confirm, badge } = await ask(page, "disconnected");
  await expect(confirm).toBeEnabled();
  await page.addStyleTag({ content: "[data-slot=dialog-content] { animation-duration: 5s !important }" });
  const button = await confirm.elementHandle();
  await enroll(page, [alex("active"), sam("paused")]);
  await reread(page);
  await expect(badge).toHaveText("Connected");
  await expect(page.locator("[data-slot=dialog-content]")).toContainText("Delete the data of this account?");
  await button?.evaluate((element) => element instanceof HTMLElement && element.click());
  await expect(page.locator("[data-slot=dialog-content]")).toHaveCount(0, { timeout: 10_000 });
  expect(await sent(page)).toEqual({ disconnects: [], deletions: [] });
});

for (const key of ["Enter", "Space"]) {
  for (const [name, answer] of [
    ["a full disk", { refused: { _tag: "StorageFull", store: "accounts", limit: "volume" } }],
    ["an open key change", { state: "disconnected", classes: [part("browser", "rotationOpen"), part("mirror", "rotationOpen")] }],
  ] as const) {
    test(`a second ${key} on Delete data while its dialog closes sends nothing after ${name}`, async ({ page }) => {
      const { confirm, again } = await ask(page, "disconnected");
      await expect(confirm).toBeEnabled();
      await settle(page);
      await expect(confirm).toBeEnabled();
      await set(page, { deletion: answer });
      await closeSlowly(page);
      await confirm.focus();
      await page.keyboard.press(key);
      await expect(again).toBeVisible();
      await page.keyboard.press(key);
      await settle(page);
      expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
    });
  }
}

test.describe("one click", () => {
  test("removes the account, deletes both parts of its data and ends with the account gone", async ({ page }) => {
    const { confirm, badge, use, data, done, more } = await ask(page, "active");
    await set(page, { holding: ["account disconnect", "account delete"] });
    await confirm.click();
    await expect(badge).toHaveText("Removing");
    await expect(use).toBeFocused();
    await expect(use).toContainText("Removing this accountA change that is running has 5 seconds to finish. Then the browser of this account closes and its data is deleted. This goes on when you leave this page, but do not quit OwnMCP before the data is deleted.");
    await expect(more).toHaveCount(0);
    await expect.poll(() => sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [] });

    await release(page, "account disconnect");
    await expect(badge).toHaveText("Deleting");
    await expect(use).toContainText("Deleting the data of this accountThis can take about 25 seconds. It goes on when you leave this page.");
    await expect(data).toContainText("Saved messages and profilesDeletingSign-in and browserDeleting");

    await release(page);
    await expect(done).toBeFocused();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
    await expect(badge).toHaveText(["Paused"]);
    expect(await sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [request] });
  });

  for (const [name, recorded, parts] of [
    ["shows the recordings of an account that has some as a part of its data", [{ account: "linkedin-1", bytes: 640, opens: true }], ["Saved messages and profiles", "Sign-in and browser", "Recordings"]],
    ["shows no part for recordings where there were none", [], ["Saved messages and profiles", "Sign-in and browser"]],
  ] as const) {
    test(`on a disconnected account ${name}, while it deletes and once it answered`, async ({ page }) => {
      const { more, entry, confirm, data, use } = await open(page, "disconnected");
      await set(page, { recorded, holding: ["account delete"], deletion: { state: "deleting", classes: [part("browser"), part("mirror", "locked"), { name: "capture", result: "erased" }] } });
      await more.click();
      await entry.click();
      await confirm.click();
      await expect(data).toContainText(parts.map((label) => `${label}Deleting`).join(""));
      await expect(data.getByText("Recordings", { exact: true })).toHaveCount(recorded.length);
      await release(page);
      await expect(use).toContainText("Your keyring is locked");
      await expect(data).toContainText(parts.map((label) => `${label}${label === "Saved messages and profiles" ? "Still on this device" : "Deleted"}`).join(""));
      await expect(data.getByText("Recordings", { exact: true })).toHaveCount(recorded.length);
      expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
    });
  }

  for (const [name, recorded, parts] of [
    ["the recordings of an account that has some", [{ account: "linkedin-1", bytes: 640, opens: true }], ["Saved messages and profiles", "Sign-in and browser", "Recordings"]],
    ["no recordings where there are none", [], ["Saved messages and profiles", "Sign-in and browser"]],
  ] as const) {
    test(`on a new try after a restart shows ${name}`, async ({ page }) => {
      await page.goto("/accounts/linkedin-1");
      await enroll(page, [alex("deleting")]);
      await set(page, { recorded, holding: ["account delete"] });
      await running(page);
      const { again, data } = view(page);
      await expect(again).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.ownmcpShell.requests.includes("capture delete"))).toBe(true);
      await settle(page);
      await again.click();
      await expect(data).toContainText(parts.map((label) => `${label}Deleting`).join(""));
      await expect(data.getByText("Recordings", { exact: true })).toHaveCount(recorded.length);
      await release(page);
      expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
    });
  }

  test("on a new try shows recordings while nobody can tell yet whether the account has some", async ({ page }) => {
    await page.goto("/accounts/linkedin-1");
    await enroll(page, [alex("deleting")]);
    await set(page, { holding: ["capture delete", "account delete"] });
    await running(page);
    const { again, data } = view(page);
    await expect.poll(() => heldReplies(page)).toBe(1);
    await again.click();
    await expect(data).toContainText("Saved messages and profilesDeletingSign-in and browserDeletingRecordingsDeleting");
    await release(page);
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
  });

  test("on a disconnected account only deletes", async ({ page }) => {
    const { confirm, done } = await ask(page, "disconnected");
    await confirm.click();
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
  });

  test("that becomes a double click deletes once and presses nothing on the page below", async ({ page }) => {
    const { confirm, badge, use, again } = await ask(page, "disconnected");
    await holds(page, "locked");
    await confirm.dblclick();
    await expect(again).toBeVisible();
    await settle(page);
    await expect(use).toBeFocused();
    await expect(badge).toHaveText("Not deleted yet");
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts/linkedin-1");
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
  });

  test("that arrives twice before the page draws again deletes once", async ({ page }) => {
    const { confirm, done } = await ask(page, "active");
    await expect(confirm).toBeEnabled();
    await confirm.evaluate((element: HTMLButtonElement) => [element.click(), element.click()]);
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [request] });
  });

  test("goes on to the deletion after the person left the page, and the page shows it on the way back", async ({ page }) => {
    const { confirm, badge, use } = await ask(page, "active");
    await holds(page, "locked");
    await set(page, { holding: ["account disconnect"] });
    await confirm.click();
    await expect(badge).toHaveText("Removing");
    await page.locator("header").getByRole("link", { name: "Integrations" }).click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
    await release(page);
    await expect.poll(() => sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [request] });
    await page.getByRole("link", { name: /alex-morgan/ }).click();
    await expect(use).toContainText("Your keyring is locked");
  });

  test("shows the account as deleting on the list until its data is gone, and offers no connection there", async ({ page }) => {
    const { confirm } = await ask(page, "active");
    await erases(page);
    await set(page, { holding: ["account delete"] });
    await confirm.click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.locator("header").getByRole("link", { name: "Integrations" }).click();
    const rows = page.locator("[data-location='/accounts']").getByRole("listitem");
    await expect(rows.getByRole("link")).toHaveText(["LinkedInalex-morganThis deviceDeleting", "LinkedInsam-leeThis devicePaused"]);
    await expect(rows.first().getByRole("button")).toHaveCount(0);
    await release(page);
    await reread(page);
    await expect(rows.getByRole("link")).toHaveText(["LinkedInsam-leeThis devicePaused"]);
  });

  test("says after 10 seconds that the browser does not answer, and goes on", async ({ page }) => {
    await page.clock.install();
    const { confirm, use, done } = await ask(page, "active");
    await expect(confirm).toBeEnabled();
    await set(page, { holding: ["account disconnect"] });
    await pauseClock(page);
    await confirm.click();
    await expect(use).toContainText("A change that is running has 5 seconds to finish");
    await page.clock.runFor("00:09");
    await expect(use).toContainText("A change that is running has 5 seconds to finish");
    await page.clock.runFor("00:02");
    await expect(use).toContainText("The browser of this account does not answer. This can take up to a minute, then its data is deleted. This goes on when you leave this page, but do not quit OwnMCP before the data is deleted.");
    await release(page);
    await page.clock.resume();
    await expect(done).toBeVisible();
  });
});

test.describe("the limits, the active times and the hint", () => {
  const parts = (page: Page) => page.locator("[data-part=limits], [data-part=times], [data-part=hint]");

  test("leave with the click and stay away while its data is deleted or left", async ({ page }) => {
    const { more, entry, confirm, badge, again, data } = await open(page, "active");
    await set(page, { schedule: schedules.open });
    await reread(page);
    await expect(parts(page)).toHaveCount(3);
    await more.click();
    await entry.click();
    await holds(page, "locked");
    await set(page, { holding: ["account disconnect", "account delete"] });
    await page.evaluate(() => {
      new MutationObserver(() => {
        const word = document.querySelector("[data-location] [data-slot=badge]")?.textContent;
        if (word !== "Connected" && document.querySelector("[data-part=limits], [data-part=times], [data-part=hint]") !== null) document.documentElement.dataset["stale"] = `use beside ${word}`;
      }).observe(document, { childList: true, characterData: true, subtree: true });
    });
    await confirm.click();
    await expect(badge).toHaveText("Removing");
    await release(page, "account disconnect");
    await expect(badge).toHaveText("Deleting");
    await release(page);
    await expect(again).toBeVisible();
    await expect(data).toBeVisible();
    await expect(parts(page)).toHaveCount(0);
    await expect(page.locator("html")).not.toHaveAttribute("data-stale");
  });

  test("come back when the removal fails", async ({ page }) => {
    const { confirm, failure } = await ask(page, "active");
    await set(page, { schedule: schedules.open, disconnect: full });
    await confirm.click();
    await expect(failure).toBeVisible();
    await expect(parts(page)).toHaveCount(3);
  });
});

test.describe("data that is still there", () => {
  for (const [cause, title, help] of [
    ["locked", "Your keyring is locked", "Unlock it, then try again."],
    ["inUse", "Another program may have files of this account open", "Quit that program, such as a backup or a virus scanner, then try again."],
    ["fileError", "Your device did not let OwnMCP delete a file", "You can try again."],
  ] as const) {
    test(`because of ${cause} has its own sentence, its step and a new try`, async ({ page }) => {
      const { confirm, badge, use, data, again, more } = await ask(page, "active");
      await holds(page, cause);
      await confirm.click();
      await expect(use).toHaveText(`${title}${help}Try again`);
      await expect(badge).toHaveText("Not deleted yet");
      await expect(data).toHaveText(`Data on this deviceSaved messages and profilesStill on this deviceSign-in and browserDeleted${retried}`);
      await expect(more).toHaveCount(0);
      await erases(page);
      await again.click();
      await expect(view(page).done).toBeVisible();
      expect(await sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [request, request] });
    });
  }

  test.describe("on Windows", () => {
    test.use({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)" });

    test("because of a key that was not removed names Credential Manager and asks for no unlock", async ({ page }) => {
      const { confirm, use } = await ask(page, "active");
      await holds(page, "locked");
      await confirm.click();
      await expect(use).toHaveText("OwnMCP could not remove a key from Credential ManagerYou can try again.Try again");
    });
  });

  test("that this version does not know has its own row, and only another reason promises a try by itself", async ({ page }) => {
    const { confirm, use, data, again } = await ask(page, "disconnected");
    await set(page, { deletion: { state: "deleting", classes: [part("browser"), part("mirror"), { name: "recordings", result: "held", cause: "unknownClass" }] } });
    await confirm.click();
    await expect(use).toHaveText("This version of OwnMCP does not know part of this dataUpdate OwnMCP, then try again.Try again");
    await expect(data).toHaveText("Data on this deviceSaved messages and profilesDeletedSign-in and browserDeletedOther dataStill on this device");
    await set(page, { deletion: { state: "deleting", classes: [part("browser"), part("mirror", "locked"), { name: "recordings", result: "held", cause: "unknownClass" }] } });
    await again.click();
    await expect(data).toHaveText(`Data on this deviceSaved messages and profilesStill on this deviceSign-in and browserDeletedOther dataStill on this device${retried}`);
  });

  test("because of an open key change leaves the account disconnected and promises no try by itself", async ({ page }) => {
    const { confirm, badge, use, data } = await ask(page, "disconnected");
    await holds(page, "rotationOpen", "rotationOpen", "disconnected");
    await confirm.click();
    await expect(use).toHaveText("OwnMCP did not finish an earlier change to this dataQuit OwnMCP and open it again, then try again.Try again");
    await expect(badge).toHaveText("Disconnected");
    await expect(data).toHaveText("Data on this deviceSaved messages and profilesStill on this deviceSign-in and browserStill on this device");
  });

  test("for two reasons shows both, with one new try", async ({ page }) => {
    const { confirm, use, again } = await ask(page, "disconnected");
    await holds(page, "locked", "inUse");
    await confirm.click();
    await expect(use).toHaveText("Your keyring is lockedUnlock it, then try again.Another program may have files of this account openQuit that program, such as a backup or a virus scanner, then try again.Try again");
    await expect(again).toHaveCount(1);
  });

  test("keeps the deleted part deleted during a new try, which one double click starts once", async ({ page }) => {
    const { confirm, use, data, again } = await ask(page, "disconnected");
    await holds(page, "locked");
    await confirm.click();
    await expect(again).toBeVisible();
    await set(page, { holding: ["account delete"] });
    await again.dblclick();
    await expect(data).toHaveText("Data on this deviceSaved messages and profilesDeletingSign-in and browserDeleted");
    await expect(use).toBeFocused();
    await expect.poll(() => sent(page)).toEqual({ disconnects: [], deletions: [request, request] });
    await release(page);
    await expect(again).toBeVisible();
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request, request] });
  });

  test("offers no new try while the engine restarts", async ({ page }) => {
    const { confirm, again } = await ask(page, "disconnected");
    await holds(page, "locked");
    await confirm.click();
    await expect(again).toBeEnabled();
    await enter(page, "restarting");
    await expect(again).toBeDisabled();
    await running(page);
    await expect(again).toBeEnabled();
  });

  test("is not claimed when both parts are deleted and only the account is left to clear", async ({ page }) => {
    const { confirm, use, data, again, badge, done } = await ask(page, "disconnected");
    await holds(page);
    await confirm.click();
    await expect(use).toHaveText("The data of this account is deletedYou have nothing left to do. The account leaves the list by itself.");
    await expect(badge).toHaveText("Deleting");
    await expect(data).toHaveText("Data on this deviceSaved messages and profilesDeletedSign-in and browserDeleted");
    await expect(again).toHaveCount(0);
    await enroll(page, [sam("paused")]);
    await reread(page);
    await expect(done).toBeVisible();
  });

  test("that another program began to delete takes the details and the switch along, and the focus goes to the account", async ({ page }) => {
    const { badge, use } = await open(page, "active");
    await page.getByRole("switch", { name: "Assistants and apps can use this account" }).focus();
    await enroll(page, [alex("deleting"), sam("paused")]);
    await reread(page);
    await expect(badge).toHaveText("Not deleted yet");
    await expect(page.getByRole("region", { name: "Details" })).toHaveCount(0);
    await expect(use).toBeFocused();
  });

  test("after a restart of the app has no known reason until a new try brings it", async ({ page }) => {
    const { use, again, more, data } = await open(page, "deleting");
    await expect(use).toHaveText("Some data of this account may still be on this deviceOwnMCP tries again by itself every 30 seconds and at its next start.Try again");
    await expect(more).toHaveCount(0);
    await expect(data).toHaveCount(0);
    await holds(page, undefined, "inUse");
    await again.click();
    await expect(use).toContainText("Another program may have files of this account open");
    await expect(use).toBeFocused();
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
  });
});

test.describe("the answer and the list", () => {
  test("a list that was asked before the answer does not undo it, a list that was asked after it counts", async ({ page }) => {
    const { confirm, badge, again, more } = await ask(page, "disconnected");
    await holds(page, "locked");
    await set(page, { holding: ["account list"] });
    const before = await lists(page);
    await reread(page);
    await expect.poll(() => lists(page)).toBeGreaterThan(before);
    await confirm.click();
    await expect(again).toBeVisible();
    await release(page);
    await settle(page);
    await expect(badge).toHaveText("Not deleted yet");
    await expect(again).toBeVisible();

    await enroll(page, [alex("disconnected"), sam("paused")]);
    await reread(page);
    await expect(badge).toHaveText("Disconnected");
    await expect(again).toHaveCount(0);
    await expect(more).toBeVisible();
  });

  test("an account that is gone stays gone when an older list still has it", async ({ page }) => {
    const { confirm, done, rows } = await ask(page, "disconnected");
    await set(page, { holding: ["account list"] });
    const before = await lists(page);
    await reread(page);
    await expect.poll(() => lists(page)).toBeGreaterThan(before);
    await confirm.click();
    await expect(done).toBeVisible();
    await release(page);
    await settle(page);
    await expect(done).toBeVisible();
    await expect(rows).toHaveCount(1);
  });
});

test.describe("a removal that fails", () => {
  test("deletes nothing, keeps the account and says why", async ({ page }) => {
    const { confirm, badge, failure, more, entry, done } = await ask(page, "active");
    await set(page, { disconnect: { refused: { _tag: "StorageFull", store: "accounts", limit: "volume" } } });
    await confirm.click();
    await expect(failure).toHaveText('Removing alex-morgan did not finish, so nothing was deleted. Your device has no room to save this, so make space first. You can select "Delete data on this device" to try again.');
    await expect(badge).toHaveText("Connected");
    expect(await sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [] });
    await set(page, { disconnect: { state: "disconnected" } });
    await more.click();
    await entry.click();
    await confirm.click();
    await expect(done).toBeVisible();
    await expect(failure).toHaveCount(0);
  });

  test("without an answer says that the account may already be removed", async ({ page }) => {
    const { confirm, badge, failure } = await ask(page, "active");
    await set(page, { disconnect: { refused: { _tag: "OutcomeUnknown" } } });
    await confirm.click();
    await expect(failure).toHaveText("Removing alex-morgan did not finish, so nothing was deleted. OwnMCP did not get an answer. The account may already be removed. This page shows its real state within a minute.");
    await expect(badge).toHaveText("Connected");
    expect(await sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [] });
  });

  test("without an answer although it arrived says that the data is still there and offers the deletion", async ({ page }) => {
    const { confirm, badge, use, again, failure, done } = await ask(page, "active");
    await set(page, { disconnect: { refused: { _tag: "OutcomeUnknown" } }, holding: ["account disconnect"] });
    await confirm.click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await enroll(page, [alex("disconnected"), sam("paused")]);
    await release(page);
    await expect(badge).toHaveText("Disconnected");
    await expect(use).toHaveText("Deleting its data did not finishThe account is removed, but its data is still on this device. You can try again.Try again");
    await expect(failure).toHaveCount(0);
    await again.click();
    await confirm.click();
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [request] });
  });
});

test.describe("a deletion that fails after the removal", () => {
  for (const [name, refused, help] of [
    ["a full disk", { _tag: "StorageFull", store: "accounts", limit: "volume" }, "The account is removed, but its data is still on this device. Your device has no room to save this, so make space first. Then try again."],
    ["a missing answer", { _tag: "OutcomeUnknown" }, "OwnMCP did not get an answer. Some of its data may already be deleted. This page shows its real state within a minute."],
  ] as const) {
    test(`because of ${name} shows the account disconnected, and a new try asks and then only deletes`, async ({ page }) => {
      const { confirm, badge, use, again, more, failure, done, dialog } = await ask(page, "active");
      await set(page, { deletion: { refused } });
      await confirm.click();
      await expect(use).toHaveText(`Deleting its data did not finish${help}Try again`);
      await expect(badge).toHaveText("Disconnected");
      await expect(more).toBeVisible();
      await expect(failure).toHaveCount(0);
      await reread(page);
      await settle(page);
      await expect(again).toBeVisible();
      await erases(page);
      await again.click();
      await expect(dialog).toHaveAccessibleName("Delete the data of this account?");
      expect(await sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [request] });
      await confirm.click();
      await expect(done).toBeVisible();
      expect(await sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [request, request] });
    });
  }

  for (const [name, refused, help] of [
    ["a full disk", { _tag: "StorageFull", store: "accounts", limit: "volume" }, "Some of its data is still on this device. Your device has no room to save this, so make space first. Then try again."],
    ["a missing answer", { _tag: "OutcomeUnknown" }, "OwnMCP did not get an answer. Some of its data may already be deleted. This page shows its real state within a minute."],
  ] as const) {
    test(`because of ${name} while the engine keeps it open shows the account as deleting, and a new try deletes without asking`, async ({ page }) => {
      const { confirm, badge, use, again, more, dialog } = await ask(page, "active");
      await set(page, { deletion: { refused } });
      await confirm.click();
      await expect(again).toBeVisible();
      await enroll(page, [alex("deleting"), sam("paused")]);
      await reread(page);
      await expect(badge).toHaveText("Not deleted yet");
      await expect(use).toHaveText(`Deleting its data did not finish${help}Try again`);
      await expect(more).toHaveCount(0);
      await erases(page);
      await again.click();
      await expect.poll(() => sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [request, request] });
      await expect(dialog).toHaveCount(0);
    });
  }

  test("shows the account disconnected even while the list cannot be read", async ({ page }) => {
    const { confirm, badge, use } = await ask(page, "active");
    await set(page, { deletion: { refused: { _tag: "OutcomeUnknown" } }, holding: ["account list"] });
    await confirm.click();
    await expect(use).toContainText("Deleting its data did not finish");
    await expect(badge).toHaveText("Disconnected");
  });

  test("because the account was connected again in between deletes nothing and says so", async ({ page }) => {
    const { confirm, badge, failure } = await ask(page, "active");
    await set(page, { disconnect: { state: "active" } });
    await confirm.click();
    await expect(failure).toHaveText("Deleting the data of alex-morgan did not finish. The account was connected again in the meantime, so nothing was deleted.");
    await expect(badge).toHaveText("Connected");
  });

  test("because OwnMCP already finished it by itself ends with the account gone", async ({ page }) => {
    const { confirm, again, done } = await ask(page, "disconnected");
    await holds(page, "locked");
    await confirm.click();
    await expect(again).toBeVisible();
    await enroll(page, [sam("paused")]);
    await again.click();
    await expect(done).toBeVisible();
  });

  test("gives way to a list that OwnMCP asks for in the same millisecond", async ({ page }) => {
    const { confirm, use, badge } = await ask(page, "disconnected");
    await holds(page, "locked");
    await page.evaluate(() => {
      const still = performance.now();
      performance.now = () => still;
    });
    await confirm.click();
    await expect(use).toContainText("Your keyring is locked");
    await enroll(page, [alex("active"), sam("paused")]);
    await reread(page);
    await expect(badge).toHaveText("Connected");
  });

  test("is forgotten once the person leaves the page", async ({ page }) => {
    const { confirm, use, badge } = await ask(page, "disconnected");
    await set(page, { deletion: { refused: { _tag: "OutcomeUnknown" } } });
    await confirm.click();
    await expect(use).toContainText("Deleting its data did not finish");
    await page.locator("header").getByRole("link", { name: "Integrations" }).click();
    await page.getByRole("link", { name: /alex-morgan/ }).click();
    await expect(badge).toHaveText("Disconnected");
    await expect(use).toHaveText("Assistants and apps cannot use this accountConnect again");
  });
});

const at = (page: Page, location: string) => expect(page.locator("[data-location]")).toHaveAttribute("data-location", location);

const heading = (page: Page) => page.getByRole("heading", { level: 1 });

const crumb = (page: Page) => page.locator("header").getByRole("link", { name: "Integrations", exact: true });

test.describe("after the deletion", () => {
  test("the list takes the place of the page, its notice names the account and has the focus, and Close gives the focus to the heading", async ({ page }) => {
    const { confirm, done, rows, gone } = await ask(page, "active");
    await confirm.click();
    await at(page, "/accounts");
    await expect(done).toHaveText("Account deleted from this devicealex-morgan on LinkedIn");
    await settle(page);
    await expect(done).toBeFocused();
    await expect(done.getByRole("button")).toHaveCount(1);
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("sam-lee");
    await expect(gone).toHaveCount(0);
    await page.keyboard.press(test.info().project.name.startsWith("webkit") ? "Alt+Tab" : "Tab");
    await expect(done.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(done).toHaveCount(0);
    await expect(heading(page)).toBeFocused();
    await expect(heading(page)).toHaveText("Integrations");
    await reread(page);
    await settle(page);
    await expect(done).toHaveCount(0);
  });

  test("Back leads to the page before the account", async ({ page }) => {
    await page.goto("/settings");
    const { confirm, done } = await ask(page, "active");
    await confirm.click();
    await expect(done).toBeVisible();
    await page.goBack();
    await at(page, "/settings");
  });

  test("an older entry of the account still says that it is gone, and stays", async ({ page }) => {
    const { confirm, done, gone } = await open(page, "active");
    await crumb(page).click();
    await page.getByRole("link", { name: /alex-morgan/ }).click();
    await view(page).more.click();
    await view(page).entry.click();
    await confirm.click();
    await expect(done).toBeVisible();
    await page.goBack();
    await at(page, "/accounts");
    await page.goBack();
    await at(page, "/accounts/linkedin-1");
    await expect(gone).toBeVisible();
    await settle(page);
    await at(page, "/accounts/linkedin-1");
  });

  test("a person who left for another page stays there and finds the notice at the next visit to the list, once", async ({ page }) => {
    const { confirm, badge, done } = await ask(page, "active");
    await set(page, { holding: ["account delete"] });
    await confirm.click();
    await expect(badge).toHaveText("Deleting");
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await at(page, "/settings");
    await release(page);
    await settle(page);
    await at(page, "/settings");
    await page.getByRole("link", { name: "Integrations", exact: true }).click();
    await settle(page);
    await expect(done).toBeFocused();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await at(page, "/settings");
    await page.getByRole("link", { name: "Integrations", exact: true }).click();
    await expect(view(page).rows).toHaveCount(1);
    await expect(done).toHaveCount(0);
  });

  test("a person who opened another account stays on its page", async ({ page }) => {
    const { confirm, badge, done } = await ask(page, "active");
    await set(page, { holding: ["account delete"] });
    await confirm.click();
    await expect(badge).toHaveText("Deleting");
    await crumb(page).click();
    await page.getByRole("link", { name: /sam-lee/ }).click();
    await release(page);
    await settle(page);
    await at(page, "/accounts/linkedin-2");
    await expect(badge).toHaveText("Paused");
    await crumb(page).click();
    await expect(done).toBeVisible();
  });

  test("a person who is on the list sees the notice there and keeps the focus", async ({ page }) => {
    const { confirm, badge, done, rows } = await ask(page, "active");
    await set(page, { holding: ["account delete"] });
    await confirm.click();
    await expect(badge).toHaveText("Deleting");
    await expect.poll(() => heldReplies(page)).toBe(1);
    await enroll(page, [alex("deleting"), sam("paused")]);
    await crumb(page).click();
    await expect(rows).toHaveCount(2);
    await expect(badge).toHaveText(["Deleting", "Paused"]);
    await enroll(page, [sam("paused")]);
    const other = page.getByRole("button", { name: "More for sam-lee", exact: true });
    await other.focus();
    await release(page);
    await expect(done).toBeVisible();
    await expect(rows).toHaveCount(1);
    await settle(page);
    await expect(other).toBeFocused();
    await done.getByRole("button", { name: "Close", exact: true }).click();
    await expect(done).toHaveCount(0);
    await settle(page);
    await expect(rows).toHaveCount(1);
  });

  test("a dialog on the list that asks about the account closes when the account is gone", async ({ page }) => {
    const { confirm, badge, done, dialog, rows } = await ask(page, "active");
    await set(page, { holding: ["account disconnect"] });
    await confirm.click();
    await expect(badge).toHaveText("Removing");
    await expect.poll(() => heldReplies(page)).toBe(1);
    await enroll(page, [alex("active"), sam("paused")]);
    await crumb(page).click();
    await page.getByRole("button", { name: "More for alex-morgan", exact: true }).click();
    await page.getByRole("menuitem", { name: "Remove account", exact: true }).click();
    await expect(dialog).toBeVisible();
    await enroll(page, [alex("disconnected"), sam("paused")]);
    await set(page, { holding: ["account list"] });
    await release(page, "account disconnect");
    await expect(done).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await rows.getByRole("button", { name: "More for sam-lee", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Remove account", exact: true })).toBeVisible();
  });

  test("the notice names the account that was deleted last", async ({ page }) => {
    const { more, entry, confirm, badge } = await ask(page, "active");
    await set(page, { holding: ["account delete"] });
    await confirm.click();
    await expect(badge).toHaveText("Deleting");
    await crumb(page).click();
    await page.getByRole("link", { name: /sam-lee/ }).click();
    await release(page);
    await settle(page);
    await at(page, "/accounts/linkedin-2");
    await more.click();
    await entry.click();
    await confirm.click();
    await at(page, "/accounts");
    await expect(page.locator("[data-part=done]")).toHaveText("Account deleted from this devicesam-lee on LinkedIn");
    await expect(page.getByText("Add your first integration", { exact: true })).toBeVisible();
  });

  test("a list that is older than the deletion does not show the account beside its notice", async ({ page }) => {
    const { confirm, done, rows } = await ask(page, "disconnected");
    await set(page, { holding: ["account list"] });
    await confirm.click();
    await expect(done).toBeVisible();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("sam-lee");
    await release(page);
    await settle(page);
    await expect(rows).toHaveCount(1);
  });

  test("another window that deletes the account leaves the page open, and the list has no notice", async ({ page }) => {
    const { gone } = await open(page, "disconnected");
    await enroll(page, [sam("paused")]);
    await reread(page);
    await expect(gone).toBeVisible();
    await settle(page);
    await at(page, "/accounts/linkedin-1");
    await page.getByRole("link", { name: "Back to Integrations" }).click();
    await expect(view(page).rows).toHaveCount(1);
    await expect(page.locator("[data-part=done]")).toHaveCount(0);
  });

  for (const [name, answer] of [
    ["is refused", { refused: { _tag: "StorageFull", store: "accounts", limit: "volume" } }],
    ["leaves a part", { state: "deleting", classes: [part("browser"), part("mirror", "locked")] }],
  ] as const) {
    test(`a deletion that ${name} stays on the page of the account`, async ({ page }) => {
      const { confirm, again, badge } = await ask(page, "disconnected");
      await set(page, { deletion: answer });
      await confirm.click();
      await expect(again).toBeVisible();
      await settle(page);
      await at(page, "/accounts/linkedin-1");
      await crumb(page).click();
      await expect(badge).toHaveCount(2);
      await expect(page.locator("[data-part=done]")).toHaveCount(0);
    });
  }
});

const unanswered = async (page: Page) => {
  const { confirm, again } = view(page);
  await set(page, { deletion: { refused: { _tag: "OutcomeUnknown" } } });
  const before = await lists(page);
  await confirm.click();
  await expect(again).toBeVisible();
  await expect.poll(() => lists(page)).toBeGreaterThan(before);
  await settle(page);
};

test.describe("a new try", () => {
  test("on a disconnected account asks first, and Cancel gives the focus back to its button", async ({ page }) => {
    const { confirm, again, dialog, done } = await ask(page, "disconnected");
    await set(page, { deletion: { refused: { _tag: "StorageFull", store: "accounts", limit: "volume" } } });
    await confirm.click();
    await again.click();
    await expect(dialog).toHaveAccessibleName("Delete the data of this account?");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(again).toBeFocused();
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
    await erases(page);
    await again.click();
    await confirm.click();
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request, request] });
  });

  test("after an open key change asks first", async ({ page }) => {
    const { confirm, again, dialog } = await ask(page, "disconnected");
    await holds(page, "rotationOpen", "rotationOpen", "disconnected");
    await confirm.click();
    await again.click();
    await expect(dialog).toHaveAccessibleName("Delete the data of this account?");
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
  });

  test("asks about the removal too when the account was connected again elsewhere", async ({ page }) => {
    const { again, dialog, badge } = await ask(page, "disconnected");
    await unanswered(page);
    await enroll(page, [alex("active"), sam("paused")]);
    await again.click();
    await expect(dialog).toHaveAccessibleName("Remove this account and delete its data?");
    await expect(badge).toHaveText("Connected");
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request] });
  });

  test("whose list comes late leaves a dialog alone that the person opened in between", async ({ page }) => {
    const { again, badge, more, dialog } = await ask(page, "disconnected");
    await unanswered(page);
    await enroll(page, [alex("active"), sam("paused")]);
    await set(page, { holding: ["account list"] });
    await reread(page);
    await expect.poll(() => heldReplies(page)).toBe(1);
    await again.click();
    await page.evaluate(() => {
      window.ownmcpShell.release("account list");
      window.ownmcpShell.holding = ["account list"];
    });
    await expect(badge).toHaveText("Connected");
    await expect.poll(() => heldReplies(page)).toBe(1);
    await more.click();
    await page.getByRole("menuitem", { name: "Remove account", exact: true }).click();
    await settle(page);
    await dialog.getByRole("button", { name: "Remove account", exact: true }).focus();
    await page.keyboard.down("Space");
    await release(page);
    await expect.poll(() => heldReplies(page)).toBe(0);
    await settle(page);
    await expect(dialog).toHaveAccessibleName("Remove this account?");
    await page.keyboard.up("Space");
    await expect(badge).toHaveText("Disconnected");
    expect(await sent(page)).toEqual({ disconnects: ["linkedin-1"], deletions: [request] });
  });

  test("goes out at once when the engine says that it is deleting", async ({ page }) => {
    const { again, dialog, use } = await ask(page, "disconnected");
    await unanswered(page);
    await enroll(page, [alex("deleting"), sam("paused")]);
    await holds(page, "locked");
    await again.click();
    await expect(use).toContainText("Your keyring is locked");
    await expect(dialog).toHaveCount(0);
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request, request] });
  });

  test("asks by the state that the page knows when the list cannot be read", async ({ page }) => {
    const { again, dialog } = await ask(page, "disconnected");
    await unanswered(page);
    await set(page, { accountsFailing: { _tag: "OutcomeUnknown" } });
    await again.click();
    await expect(dialog).toHaveAccessibleName("Delete the data of this account?");
  });

  test("starts once for a double click, also when the engine answers in between", async ({ page }) => {
    const { confirm, again, done } = await ask(page, "disconnected");
    await holds(page, "locked");
    await confirm.click();
    await expect(again).toBeVisible();
    await settle(page);
    const box = await again.boundingBox();
    if (box === null) throw new Error("The button has no box.");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect.poll(() => sent(page)).toEqual({ disconnects: [], deletions: [request, request] });
    await expect(again).toBeVisible();
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await settle(page);
    await erases(page);
    await again.click();
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual({ disconnects: [], deletions: [request, request, request] });
  });
});

const becomes = async (page: Page, state: AccountState, word: string) => {
  const before = await lists(page);
  await enroll(page, [alex(state), sam("paused")]);
  await reread(page);
  await expect.poll(() => lists(page)).toBeGreaterThan(before);
  await settle(page);
  await expect(view(page).badge).toHaveText(word);
};

test.describe("a connected account", () => {
  for (const [state, word, says] of [
    ["active", "Connected", "Assistants and apps can use this account"],
    ["checkpoint", "Check needed", "LinkedIn wants to confirm that it is you"],
  ] as const) {
    test(`that is ${word} says nothing of a deletion that failed before it was connected again`, async ({ page }) => {
      const { use, failure } = await ask(page, "active");
      await unanswered(page);
      await expect(use).toContainText("Deleting its data did not finish");
      await becomes(page, state, word);
      await expect(use).toContainText(says);
      await expect(failure).toHaveCount(0);
    });
  }

  test("still says after the next list that its new connection stopped the deletion", async ({ page }) => {
    const { confirm, failure } = await ask(page, "disconnected");
    await enroll(page, [alex("active"), sam("paused")]);
    await confirm.click();
    await expect(failure).toHaveText("Deleting the data of alex-morgan did not finish. The account was connected again in the meantime, so nothing was deleted.");
    await becomes(page, "active", "Connected");
    await expect(failure).toHaveText("Deleting the data of alex-morgan did not finish. The account was connected again in the meantime, so nothing was deleted.");
  });

  test("still says after the next list why its removal failed", async ({ page }) => {
    const { confirm, failure } = await ask(page, "active");
    await set(page, { disconnect: full });
    await confirm.click();
    await expect(failure).toContainText("Removing alex-morgan did not finish, so nothing was deleted.");
    await becomes(page, "active", "Connected");
    await expect(failure).toContainText("Removing alex-morgan did not finish, so nothing was deleted.");
  });
});

test.describe("an old request says nothing about an account that was removed later", () => {
  const removes = async (page: Page) => {
    await set(page, { disconnect: { state: "disconnected" } });
    await view(page).more.click();
    await page.getByRole("menuitem", { name: "Remove account", exact: true }).click();
    await page.getByRole("dialog", { name: "Remove this account?" }).getByRole("button", { name: "Remove account", exact: true }).click();
  };

  const removesAndLeaves = async (page: Page) => {
    const { confirm, badge } = view(page);
    await confirm.click();
    await expect(badge).toHaveText("Removing");
    await expect.poll(() => heldReplies(page)).toBe(1);
    await enroll(page, [alex("active"), sam("paused")]);
    await page.locator("header").getByRole("link", { name: "Integrations" }).click();
    await expect(page.getByRole("button", { name: "More for alex-morgan", exact: true })).toBeVisible();
  };

  const returns = (page: Page) => page.getByRole("link", { name: /alex-morgan/ }).click();

  const quiet = async (page: Page, deletions: number) => {
    const { badge, use, again, failure } = view(page);
    await expect(badge).toHaveText("Disconnected");
    await settle(page);
    await expect(use).toHaveText("Assistants and apps cannot use this accountConnect again");
    await expect(again).toHaveCount(0);
    await expect(failure).toHaveCount(0);
    expect((await sent(page)).deletions).toHaveLength(deletions);
  };

  test("when it was refused for a new connection", async ({ page }) => {
    const { confirm, failure } = await ask(page, "disconnected");
    await enroll(page, [alex("active"), sam("paused")]);
    await confirm.click();
    await expect(failure).toContainText("The account was connected again in the meantime, so nothing was deleted.");
    await removes(page);
    await quiet(page, 1);
  });

  test("when its removal failed", async ({ page }) => {
    const { confirm, failure } = await ask(page, "active");
    await set(page, { disconnect: full });
    await confirm.click();
    await expect(failure).toContainText("so nothing was deleted");
    await removes(page);
    await quiet(page, 0);
  });

  test("when its removal failed while the person was on the list and removed the account there", async ({ page }) => {
    await ask(page, "active");
    await set(page, { disconnect: full, holding: ["account disconnect"] });
    await removesAndLeaves(page);
    await release(page);
    await set(page, { disconnect: { state: "disconnected" } });
    const row = page.getByRole("listitem").filter({ hasText: "alex-morgan" });
    await page.getByRole("button", { name: "More for alex-morgan", exact: true }).click();
    await page.getByRole("menuitem", { name: "Remove account", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove account", exact: true }).click();
    await expect(row.locator("[data-slot=badge]")).toHaveText("Disconnected");
    await returns(page);
    await quiet(page, 0);
  });

  test("when its removal had not ended and the person removed the account on the list to keep its data", async ({ page }) => {
    const { dialog } = await ask(page, "active");
    await set(page, { holding: ["account disconnect"] });
    await removesAndLeaves(page);
    await page.getByRole("button", { name: "More for alex-morgan", exact: true }).click();
    await page.getByRole("menuitem", { name: "Remove account", exact: true }).click();
    await dialog.getByRole("button", { name: "Remove account", exact: true }).click();
    await expect.poll(() => heldReplies(page)).toBe(2);
    await release(page);
    await returns(page);
    await quiet(page, 0);
  });

  test("when its removal failed while the person was on the list and the account was removed elsewhere", async ({ page }) => {
    await ask(page, "active");
    await set(page, { disconnect: full, holding: ["account disconnect"] });
    await removesAndLeaves(page);
    await release(page);
    await settle(page);
    const before = await lists(page);
    await reread(page);
    await expect.poll(() => lists(page)).toBeGreaterThan(before);
    await settle(page);
    await enroll(page, [alex("disconnected"), sam("paused")]);
    await returns(page);
    await quiet(page, 0);
  });

  test("when it had no answer and the account was connected again elsewhere", async ({ page }) => {
    await ask(page, "active");
    await unanswered(page);
    await becomes(page, "active", "Connected");
    await removes(page);
    await quiet(page, 1);
  });

  test("when it had no answer and the account was connected and removed elsewhere", async ({ page }) => {
    await ask(page, "active");
    await unanswered(page);
    await becomes(page, "active", "Connected");
    await becomes(page, "disconnected", "Disconnected");
    await quiet(page, 1);
  });

  test("when a key change held it and the account was connected again elsewhere", async ({ page }) => {
    const { confirm, again } = await ask(page, "disconnected");
    await holds(page, "rotationOpen", "rotationOpen", "disconnected");
    await confirm.click();
    await expect(again).toBeVisible();
    await becomes(page, "active", "Connected");
    await becomes(page, "disconnected", "Disconnected");
    await quiet(page, 1);
  });
});
