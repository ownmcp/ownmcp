import type { Page } from "@playwright/test";
import { account, enroll, enter, sites } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";
import { begun, calls, move, open } from "./sign-in-steps.ts";

const offered = { linkedin: sites.linkedin, whatsapp: { ...sites.whatsapp, accounts: "several" } } as const;

const alex = account("linkedin-1", "alex-morgan", "linkedin", "active");

const work = account("whatsapp-1", "+1 415 555 0132", "whatsapp", "active");

const home = account("whatsapp-2", "+1 415 555 0178", "whatsapp", "active");

const view = (page: Page) => ({
  links: page.locator("[data-location]").getByRole("listitem"),
  more: (label: string) => page.getByRole("button", { name: `More for ${label}`, exact: true }),
  entries: page.getByRole("menuitem"),
  entry: (name: string) => page.getByRole("menuitem", { name, exact: true }),
  heading: page.getByRole("heading", { level: 1 }),
});

test.describe("an integration with several accounts", () => {
  test("offers another account in the menu of each of its rows, and an integration with one account does not", async ({ page }) => {
    await open(page, offered, [alex, work, home]);
    const { more, entries } = view(page);
    for (const [label, another] of [["alex-morgan", []], ["+1 415 555 0132", ["Add another account"]], ["+1 415 555 0178", ["Add another account"]]] as const) {
      await more(label).click();
      await expect(entries).toHaveText(["Show activity", "Sign in again", ...another, "Remove account", "Delete data on this device"]);
      await page.keyboard.press("Escape");
      await expect(entries).toHaveCount(0);
    }
  });

  test("signs in another account beside the connected ones, in a row of its own after them", async ({ page }) => {
    const { dialog, press } = await open(page, { ...offered, x: { label: "X", logo: sites.linkedin.logo, actions: [] } }, [alex, work, { ...alex, selector: "x-1", label: "@alexmorgan", integration: "x" }]);
    const { more, entry, links } = view(page);
    await more("+1 415 555 0132").click();
    await entry("Add another account").click();
    await press("Connect").click();
    await begun(page);
    expect((await calls(page)).starts).toEqual([{ integration: "whatsapp" }]);
    await move(page, { state: "waiting", finish: "close_window" });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(links).toHaveText([/^LinkedInalex-morgan/, /^WhatsApp\+1 415 555 0132.*Connected/, /^WhatsAppNew account.*Signing in/, /^X@alexmorgan/]);
    await page.getByRole("button", { name: "Continue WhatsApp", exact: true }).focus();
    await enroll(page, [alex, work, home], offered);
    await move(page, { state: "connected", account: "whatsapp-2" });
    await expect(links).toHaveText([/^LinkedInalex-morgan/, /^WhatsApp\+1 415 555 0132.*Connected/, /^WhatsApp\+1 415 555 0178.*Connected/]);
    await expect(page.getByRole("link", { name: /0178/ })).toBeFocused();
  });

  test("stays open in the dialog for a new integration, and a connected integration with one account is locked", async ({ page }) => {
    const { add, dialog } = await open(page, offered, [alex, work]);
    await add.click();
    const rows = dialog.getByRole("listitem");
    await expect(rows).toHaveText(["LinkedInalex-morganConnected", "WhatsAppAdd another account"]);
    await expect(rows.getByRole("button")).toHaveCount(1);
    await rows.getByRole("button").click();
    await expect(dialog).toHaveAccessibleName("Connect WhatsApp");
  });
});

test.describe("the menu of a row", () => {
  test("leads to the activity of its account", async ({ page }) => {
    await open(page, offered, [work, home]);
    const { more, entry } = view(page);
    await more("+1 415 555 0178").click();
    await entry("Show activity").click();
    await expect(page).toHaveURL(/\/activity\/whatsapp-2$/);
  });

  test("asks on the page of its account before it deletes the data, and nothing asks there after Cancel", async ({ page }) => {
    const { dialog, press } = await open(page, offered, [work, home]);
    const { more, entry, heading } = view(page);
    await more("+1 415 555 0178").click();
    await entry("Delete data on this device").click();
    await expect(dialog).toHaveAccessibleName("Remove this account and delete its data?");
    await expect(dialog).toContainText("+1 415 555 0178 on WhatsApp");
    await expect(page).toHaveURL(/\/accounts\/whatsapp-2$/);
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await enter(page, "restarting");
    await running(page);
    await settle(page);
    await expect(dialog).toHaveCount(0);
    await page.locator("header").getByRole("link", { name: "Integrations" }).click();
    await page.getByRole("link", { name: /0178/ }).click();
    await expect(heading).toHaveText("WhatsApp");
    await settle(page);
    await expect(dialog).toHaveCount(0);
  });
});

test("the button for a new integration is shorter in a narrow window and leaves the title whole", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  const { add } = await open(page, offered, [alex]);
  const long = (await add.boundingBox())?.width ?? 0;
  await page.setViewportSize({ width: 390, height: 800 });
  await expect.poll(async () => (await add.boundingBox())?.width ?? long).toBeLessThan(long - 40);
  const { heading } = view(page);
  await expect(heading).toHaveText("Integrations");
  expect(await heading.evaluate((title) => title.scrollWidth - title.clientWidth)).toBe(0);
});
