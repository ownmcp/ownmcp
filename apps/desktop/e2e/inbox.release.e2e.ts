import type { Page } from "@playwright/test";
import { expect, running, test } from "./fixture.ts";

const location = (page: Page) => page.locator("[data-location]");

test("the sidebar leads to the pages that exist", async ({ page }) => {
  await running(page);
  const sidebar = page.getByRole("navigation", { name: "Sections" });
  await expect(sidebar.getByRole("link")).toHaveText(["Integrations", "Assistants", "Activity", "Settings"]);
  await expect(sidebar.getByText("Apps", { exact: true })).toHaveCount(0);
});

for (const path of ["/inbox", "/inbox/m0001"]) {
  test(`${path} opens the start page`, async ({ page }) => {
    await page.goto(path);
    await expect(location(page)).toHaveAttribute("data-location", "/accounts");
    await expect(page.getByRole("heading", { level: 1, name: "Integrations" })).toBeVisible();
  });

  test(`a start after ${path} was the last page opens the start page`, async ({ page }) => {
    await page.evaluate((saved) => localStorage.setItem("ownmcp.view", JSON.stringify({ location: saved, sidebar: true, apps: {}, intents: [] })), path);
    await page.goto("/");
    await expect(location(page)).toHaveAttribute("data-location", "/accounts");
  });

  test(`a link to ${path} leaves the open page as it is`, async ({ page }) => {
    await page.addInitScript((link) => (window.ownmcpShell.links = [[1, link]]), `ownmcp:/${path}`);
    await page.goto("/settings");
    await running(page);
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    await expect(location(page)).toHaveAttribute("data-location", "/settings");
  });
}
