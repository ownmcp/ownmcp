import { expect, test as base, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

export const bundled = async (entry: URL) => {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: { write: false, minify: false, lib: { entry: fileURLToPath(entry), formats: ["iife"], name: "ownmcpIpc" } },
  });
  for (const output of Array.isArray(result) ? result : [result]) {
    if (!("output" in output)) continue;
    const chunk = output.output.find((file) => file.type === "chunk");
    if (chunk !== undefined) return chunk.code;
  }
  throw new Error("Vite built no IPC mock.");
};

const hidePageShadow = () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync('[data-slot="sidebar-inset"] { box-shadow: none !important; }');
  document.adoptedStyleSheets.push(sheet);
};

export const test = base.extend<{ pageShadow: boolean }, { ipc: string }>({
  ipc: [async ({}, use) => use(await bundled(new URL("./ipc.ts", import.meta.url))), { scope: "worker" }],
  pageShadow: async ({ browserName }, use) => use(browserName !== "webkit"),
  page: async ({ page, ipc, pageShadow }, use) => {
    await page.addInitScript({ content: ipc });
    if (!pageShadow) await page.addInitScript(hidePageShadow);
    await page.goto("/");
    await expect(page.locator("[data-location]")).toBeVisible();
    await use(page);
  },
});

export const settle = async (page: Page) => {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.waitForFunction(() => document.getAnimations().length === 0);
};

export const pauseClock = async (page: Page) => page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));

export const resize = async (page: Page, size: { width: number; height: number }) => {
  await page.setViewportSize(size);
  await settle(page);
};

export const running = (page: Page, phase = "running") =>
  page.evaluate((next) => {
    window.ownmcpShell.answering = true;
    window.ownmcpShell.phase({ phase: next, since: Date.UTC(2026, 11, 3, 14, 10), episode: 1, version: "0.1.0" });
  }, phase);

export const clipboard = (page: Page, works: boolean) =>
  page.evaluate((works) => {
    const copied: string[] = [];
    Object.assign(window, { copied });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text: string) => (works ? Promise.resolve(void copied.push(text)) : Promise.reject(new Error("refused"))) } });
    if (!works) document.execCommand = () => false;
  }, works);

export const copiedTexts = (page: Page) => page.evaluate(() => (window as unknown as { readonly copied: readonly string[] }).copied);

export { expect };
