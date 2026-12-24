import type { Page } from "@playwright/test";
import type { AccountState } from "@ownmcp/contracts/grant";
import { account, enroll, enter, heldReplies, lists, release, reread, set } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";

const selector = "Zk3 Ω9qP7x";
const path = `/accounts/${encodeURIComponent(selector)}`;
const ending = "Pausing now. Requests already at the site can take up to a minute to end.";

const alex = (state: AccountState) => account(selector, "alex-morgan", "linkedin", state);

const sam = (state: AccountState) => account("linkedin-2", "sam-lee", "linkedin", state);

const view = (page: Page) => {
  const panel = page.locator("[data-location]");
  return {
    panel,
    heading: page.getByRole("heading", { level: 1 }),
    use: page.getByRole("switch", { name: "Assistants and apps can use this account" }),
    unusable: page.getByText("Assistants and apps cannot use this account", { exact: true }),
    badge: panel.locator("[data-slot=badge]"),
    copy: page.getByRole("button", { name: "Copy identifier" }),
    failure: page.getByRole("alert"),
    gone: page.getByText("This account is no longer on this device", { exact: true }),
    back: page.getByRole("link", { name: "Back to Accounts" }),
    crumb: page.locator("header").getByRole("link"),
  };
};

const open = async (page: Page, state: AccountState) => {
  await page.goto(path);
  await enroll(page, [alex(state), sam("active")]);
  await running(page);
  await expect(view(page).badge).toBeVisible();
  return view(page);
};

test.beforeEach(async ({ browserName, context }) => {
  if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
});

const calls = (page: Page) => page.evaluate(() => ({ pauses: window.ownmcpShell.pauses, resumes: window.ownmcpShell.resumes }));

test.describe("what the page shows", () => {
  for (const [state, word, use] of [
    ["active", "Connected", true],
    ["paused", "Paused", false],
    ["signedOut", "Signed out", true],
    ["disconnected", "Disconnected", null],
    ["deleting", "Deleting", null],
    ["unsupported", "Not supported", null],
  ] as const) {
    test(`an account that is ${word} has its word and ${use === null ? "a sentence in place of the switch" : `a switch that is ${use ? "on" : "off"}`}`, async ({ page }) => {
      const { heading, panel, badge, use: control, unusable } = await open(page, state);
      await expect(heading).toHaveText("LinkedIn");
      await expect(badge).toHaveText(word);
      await expect(panel.getByText("alex-morgan", { exact: true })).toBeVisible();
      await expect(panel.getByText("Runs on", { exact: true })).toBeVisible();
      await expect(panel.getByText(selector, { exact: true })).toBeVisible();
      await expect(control).toHaveCount(use === null ? 0 : 1);
      await expect(unusable).toHaveCount(use === null ? 1 : 0);
      if (use !== null) await expect(control).toBeChecked({ checked: use });
    });
  }

  test("a site that cannot be read leaves the label as the name of the page", async ({ page }) => {
    await page.goto(path);
    await enroll(page, [alex("active")]);
    await set(page, { unreadableSites: ["linkedin"] });
    await running(page);
    const { heading, badge, failure } = view(page);
    await expect(heading).toHaveText("alex-morgan");
    await expect(badge).toHaveText("Connected");
    await expect(failure).toHaveCount(0);
  });
});

test.describe("an account without its integration", () => {
  test("is Not in this version, and its switch still resumes and pauses it", async ({ page }) => {
    await page.goto(path);
    await enroll(page, [alex("paused")], {});
    await running(page);
    const { heading, badge, use } = view(page);
    await expect(heading).toHaveText("alex-morgan");
    await expect(badge).toHaveText("Not in this version");
    await expect(use).not.toBeChecked();
    await use.click();
    await expect(use).toBeChecked();
    await expect(badge).toHaveText("Not in this version");
    await use.click();
    await expect(use).not.toBeChecked();
    expect(await calls(page)).toEqual({ pauses: [selector], resumes: [selector] });
  });

  test("loses the name of its site while the page is open", async ({ page }) => {
    const { heading, badge, panel } = await open(page, "active");
    await expect(heading).toHaveText("LinkedIn");
    await enroll(page, [alex("active")], {});
    await reread(page);
    await expect(badge).toHaveText("Not in this version");
    await expect(heading).toHaveText("alex-morgan");
    await expect(panel.locator("[data-slot=integration-logo]")).toHaveCount(0);
  });
});

