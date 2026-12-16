import { expect, test as base, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const mockedShell = async () => {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: { write: false, minify: false, lib: { entry: fileURLToPath(new URL("../e2e/ipc.ts", import.meta.url)), formats: ["iife"], name: "ownmcpIpc" } },
  });
  for (const output of Array.isArray(result) ? result : [result]) {
    if (!("output" in output)) continue;
    const chunk = output.output.find((file) => file.type === "chunk");
    if (chunk !== undefined) return chunk.code;
  }
  throw new Error("Vite built no IPC mock.");
};

const running = { phase: "running", since: 0, episode: 1, version: "0.1.0" };

const test = base.extend<object, { ipc: string }>({
  ipc: [async ({}, use) => use(await mockedShell()), { scope: "worker" }],
  page: async ({ page, ipc }, use) => {
    await page.addInitScript({ content: `${ipc}\nwindow.ownmcpShell.answering = true;` });
    await page.goto("/");
    await expect(page.locator("[data-location]")).toBeVisible();
    await page.evaluate((state) => window.ownmcpShell.phase(state), running);
    await use(page);
  },
});

type Gate = { readonly run: (name: string) => Promise<Record<string, unknown>> };

const gate = (page: Page, name: string) => page.evaluate((check) => (window as unknown as { __OWNMCP_GATE__: Gate }).__OWNMCP_GATE__.run(check), name);

test("arrow keys, Home, End and Page Down move the focus through the virtual list and Enter opens the message", async ({ page }) => {
  const report = await gate(page, "keys");
  expect(report).toEqual({
    steps: [
      { key: "ArrowDown", focused: "m0002", rendered: true },
      { key: "ArrowDown", focused: "m0003", rendered: true },
      { key: "ArrowDown", focused: "m0004", rendered: true },
      { key: "End", focused: "m0500", rendered: true },
      { key: "Home", focused: "m0001", rendered: true },
      { key: "PageDown", focused: "m0009", rendered: true },
    ],
    opened: "/inbox/m0009",
    selected: "m0009",
    setSize: "500",
    rows: expect.any(Number),
  });
  expect(report["rows"]).toBeLessThan(60);
});

test("a revocation clears the rows and ends the subscription before the next frame", async ({ page }) => {
  const report = await gate(page, "revoke");
  expect(report).toMatchObject({ subscribersBefore: 1, rowsAtNextFrame: 0, subjectsAtNextFrame: 0, revokedShown: true, subscribersAtNextFrame: 0, subscribersAfter: 0 });
  expect(report["rowsBefore"]).toBeGreaterThan(0);
});

test("a revision gap reloads the snapshot", async ({ page }) => {
  const report = await gate(page, "gap");
  expect(report).toMatchObject({ reloads: 1, skippedShown: true, deliveredShown: true });
  expect(report["clientRevision"]).toBe(report["revision"]);
});

test("an unconfirmed write keeps the intent through a reload and a retry stores it", async ({ page }) => {
  const report = await gate(page, "uncertain");
  expect(report).toMatchObject({ before: true, kept: { badge: "Not confirmed: read", server: true }, afterReload: true, retried: true, server: false });
});

test("apps open in the main window from the launcher and the sidebar", async ({ page }) => {
  const report = await gate(page, "apps");
  expect(report).toEqual({
    fromLauncher: { location: "/app/board", heading: "Board", surface: true, sidebar: "collapsed" },
    reachable: true,
    fromSidebar: { location: "/app/follow-ups", heading: "Follow-ups", surface: true, sidebar: "expanded" },
  });
});

test("a collapsed sidebar takes no keyboard focus", async ({ page }) => {
  await page.goto("/app/board");
  await expect(page.locator('[data-slot="sidebar"]')).toHaveAttribute("data-state", "collapsed");
  await page.locator('[data-sidebar="trigger"]').focus();
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => document.activeElement?.closest('[data-slot="sidebar"]') ?? null)).toBeNull();
});

test("a narrow window closes the sidebar sheet after the user picks an app", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 480 });
  await page.locator('[data-sidebar="trigger"]').click();
  await page.locator('nav[aria-label="Apps"] a[data-app="follow-ups"]').click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/app/follow-ups");
  await expect(page.locator('[data-sidebar="trigger"]')).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator('[data-test="app-surface"]')).toBeInViewport();
});

