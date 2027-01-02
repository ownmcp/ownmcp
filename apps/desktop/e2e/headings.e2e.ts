import type { Page } from "@playwright/test";
import { account, enroll, enter } from "./accounts.ts";
import { expect, resize, running, settle, test } from "./fixture.ts";

const pages = [
  { path: "/inbox", name: "Inbox" },
  { path: "/activity", name: "Activity" },
  { path: "/accounts", name: "Integrations" },
  { path: "/accounts/alex-morgan", name: "Account" },
  { path: "/assistants", name: "Assistants" },
  { path: "/assistants/abcdefghijklmnopqrstuv", name: "Assistant" },
  { path: "/settings", name: "Settings" },
  { path: "/settings/access", name: "App access" },
  { path: "/settings/storage", name: "Storage" },
  { path: "/settings/private-network", name: "Private network" },
  { path: "/settings/connection-details", name: "Connection details" },
  { path: "/integration/linkedin", name: "linkedin" },
  { path: "/tool/linkedin/search_people", name: "search_people" },
] as const;

const visibleNames = (page: Page, name: string) =>
  page.locator('[data-slot="sidebar-inset"]').evaluate(
    (inset, text) => [...inset.querySelectorAll("*")].filter((element) => element.children.length === 0 && element.textContent?.trim() === text && element.checkVisibility()).length,
    name,
  );

test("/ opens Integrations", async ({ page }) => {
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Integrations");
});

for (const { path, name } of pages) {
  test(`${path} names its page once, in its only level one heading`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", path);
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
    expect(await visibleNames(page, name)).toBe(1);
  });
}

test("a sidebar link moves focus to the heading of the page it opens", async ({ page }) => {
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeFocused();
  await page.getByRole("link", { name: "Assistants" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Assistants" })).toBeFocused();
});

for (const to of ["Integrations", "Settings"]) {
  test(`a person who leaves an account for ${to} and moves the focus at once keeps it there`, async ({ page }) => {
    await page.goto("/accounts/linkedin-1");
    await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "active")]);
    await running(page);
    await expect(page.getByRole("button", { name: "More", exact: true })).toBeVisible();
    await page.evaluate(() => {
      document.addEventListener("focusin", function moves({ target }) {
        if (!(target instanceof HTMLHeadingElement)) return;
        document.removeEventListener("focusin", moves);
        setTimeout(() => document.querySelector<HTMLElement>('[data-sidebar="trigger"]')?.focus());
      });
    });
    await page.getByRole("link", { name: to, exact: true }).first().press("Enter");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(to);
    const opener = page.getByRole("button", { name: "Sidebar" });
    await expect(opener).toBeFocused();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
    await expect(opener).toBeFocused();
  });
}

test("the opening page leaves focus on the button a person has already reached, and Enter presses it", async ({ page }) => {
  await page.addInitScript(() => {
    const insertBefore = Node.prototype.insertBefore;
    Node.prototype.insertBefore = function <T extends Node>(this: Node, node: T, before: Node | null) {
      const inserted = insertBefore.call(this, node, before);
      const opener = document.querySelector<HTMLElement>('[data-sidebar="trigger"]');
      if (opener !== null) {
        Node.prototype.insertBefore = insertBefore;
        opener.focus();
      }
      return inserted as T;
    };
  });
  await page.goto("/settings");
  const opener = page.getByRole("button", { name: "Sidebar" });
  await expect(opener).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(opener).toHaveAttribute("aria-expanded", "false");
});

test("the link of the open page moves focus back to its heading", async ({ page }) => {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeFocused();
  await page.getByRole("button", { name: "Sidebar" }).focus();
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeFocused();
});

test("a docked sidebar link focuses only the heading of the page it opens, and a modified click on the open page's link leaves focus alone", async ({ page }) => {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeFocused();
  await page.evaluate(() => {
    const focused: string[] = [];
    (window as unknown as { focused: string[] }).focused = focused;
    document.addEventListener("focusin", (event) => {
      if (event.target instanceof HTMLHeadingElement) focused.push(event.target.textContent ?? "");
    });
  });
  await page.getByRole("link", { name: "Assistants" }).press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Assistants" })).toBeFocused();
  await page.getByRole("button", { name: "Sidebar" }).focus();
  await page.getByRole("link", { name: "Assistants" }).click({ modifiers: ["Shift"] });
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(await page.evaluate(() => (window as unknown as { focused: string[] }).focused)).toEqual(["Assistants"]);
});

test("a page chosen in the floating sidebar closes it and takes focus on its heading", async ({ page }) => {
  await resize(page, { width: 600, height: 720 });
  await page.getByRole("button", { name: "Sidebar" }).click();
  await page.getByRole("link", { name: "Settings" }).click();
  await settle(page);
  await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeHidden();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeFocused();
});

test("the heading of the first page leaves focus on a link that the user reaches before the first paint", async ({ page }) => {
  await page.addInitScript(() => {
    new MutationObserver((_, rendering) => {
      const link = document.querySelector<HTMLElement>("a[href]");
      if (link === null) return;
      rendering.disconnect();
      link.focus();
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto("/settings");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
  await settle(page);
  await expect(page.getByRole("link", { name: "Integrations", exact: true })).toBeFocused();
});

test("a page the shell opens at launch takes focus on its heading, as every launch does", async ({ page }) => {
  await page.addInitScript(() => {
    window.ownmcpShell.links = [[1, { place: "settings" }]];
  });
  await page.goto("/");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
  await settle(page);
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeFocused();
});

test.describe("the way to Settings beside a stopped engine", () => {
  const way = (page: Page) => page.locator("[data-location]").getByRole("alert").getByRole("link", { name: "Settings" }).first();

  for (const path of ["/accounts", "/assistants", "/assistants/abcdefghijklmnopqrstuv", "/activity", "/settings/access", "/settings/storage", "/settings/connection-details"])
    test(`on ${path} hands its focus to the heading when the engine runs again`, async ({ page }) => {
      await page.goto(path);
      await enter(page, "stopped");
      await way(page).focus();
      await running(page);
      await expect(way(page)).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    });

  test("leaves the focus where a person moved it before the engine runs again", async ({ page }) => {
    await page.goto("/accounts");
    await enter(page, "stopped");
    await way(page).focus();
    const elsewhere = page.getByRole("button", { name: "Sidebar" });
    await elsewhere.focus();
    await running(page);
    await expect(way(page)).toHaveCount(0);
    await settle(page);
    await expect(elsewhere).toBeFocused();
  });

  test("hands its focus to the dialog it stands in", async ({ page }) => {
    await page.goto("/assistants");
    await running(page);
    await page.getByRole("button", { name: "Connect assistant" }).first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await settle(page);
    await enter(page, "stopped");
    await dialog.getByRole("alert").getByRole("link", { name: "Settings" }).focus();
    const holds = await dialog.evaluateHandle((element) => {
      const seen: boolean[] = [];
      new MutationObserver((_, watching) => {
        if (element.querySelector("[role=alert]") !== null) return;
        watching.disconnect();
        seen.push(element.contains(document.activeElement));
      }).observe(element, { childList: true, subtree: true });
      return seen;
    });
    await running(page);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    expect(await holds.jsonValue()).toEqual([true]);
    await settle(page);
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  });
});
