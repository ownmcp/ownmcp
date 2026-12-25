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

export const test = base.extend<object, { ipc: string }>({
  ipc: [async ({}, use) => use(await bundled(new URL("./ipc.ts", import.meta.url))), { scope: "worker" }],
  page: async ({ page, ipc }, use) => {
    await page.addInitScript({ content: ipc });
    await page.goto("/");
    await expect(page.locator("[data-location]")).toBeVisible();
    await use(page);
  },
});

export const settle = async (page: Page) => {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.waitForFunction(() => document.getAnimations().length === 0);
};

export const resize = async (page: Page, size: { width: number; height: number }) => {
  await page.setViewportSize(size);
  await settle(page);
};

export const running = (page: Page, phase = "running") =>
  page.evaluate((next) => {
    window.ownmcpShell.answering = true;
    window.ownmcpShell.phase({ phase: next, since: Date.UTC(2026, 11, 3, 14, 10), episode: 1, version: "0.1.0" });
  }, phase);

export { expect };