test("a reopened message far down the list is rendered and takes the keyboard focus", async ({ page }) => {
  await page.locator('[role="option"]').first().focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox/m0500");
  await page.goto("/");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox/m0500");
  const row = page.locator('[role="option"][data-id="m0500"]');
  await expect(row).toBeInViewport();
  await expect(row).toHaveAttribute("tabindex", "0");
  await expect(page.locator('[role="option"][tabindex="0"]')).toHaveCount(1);
});

test("a list scrolled away from the active row keeps one row in the tab order", async ({ page }) => {
  await expect(page.locator('[role="option"][data-id="m0001"]')).toHaveAttribute("tabindex", "0");
  await page.locator('[data-slot="virtual-list-viewport"]').evaluate((viewport) => viewport.scrollTo({ top: viewport.scrollHeight }));
  await expect(page.locator('[role="option"][data-id="m0500"]')).toBeVisible();
  await expect(page.locator('[role="option"][data-id="m0001"]')).toHaveCount(0);
  await expect(page.locator('[role="option"][tabindex="0"]')).toHaveCount(1);
});

test("End reaches the last message again after the user scrolls back to the top", async ({ page }) => {
  await page.locator('[role="option"]').first().focus();
  await page.keyboard.press("End");
  await expect(page.locator('[role="option"][data-id="m0500"]')).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox/m0500");
  await page.locator('[data-slot="virtual-list-viewport"]').evaluate((viewport) => viewport.scrollTo({ top: 0 }));
  await page.locator('[role="option"][data-id="m0001"]').focus();
  await page.keyboard.press("End");
  await expect(page.locator('[role="option"][data-id="m0500"]')).toBeFocused();
});

test("a deep link over a saved selection puts the linked message in the tab order", async ({ page }) => {
  await page.locator('[role="option"][data-id="m0001"]').click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox/m0001");
  await page.addInitScript(() => (window.ownmcpShell.links = [[1, "ownmcp://inbox/m0500"]]));
  await page.goto("/");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox/m0500");
  await expect(page.locator('[role="option"][tabindex="0"]')).toHaveAttribute("data-id", "m0500");
});

test("the narrow sidebar sheet takes the focus, keeps the page behind it out of reach and closes on Escape", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 480 });
  await expect(page.locator('[data-mobile="true"]')).toBeAttached();
  const trigger = page.locator('[data-sidebar="trigger"]');
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator('[role="dialog"]')).toBeFocused();
  expect(await page.evaluate(() => document.querySelector('[data-slot="sidebar-inset"]')?.hasAttribute("inert"))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
});

test("a restart counts as recovery only once the restarted engine answers", async ({ page }) => {
  const report = gate(page, "recover");
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.listeners())).toBe(2);
  await page.evaluate((state) => window.ownmcpShell.phase(state), running);
  await expect(page.locator("#autostart")).toBeEnabled();
  await page.evaluate((state) => window.ownmcpShell.phase(state), { ...running, phase: "stopped" });
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.restarts().length)).toBe(1);
  await page.evaluate(() => {
    window.ownmcpShell.answer(0, true);
    window.ownmcpShell.answering = false;
  });
  await page.evaluate((state) => window.ownmcpShell.phase(state), { ...running, episode: 2 });
  expect(await report).toMatchObject({ recovered: false, answered: false });
});

test("the sidebar toggle is the only control that gives an app the whole window", async ({ page }) => {
  const report = await gate(page, "fullscreen");
  expect(report).toMatchObject({ controls: ["trigger"], named: 0 });
  expect(report["sidebarRight"]).toBeLessThanOrEqual(0);
  expect(report["widthAfter"]).toBeGreaterThan(Number(report["widthBefore"]));
  expect(Number(report["insetWidth"])).toBeGreaterThanOrEqual(Number(report["viewport"]) - 16);
});

test("a navigation moves the focus to the page heading and announces its title", async ({ page }) => {
  const report = await gate(page, "announce");
  expect(report).toMatchObject({ location: "/settings", active: { tag: "h1", text: "Settings" }, live: "Settings", focusVisible: true });
});

test("a reload reopens the saved location, the sidebar of each place and the unconfirmed intent", async ({ page }) => {
  expect(await gate(page, "prepare-reopen")).toMatchObject({ location: "/inbox/m0003", sidebar: "expanded", intent: "Not confirmed: unread" });
  await page.goto("/");
  await expect(page.locator("[data-location]")).toBeVisible();
  expect(await gate(page, "reopened")).toEqual({ location: "/inbox/m0003", sidebar: "expanded", intent: "Not confirmed: unread", app: "collapsed" });
});