test.describe("the switch", () => {
  test("pauses and resumes the account of its page, and changes with the answer", async ({ page }) => {
    const { use, badge } = await open(page, "active");
    await set(page, { holding: ["account pause"] });
    await use.click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await settle(page);
    await expect(use).toBeChecked();
    await expect(badge).toHaveText("Connected");
    await release(page);
    await expect(use).not.toBeChecked();
    await expect(badge).toHaveText("Paused");
    await use.click();
    await expect(use).toBeChecked();
    await expect(badge).toHaveText("Connected");
    expect(await calls(page)).toEqual({ pauses: [selector], resumes: [selector] });
  });

  test("shows an account that resumes without a usable sign-in as signed out", async ({ page }) => {
    const { use, badge } = await open(page, "paused");
    await set(page, { resume: { state: "signedOut" } });
    await use.click();
    await expect(badge).toHaveText("Signed out");
    await expect(use).toBeChecked();
  });

  test("a refused pause leaves the switch on and says why until the next good try", async ({ page }) => {
    const { use, badge, failure } = await open(page, "active");
    await set(page, { pause: { refused: { _tag: "StorageFull", store: "accounts", limit: "volume" } } });
    await use.click();
    await expect(failure).toHaveText('Pausing alex-morgan did not finish. Your device has no room to save this, so make space first. Use the "Assistants and apps can use this account" switch again.');
    await expect(use).toBeChecked();
    await expect(badge).toHaveText("Connected");
    await set(page, { pause: { state: "paused" } });
    await use.click();
    await expect(badge).toHaveText("Paused");
    await expect(failure).toHaveCount(0);
  });

  test("while a pause waits for its requests, the page says so, reads again, copies and leaves", async ({ page }) => {
    const { use, badge, copy, crumb } = await open(page, "active");
    const words = page.getByText(ending, { exact: true });
    await set(page, { holding: ["account pause"] });
    await use.press("Enter");
    await expect(words).toBeVisible();
    await expect(use).toBeFocused();
    await use.click();
    await use.press("Space");
    await settle(page);
    expect(await calls(page)).toEqual({ pauses: [selector], resumes: [] });
    const before = await lists(page);
    await reread(page);
    await expect.poll(() => lists(page)).toBeGreaterThan(before);
    await expect(badge).toHaveText("Paused");
    await expect(words).toBeVisible();
    await copy.click();
    await expect(page.getByText("Copied", { exact: true })).toBeVisible();
    await crumb.click();
    await expect(page.locator("[data-location]").getByRole("listitem").filter({ hasText: "alex-morgan" })).toContainText("Paused");
  });

  test("the words of a waiting pause leave with its answer", async ({ page }) => {
    const { use, badge } = await open(page, "active");
    await set(page, { holding: ["account pause"] });
    await use.click();
    await expect(page.getByText(ending, { exact: true })).toBeVisible();
    await release(page);
    await expect(badge).toHaveText("Paused");
    await expect(page.getByText(ending, { exact: true })).toHaveCount(0);
  });

  test("a pause without an answer says so while the account is still connected", async ({ page }) => {
    const { use, badge, failure } = await open(page, "active");
    await set(page, { pause: { refused: { _tag: "OutcomeUnknown" } } });
    await use.click();
    await expect(failure).toHaveText("Pausing alex-morgan did not finish. OwnMCP did not get an answer. The account may already be paused. This page shows its real state within a minute.");
    await expect(badge).toHaveText("Connected");
    await enroll(page, [alex("paused")]);
    await reread(page);
    await expect(badge).toHaveText("Paused");
    await expect(failure).toHaveCount(0);
  });

  test("a pause without an answer that arrived shows the account paused and no failure", async ({ page }) => {
    const { use, badge, failure } = await open(page, "active");
    await set(page, { pause: { refused: { _tag: "OutcomeUnknown" } }, holding: ["account pause"] });
    await use.click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await enroll(page, [alex("paused")]);
    await release(page);
    await expect(badge).toHaveText("Paused");
    await expect(use).not.toBeChecked();
    await settle(page);
    await expect(failure).toHaveCount(0);
  });

  test("a read that started before the pause does not turn the switch back on", async ({ page }) => {
    const { use, badge } = await open(page, "active");
    await set(page, { holding: ["integration actions"] });
    await reread(page);
    await expect.poll(() => heldReplies(page)).toBe(1);
    await use.click();
    await expect.poll(async () => (await calls(page)).pauses).toEqual([selector]);
    await release(page);
    await expect(badge).toHaveText("Paused");
    await settle(page);
    await expect(use).not.toBeChecked();
  });

  test("waits while the engine restarts", async ({ page }) => {
    const { use } = await open(page, "active");
    await enter(page, "restarting");
    await expect(use).toHaveAttribute("aria-readonly", "true");
    await use.click();
    await running(page);
    await expect(use).not.toHaveAttribute("aria-readonly");
    expect(await calls(page)).toEqual({ pauses: [], resumes: [] });
  });
});

test.describe("an account that is not in the list", () => {
  test("has one sentence and the way back, and takes the focus of the switch that left", async ({ page }) => {
    const { use, gone, back, badge, copy } = await open(page, "active");
    await use.focus();
    await enroll(page, [sam("active")]);
    await reread(page);
    await expect(gone).toBeVisible();
    await expect(use.or(badge).or(copy)).toHaveCount(0);
    await expect(back).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
    await expect(page.locator("[data-location]").getByRole("listitem")).toHaveCount(1);
  });

  test("shows neither the sentence nor a failure before the first answer", async ({ page }) => {
    await page.goto(path);
    await enroll(page, [sam("active")]);
    const { gone, heading } = view(page);
    await expect(page.getByText("Starting OwnMCP", { exact: true })).toBeVisible();
    await expect(gone).toHaveCount(0);
    await running(page);
    await expect(gone).toBeVisible();
    await expect(heading).toHaveText("Account");
  });

  test("an account disconnected elsewhere loses its switch, and focus goes to the sentence in its place", async ({ page }) => {
    const { use, badge } = await open(page, "active");
    await use.focus();
    await enroll(page, [alex("disconnected")]);
    await reread(page);
    await expect(badge).toHaveText("Disconnected");
    await expect(use).toHaveCount(0);
    await expect(page.locator(":focus")).toHaveText("Assistants and apps cannot use this account");
  });
});

