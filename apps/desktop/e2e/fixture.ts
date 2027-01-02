import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { MockedShell } from "./ipc.ts";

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

export const started = (ipc: string, given: Partial<MockedShell>) => `${ipc}\nObject.assign(window.ownmcpShell, ${JSON.stringify(given)});`;

export const test = base.extend<{ given: Partial<MockedShell>; pageShadow: boolean }, { ipc: string }>({
  given: [{}, { option: true }],
  ipc: [async ({}, use) => use(await bundled(new URL("./ipc.ts", import.meta.url))), { scope: "worker" }],
  pageShadow: async ({ browserName }, use) => use(browserName !== "webkit"),
  page: async ({ page, ipc, given, pageShadow }, use) => {
    await page.addInitScript({ content: started(ipc, given) });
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

export const holdMotion = (page: Page, at: number) =>
  page.evaluate((at) => {
    const { animate } = Element.prototype;
    Element.prototype.animate = function (...how) {
      const held = animate.apply(this, how);
      held.pause();
      held.currentTime = at;
      return held;
    };
  }, at);

export const pauseClock = async (page: Page) => page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));

export const centreOf = async (place: Locator) => {
  const box = await place.boundingBox();
  if (box === null) throw new Error("The button is not on the screen.");
  return [box.x + box.width / 2, box.y + box.height / 2] as const;
};

export const lowWindows = [
  ["390 by 500", { width: 390, height: 500 }],
  ["1120 by 720 at 200 %", { width: 560, height: 360 }],
  ["600 by 480 at 200 %", { width: 300, height: 240 }],
] as const;

export const placeOf = async (place: Locator) => {
  const box = await place.boundingBox();
  return box === null ? null : [Math.round(box.x), Math.round(box.y + box.height)];
};

export const expectUncovered = (place: Locator) =>
  expect
    .poll(() =>
      place.evaluate((element) => {
        const { left, top, bottom, width } = element.getBoundingClientRect();
        return [top + 2, (top + bottom) / 2, bottom - 2].every((y) => element.contains(document.elementFromPoint(left + width / 2, y)));
      }),
    )
    .toBe(true);

export const holds = [
  [
    "the mouse button",
    async (page: Page, button: Locator) => {
      await page.mouse.move(...(await centreOf(button)));
      await page.mouse.down();
      return () => page.mouse.up();
    },
  ],
  [
    "Space",
    async (page: Page, button: Locator) => {
      await button.focus();
      await page.keyboard.down("Space");
      return () => page.keyboard.up("Space");
    },
  ],
] as const;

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

export const placesOpened = (page: Page) => page.evaluate(() => window.ownmcpShell.placesOpened);

export { expect };
