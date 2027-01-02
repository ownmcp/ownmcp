import { desktopCopy } from "../src/effect/access/copy.ts";
import { storageCopy } from "../src/effect/storage.ts";
import { expect, running, test } from "./fixture.ts";

test.use({ timezoneId: "UTC" });

const rows = (page: import("@playwright/test").Page) =>
  page.locator("section").evaluateAll((sections) =>
    sections.map((section) => ({
      heading: section.querySelector("h2")?.textContent ?? null,
      rows: [...(section.querySelector(":scope > div")?.children ?? [])].map((row) => [...row.querySelectorAll("label, p, button")].map((part) => part.textContent?.trim() ?? "")),
    })),
  );

test("Settings shows its rows in order with their text, running and stopped", async ({ page }) => {
  await page.goto("/settings");
  await running(page, "running");
  await expect(page.getByText("OwnMCP 0.1.0", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Private network Not available on this system yet" })).toBeVisible();
  expect(await rows(page)).toEqual([
    {
      heading: "This device",
      rows: [
        ["Open at login", "OwnMCP starts with your Mac and waits in the menu bar", ""],
        ["OwnMCP 0.1.0"],
        ["Update automatically", "OwnMCP and integrations. OwnMCP restarts itself when idle.", ""],
        [desktopCopy.title, desktopCopy.subtitle],
        [storageCopy.title, storageCopy.subtitle],
      ],
    },
    { heading: "Connections", rows: [["Private network", "Not available on this system yet"], ["Connection details", "The last attempt on your private network"]] },
  ]);
  await running(page, "stopped");
  await expect(page.getByRole("button", { name: "Restart engine" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Private network", exact: true })).toBeVisible();
  expect(await rows(page)).toEqual([
    {
      heading: "This device",
      rows: [
        ["Open at login", "OwnMCP starts with your Mac and waits in the menu bar", ""],
        ["OwnMCP 0.1.0", "The engine stopped at 14:10", "Restart engine"],
        ["Update automatically", "OwnMCP and integrations. OwnMCP restarts itself when idle.", ""],
        [desktopCopy.title, desktopCopy.subtitle],
        [storageCopy.title, storageCopy.subtitle],
      ],
    },
    { heading: "Connections", rows: [["Private network"], ["Connection details", "The last attempt on your private network"]] },
  ]);
});

test("an update that did not install names the version this Mac keeps", async ({ page }) => {
  await page.goto("/settings");
  await running(page, "running");
  await expect(page.getByText("OwnMCP 0.1.0", { exact: true })).toBeVisible();
  await page.evaluate(() => window.ownmcpShell.updates({ installed: "0.1.0", overdue: null, update: { kind: "notInstalled", version: "0.1.1" } }));
  await expect(page.locator("[data-part=version]")).toContainText("This Mac keeps OwnMCP 0.1.0.");
});