test.describe("the identifier", () => {
  test("copies the selector byte for byte", async ({ page }) => {
    const { copy } = await open(page, "active");
    await copy.click();
    await expect(page.getByText("Copied", { exact: true })).toBeVisible();
    await page.evaluate(() => {
      const field = document.createElement("textarea");
      document.querySelector("[data-location]")?.append(field);
      field.focus();
    });
    await page.keyboard.press("ControlOrMeta+v");
    await expect(page.locator("textarea")).toHaveValue(selector);
  });

  test("says how to copy it by hand when the browser refuses", async ({ page }) => {
    const { copy, panel } = await open(page, "active");
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new DOMException("Refused", "NotAllowedError"));
    });
    await copy.click();
    await expect(page.getByText("Copying did not work. Select the identifier and copy it yourself.", { exact: true })).toBeVisible();
    await panel.getByText(selector, { exact: true }).dblclick();
    expect(await page.evaluate(() => getSelection()?.toString().trim())).not.toBe("");
  });
});

test.describe("the way to the page and back", () => {
  const list = async (page: Page) => {
    await page.goto("/accounts");
    await enroll(page, [alex("paused"), sam("active")]);
    await running(page);
    const rows = page.locator("[data-location]").getByRole("listitem");
    await expect(rows).toHaveCount(2);
    return rows;
  };

  for (const [name, follow] of [
    ["a click on its name", (page: Page) => page.getByText("sam-lee", { exact: true }).click()],
    ["a click on its free right end", async (page: Page) => {
      const row = page.locator("[data-location]").getByRole("listitem").filter({ hasText: "sam-lee" });
      const box = await row.boundingBox();
      if (box === null) throw new Error("The row has no box.");
      await row.click({ position: { x: box.width - 20, y: box.height / 2 } });
    }],
    ["Enter", (page: Page) => page.getByRole("link", { name: /sam-lee/ }).press("Enter")],
  ] as const) {
    test(`${name} opens the page of a row with focus on its heading`, async ({ page }) => {
      await list(page);
      await follow(page);
      await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts/linkedin-2");
      await expect(page.getByRole("heading", { level: 1, name: "LinkedIn" })).toBeFocused();
      await expect(page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Accounts" })).toHaveAttribute("aria-current", "page");
    });
  }

  for (const [name, press] of [
    ["a click", (page: Page) => page.getByRole("button", { name: "Resume alex-morgan" }).click()],
    ["Enter", (page: Page) => page.getByRole("button", { name: "Resume alex-morgan" }).press("Enter")],
  ] as const) {
    test(`${name} on Resume resumes the account and stays on the list`, async ({ page }) => {
      const rows = await list(page);
      await press(page);
      await expect(rows.first()).toContainText("Connected");
      await settle(page);
      await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
    });
  }

  test("a second click on a waiting Resume stays on the list", async ({ page }) => {
    await list(page);
    const resume = page.getByRole("button", { name: "Resume alex-morgan" });
    const box = await resume.boundingBox();
    if (box === null) throw new Error("The button has no box.");
    await set(page, { holding: ["account resume"] });
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(resume).toBeDisabled();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await settle(page);
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
  });

  test("the second half of a double click stays on the list when the first half has already resumed the account", async ({ page }) => {
    const rows = await list(page);
    const box = await page.getByRole("button", { name: "Resume alex-morgan" }).boundingBox();
    if (box === null) throw new Error("The button has no box.");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(rows.first()).toContainText("Connected");
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await settle(page);
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
  });

  for (const [name, leave] of [
    ["the breadcrumb", async (page: Page) => {
      const crumb = page.locator("header").getByRole("link");
      await expect(crumb).toHaveText(["Accounts"]);
      await crumb.click();
    }],
    ["the browser", (page: Page) => page.goBack()],
  ] as const) {
    test(`back by ${name} opens the list with focus on its heading`, async ({ page }) => {
      await list(page);
      await page.getByRole("link", { name: /sam-lee/ }).click();
      await expect(page.getByRole("heading", { level: 1, name: "LinkedIn" })).toBeFocused();
      await leave(page);
      await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
      await expect(page.getByRole("heading", { level: 1, name: "Accounts" })).toBeFocused();
    });
  }

  test("App access leads back to Settings by its breadcrumb", async ({ page }) => {
    await page.goto("/settings/access");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("App access");
    await expect(page.locator("header").getByRole("link")).toHaveText(["Settings"]);
    await page.locator("header").getByRole("link").click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeFocused();
  });
});
