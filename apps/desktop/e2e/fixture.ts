import { expect, test as base, type Locator, type Page } from "@playwright/test";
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

const traceCalls = () => {
  const shell = (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, payload?: unknown, ...rest: unknown[]) => Promise<unknown> } }).__TAURI_INTERNALS__;
  const plain = shell.invoke.bind(shell);
  const open = new Map<number, string>();
  const calls: string[] = [];
  let count = 0;
  const textOf = (payload: unknown) => (payload instanceof Uint8Array ? new TextDecoder().decode(payload) : JSON.stringify(payload) ?? "").slice(0, 160);
  shell.invoke = (command, payload, ...rest) => {
    const id = (count += 1);
    const name = `${Math.round(performance.now())} ${id} ${command} ${textOf(payload)}`;
    open.set(id, name);
    calls.push(name);
    return plain(command, payload, ...rest).finally(() => open.delete(id));
  };
  const wrong = (kind: string, reason: unknown) => calls.push(`${Math.round(performance.now())} 0 ${kind} ${String(reason)} ${reason instanceof Error ? (reason.stack ?? "").slice(0, 900) : ""}`);
  window.addEventListener("error", (event) => wrong("PAGE ERROR", event.error ?? event.message));
  window.addEventListener("unhandledrejection", (event) => wrong("REJECTION", event.reason));
  Object.assign(window, { ownmcpCalls: { open, calls } });
};

const traceOf = (page: Page) =>
  page.evaluate(() => {
    const { ownmcpTurn: held, ownmcpCalls: shell } = window as unknown as {
      ownmcpTurn?: { turn: unknown; asks: Map<number, string>; steps: string[]; fibers: Map<number, unknown> };
      ownmcpCalls: { open: Map<number, string>; calls: string[] };
    };
    const shownOp = (op: any) =>
      op === null || typeof op !== "object"
        ? String(op).replace(/\s+/g, " ").slice(0, 400)
        : [...Object.getOwnPropertyNames(op), ...Object.getOwnPropertySymbols(op)].map((key) => `${String(key)}=${typeof op[key] === "function" ? String(op[key]).replace(/\s+/g, " ").slice(0, 400) : typeof op[key]}`).join(" | ").slice(0, 900);
    const shownFiber = (fiber: any, depth = 0): unknown => ({
      id: fiber.id,
      exit: fiber._exit !== undefined,
      ended: String(fiber._exit).slice(0, 1500),
      lost: fiber._lost,
      ops: (fiber._ops ?? []).slice(-80),
      running: fiber._running,
      interruptible: fiber.interruptible,
      interrupted: fiber._interruptedCause !== undefined,
      deferred: fiber._deferredInterrupt,
      autoYielded: fiber._autoYielded,
      yielded: String(fiber._yielded).replace(/\s+/g, " ").slice(0, 600),
      stack: (fiber._stack ?? []).map(shownOp),
      observers: (fiber._observers ?? []).map((observer: unknown) => String(observer).replace(/\s+/g, " ").slice(0, 200)),
      children: depth > 2 ? "deep" : [...(fiber._children ?? [])].map((child) => shownFiber(child, depth + 1)),
    });
    return { fibers: [...(held?.fibers ?? [])].map(([id, fiber]) => [id, shownFiber(fiber)]), now: Math.round(performance.now()), asks: [...(held?.asks ?? [])], steps: held?.steps.slice(-60), open: [...shell.open.values()], calls: shell.calls.slice(-80), refused: window.ownmcpShell.refused(), attempts: window.ownmcpShell.attempts(), heldReplies: window.ownmcpShell.held(), listeners: window.ownmcpShell.listeners() };
  });

export const test = base.extend<{ pageShadow: boolean }, { ipc: string }>({
  ipc: [async ({}, use) => use(await bundled(new URL("./ipc.ts", import.meta.url))), { scope: "worker" }],
  pageShadow: async ({ browserName }, use) => use(browserName !== "webkit"),
  page: async ({ page, ipc, pageShadow }, use, info) => {
    page.on("console", (message) => {
      if (message.text().startsWith("MISSING")) console.log(message.text());
    });
    await page.addInitScript({ content: ipc });
    await page.addInitScript(traceCalls);
    if (!pageShadow) await page.addInitScript(hidePageShadow);
    await page.goto("/");
    await expect(page.locator("[data-location]")).toBeVisible();
    await use(page);
    if (info.status !== info.expectedStatus) console.log(`TRACE ${info.titlePath.join(" > ")}\n${JSON.stringify(await traceOf(page).catch(String), null, 1)}`);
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

export { expect };
