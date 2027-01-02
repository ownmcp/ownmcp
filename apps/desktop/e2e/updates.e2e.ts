import type { Locator, Page } from "@playwright/test";
import type { Update } from "../src/lib/shell.ts";
import { clipboard, copiedTexts, expect, placesOpened, running, settle, test } from "./fixture.ts";

const version = "0.1.1";

const settings = async (page: Page, update: Update) => {
  const show = (next: Update) => page.evaluate((state) => window.ownmcpShell.updates(state), { installed: "0.1.0", overdue: null, update: next });
  await page.goto("/settings");
  await running(page, "running");
  const row = page.locator("[data-part=version]");
  await expect(row).toBeVisible();
  await show(update);
  return { row, show, button: (name: string) => row.getByRole("button", { name }), calls: () => page.evaluate(() => window.ownmcpShell.updateCalls) };
};

for (const [name, update] of [
  ["Restart to update", { kind: "ready", version, unreached: false }],
  ["Try again", { kind: "failed", version, at: "download" }],
] as const) {
  test(`a second click on ${name} asks for nothing while the first one waits`, async ({ page }) => {
    const { button, calls } = await settings(page, update);
    await page.evaluate(() => (window.ownmcpShell.updateAnswer = "waits"));
    await button(name).click();
    await expect(button(name)).toBeDisabled();
    await button(name).dispatchEvent("click");
    await button(name).click({ force: true });
    await settle(page);
    expect(await calls()).toHaveLength(1);
  });
}

test("a click on Restart to update asks once and keeps the button in place while it installs", async ({ page }) => {
  const { row, button, calls } = await settings(page, { kind: "ready", version, unreached: false });
  await expect(row).toContainText("OwnMCP 0.1.1 is ready");
  await button("Restart to update").click();
  await expect(button("Restart to update")).toBeDisabled();
  await button("Restart to update").click({ force: true });
  expect(await calls()).toEqual(["install"]);
});

for (const update of [{ kind: "failed", version, at: "download" }, { kind: "notInstalled", version }] as const) {
  test(`Try again after ${update.kind} downloads again and hands the focus to the row`, async ({ page }) => {
    const { row, button, calls } = await settings(page, update);
    await button("Try again").focus();
    await page.keyboard.press("Enter");
    await expect(row).toContainText("Downloading 0.1.1");
    await expect(row).toBeFocused();
    expect(await calls()).toEqual(["retry"]);
  });
}

test("a new state leaves the focus alone when the row does not hold it", async ({ page }) => {
  const { row, show } = await settings(page, { kind: "failed", version, at: "space" });
  const autostart = page.getByRole("switch", { name: "Open at login" });
  await expect(autostart).toBeEnabled();
  await autostart.focus();
  await show({ kind: "downloading", version });
  await expect(row).toContainText("Downloading 0.1.1");
  await expect(autostart).toBeFocused();
});

test("a request that OwnMCP refuses can be made again", async ({ page }) => {
  const { button, calls } = await settings(page, { kind: "ready", version, unreached: false });
  await page.evaluate(() => (window.ownmcpShell.updateAnswer = "refuses"));
  await button("Restart to update").click();
  await expect.poll(calls).toEqual(["install"]);
  await expect(button("Restart to update")).toBeEnabled();
  await button("Restart to update").click();
  await expect.poll(calls).toEqual(["install", "install"]);
});

for (const [works, label, text] of [
  [true, "Copied", "Paste the link in your browser."],
  [false, "Copy link", "Copying did not work. Type ownmcp.dev in your browser."],
] as const) {
  test(`a page that does not open gives the link of the new version, ${works ? "which is copied" : "and its address when copying fails"}`, async ({ page }) => {
    const { row, button } = await settings(page, { kind: "byHand", version });
    await page.evaluate(() => (window.ownmcpShell.opensPlaces = false));
    await clipboard(page, works);
    await button("Open page").click();
    await expect(row).toContainText("Your browser did not open. Copy the link instead.");
    await button("Copy link").click();
    await expect(row).toContainText(text);
    await expect(button(label)).toBeVisible();
    expect(await copiedTexts(page)).toEqual(works ? ["https://ownmcp.dev"] : []);
    expect(await placesOpened(page)).toEqual(["newestVersion"]);
  });
}

