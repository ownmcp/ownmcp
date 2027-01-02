import type { Page } from "@playwright/test";
import { openDialog } from "./assistants.ts";
import { expect, running, test } from "./fixture.ts";

const stop = (page: Page) => page.evaluate(() => window.ownmcpShell.phase({ phase: "stopping", since: Date.now(), episode: 1, version: "0.1.0" }));

const words = (page: Page) => page.getByText("Closing OwnMCP", { exact: true });

test.describe("the page while the app closes", () => {
  for (const [path, heading] of [
    ["/accounts", "Integrations"],
    ["/settings", "Settings"],
    ["/assistants", "Assistants"],
    ["/activity", "Activity"],
  ] as const) {
    test(`says once that the app closes, in place of ${heading}`, async ({ page }) => {
      await page.goto(path);
      await running(page);
      await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
      await stop(page);
      await expect(page.getByRole("status").filter({ has: words(page) })).toBeVisible();
      await expect(words(page)).toHaveCount(1);
      await expect(page.locator("[data-location]").getByRole("button")).toHaveCount(0);
      await expect(page.locator("[data-location]").getByRole("switch")).toHaveCount(0);
    });
  }

  test("closes an open dialog, so that the words are in sight", async ({ page }) => {
    const { dialog } = await openDialog(page, {});
    await expect(dialog).toBeVisible();
    await stop(page);
    await expect(dialog).toHaveCount(0);
    await expect(words(page)).toBeVisible();
  });
});