for (const [how, press] of [
  [
    "a double click",
    async (button: Locator) => {
      await button.click();
      await expect(button.page().locator("[data-part=version]")).toContainText("Your browser did not open.");
      await button.page().mouse.down({ clickCount: 2 });
      await button.page().mouse.up({ clickCount: 2 });
    },
  ],
  [
    "a held Enter",
    async (button: Locator) => {
      await button.focus();
      for (const _ of [1, 2, 3]) {
        await button.page().keyboard.down("Enter");
        await settle(button.page());
      }
      await button.page().keyboard.up("Enter");
    },
  ],
] as const)
  test(`${how} on Open page copies nothing when the page does not open`, async ({ page }) => {
    const { row, button } = await settings(page, { kind: "byHand", version });
    await page.evaluate(() => (window.ownmcpShell.opensPlaces = false));
    await clipboard(page, true);
    await press(button("Open page"));
    await expect(row).toContainText("Your browser did not open. Copy the link instead.");
    await settle(page);
    await expect(button("Copy link")).toBeEnabled();
    expect(await copiedTexts(page)).toEqual([]);
    expect(await placesOpened(page)).toEqual(["newestVersion"]);
  });

test("Open page opens the page of the new version and keeps its words", async ({ page }) => {
  const { row, button } = await settings(page, { kind: "byHand", version });
  await button("Open page").click();
  await expect.poll(() => placesOpened(page)).toEqual(["newestVersion"]);
  await expect(row).toContainText("Get it at ownmcp.dev and install it over this version.");
  await expect(button("Open page")).toBeVisible();
});

test("a click without internet says so and offers the button again in the same place", async ({ page }) => {
  const { row, show, button } = await settings(page, { kind: "ready", version, unreached: false });
  await button("Restart to update").focus();
  await page.keyboard.press("Enter");
  await expect(button("Restart to update")).toBeDisabled();
  await show({ kind: "ready", version, unreached: true });
  await expect(row).toContainText("OwnMCP could not reach ownmcp.dev. Try again when you are online.");
  await expect(button("Restart to update")).toBeEnabled();
  await expect(button("Restart to update")).toBeFocused();
});

test.describe("while the engine is stopped", () => {
  for (const [update, title] of [
    [{ kind: "ready", version, unreached: false }, "OwnMCP 0.1.1 is ready"],
    [{ kind: "notInstalled", version }, "OwnMCP 0.1.1 did not install"],
    [{ kind: "byHand", version }, "OwnMCP 0.1.1 is out"],
  ] as const) {
    test(`the restart button and "${title}" both show`, async ({ page }) => {
      const { row } = await settings(page, update);
      await running(page, "stopped");
      await expect(page.getByRole("button", { name: "Restart engine" })).toBeVisible();
      await expect(row).toContainText(title);
    });
  }

  test("one row names the installed version", async ({ page }) => {
    const { row } = await settings(page, { kind: "downloading", version });
    await running(page, "stopped");
    await expect(page.getByRole("button", { name: "Restart engine" })).toBeVisible();
    await expect(row).toHaveCount(0);
    await expect(page.getByText("OwnMCP 0.1.0", { exact: true })).toHaveCount(1);
  });
});

test("the row stays whole in a narrow window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  const { row, button } = await settings(page, { kind: "ready", version, unreached: false });
  const [outer, inner] = [await row.boundingBox(), await button("Restart to update").boundingBox()];
  expect(inner!.x + inner!.width).toBeLessThanOrEqual(outer!.x + outer!.width);
  expect(await row.evaluate((element) => [...element.querySelectorAll("p")].every((line) => line.scrollWidth <= line.clientWidth))).toBe(true);
});
