import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const mockedShell = async () => {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: { write: false, minify: false, lib: { entry: fileURLToPath(new URL("ipc.ts", import.meta.url)), formats: ["iife"], name: "ownmcpIpc" } },
  });
  for (const output of Array.isArray(result) ? result : [result]) {
    if (!("output" in output)) continue;
    const chunk = output.output.find((file) => file.type === "chunk");
    if (chunk !== undefined) return chunk.code;
  }
  throw new Error("Vite built no IPC mock.");
};

const test = base.extend<object, { ipc: string }>({
  ipc: [async ({}, use) => use(await mockedShell()), { scope: "worker" }],
  page: async ({ page, ipc }, use) => {
    await page.addInitScript({ content: ipc });
    await page.goto("/");
    await expect(page.locator("[data-location]")).toBeVisible();
    await use(page);
  },
});

const wide = { width: 1120, height: 720 };
const narrow = { width: 720, height: 720 };
const shellSlots = ["sidebar", "sidebar-inner", "sidebar-inset", "sidebar-panel", "sidebar-scrim"];
const panelLeft = [
  ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
  ["path", { d: "M9 3v18" }],
];
const curve = "cubic-bezier(0.32, 0.72, 0, 1)";

const shell = (page: Page) => ({
  opener: page.getByRole("button", { name: "Sidebar" }),
  sidebar: page.locator('[data-slot="sidebar"]'),
  inner: page.locator('[data-slot="sidebar-inner"]'),
  nav: page.locator('[data-slot="sidebar-inner"] nav'),
  link: page.locator('[data-slot="sidebar-inner"] a').first(),
  inset: page.locator('[data-slot="sidebar-inset"]'),
  panel: page.locator('[data-slot="sidebar-panel"]'),
  header: page.locator('[data-slot="sidebar-panel"] header'),
  divider: page.locator('[data-slot="sidebar-panel"] header [data-slot="separator"]'),
  title: page.locator('[data-slot="sidebar-panel"] header span'),
  edge: page.locator('[data-slot="sidebar-edge"]'),
  scrim: page.locator('[data-slot="sidebar-scrim"]'),
});

const settle = async (page: Page) => {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.waitForFunction(() => document.getAnimations().length === 0);
};

const resize = async (page: Page, size: { width: number; height: number }) => {
  await page.setViewportSize(size);
  await settle(page);
};

const toggle = async (page: Page) => {
  await shell(page).opener.click();
  await settle(page);
};

const box = async (locator: Locator) => {
  const found = await locator.boundingBox();
  if (found === null) throw new Error("The element has no box.");
  return found;
};

const style = (locator: Locator, property: string, pseudo?: string) => locator.evaluate((element, [name, after]) => getComputedStyle(element, after).getPropertyValue(name), [property, pseudo] as const);

const focusInsideSidebar = (page: Page) => page.evaluate(() => document.activeElement?.closest('[data-slot="sidebar"]') != null);

const travelReachesSidebar = async (page: Page, key: "Tab" | "Shift+Tab") => {
  const reached: boolean[] = [];
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press(key);
    reached.push(await focusInsideSidebar(page));
  }
  return reached.some(Boolean);
};

const travelReachesPanel = async (page: Page) => {
  const reached: boolean[] = [];
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press("Tab");
    reached.push(await page.evaluate(() => document.activeElement?.closest('[data-slot="sidebar-inset"]') != null));
  }
  return reached.some(Boolean);
};

const expectClosedForReaders = async (page: Page) => {
  const { opener, inner } = shell(page);
  const tree = await page.locator("body").ariaSnapshot();
  expect(tree).not.toContain("- link");
  expect(tree).not.toContain("navigation");
  expect(tree).toContain('button "Sidebar"');
  await expect(opener).toHaveAttribute("aria-expanded", "false");
  await expect(opener).toHaveAttribute("aria-controls", (await inner.getAttribute("id")) ?? "");
};

const openFloating = async (page: Page) => {
  await resize(page, narrow);
  await toggle(page);
  await expect(shell(page).inner).toBeVisible();
};

test.describe("T22 the design width", () => {
  test("768 px keeps the docked sidebar and 767 px closes it without the opener", async ({ page }) => {
    const { inner, nav, panel, header } = shell(page);
    await resize(page, { width: 768, height: 720 });
    await expect(nav).toBeVisible();
    expect(await box(panel)).toEqual({ x: 288, y: 8, width: 472, height: 704 });
    await resize(page, { width: 767, height: 720 });
    await expect(inner).toBeHidden();
    await expect(nav).toBeHidden();
    expect(await box(panel)).toEqual({ x: 0, y: 0, width: 767, height: 720 });
    expect(await box(header)).toEqual({ x: 0, y: 0, width: 767, height: 48 });
  });

  test("a sidebar open before the window narrows is open again at 1120 px", async ({ page }) => {
    await resize(page, narrow);
    await expect(shell(page).inner).toBeHidden();
    await resize(page, wide);
    await expect(shell(page).nav).toBeVisible();
    expect((await box(shell(page).panel)).x).toBe(288);
  });

  test("a sidebar closed before the window narrows stays closed after a floating open", async ({ page }) => {
    await toggle(page);
    await openFloating(page);
    await page.keyboard.press("Escape");
    await settle(page);
    await resize(page, wide);
    await expect(shell(page).inner).toBeHidden();
    expect(await box(shell(page).panel)).toEqual({ x: 0, y: 0, ...wide });
  });

  test("below 768 px the open sidebar floats 8 px inside the window over a scrim", async ({ page }) => {
    await openFloating(page);
    const { inner, scrim, panel } = shell(page);
    expect(await box(inner)).toEqual({ x: 8, y: 8, width: 288, height: 704 });
    expect(await box(scrim)).toEqual({ x: 0, y: 0, ...narrow });
    expect(await style(scrim, "background-color")).toBe("rgba(0, 0, 0, 0.2)");
    expect(await box(panel)).toEqual({ x: 0, y: 0, ...narrow });
  });

  test("a click aimed at the page behind the floating sidebar reaches nothing", async ({ page }) => {
    await openFloating(page);
    await shell(page).panel.evaluate((panel) => panel.addEventListener("click", () => panel.setAttribute("data-hit", "")));
    await page.mouse.click(520, 300);
    await expect(shell(page).panel).not.toHaveAttribute("data-hit");
  });

  test("a Tab aimed at the page behind the floating sidebar reaches nothing", async ({ page }) => {
    await openFloating(page);
    expect(await travelReachesPanel(page)).toBe(false);
  });

  test("Escape closes the floating sidebar and returns focus to the opener", async ({ page }) => {
    await openFloating(page);
    await expect(shell(page).link).toBeFocused();
    await page.keyboard.press("Escape");
    await settle(page);
    await expect(shell(page).inner).toBeHidden();
    await expect(shell(page).opener).toBeFocused();
  });

  test("a click on the scrim closes the floating sidebar and returns focus to the opener", async ({ page }) => {
    await openFloating(page);
    await page.mouse.click(520, 300);
    await settle(page);
    await expect(shell(page).inner).toBeHidden();
    await expect(shell(page).opener).toBeFocused();
  });

  for (const [way, close] of [
    ["Escape", (page: Page) => page.keyboard.press("Escape")],
    ["a scrim click", (page: Page) => page.mouse.click(520, 300)],
  ] as const) {
    test(`${way} after a click on the empty floating sidebar returns focus to the opener`, async ({ page }) => {
      await openFloating(page);
      const area = await box(shell(page).inner);
      await page.mouse.click(area.x + area.width / 2, area.y + area.height - 24);
      await close(page);
      await settle(page);
      await expect(shell(page).inner).toBeHidden();
      await expect(shell(page).opener).toBeFocused();
    });
  }
});

test.describe("T23 the manual close", () => {
  test("the keyboard shortcut moves focus from a nav link to the opener", async ({ page }) => {
    await shell(page).link.focus();
    await page.keyboard.press("ControlOrMeta+b");
    await settle(page);
    await expect(shell(page).inner).toBeHidden();
    await expect(shell(page).opener).toBeFocused();
  });

  test("Tab and Shift+Tab reach no nav link after the keyboard close", async ({ page }) => {
    await shell(page).link.focus();
    await page.keyboard.press("ControlOrMeta+b");
    await settle(page);
    expect(await travelReachesSidebar(page, "Tab")).toBe(false);
    await shell(page).opener.focus();
    expect(await travelReachesSidebar(page, "Shift+Tab")).toBe(false);
  });

  test("readers find the opener and no nav entry after the keyboard close", async ({ page }) => {
    await shell(page).link.focus();
    await page.keyboard.press("ControlOrMeta+b");
    await settle(page);
    await expectClosedForReaders(page);
  });

  test("the opener names the sidebar it controls, docked and floating", async ({ page }) => {
    const { opener, inner } = shell(page);
    const id = await inner.getAttribute("id");
    expect(id).not.toBeNull();
    await expect(opener).toHaveAttribute("aria-controls", id ?? "");
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await openFloating(page);
    await expect(inner).toHaveAttribute("id", id ?? "");
    await expect(inner).toHaveAttribute("role", "dialog");
    await expect(opener).toHaveAttribute("aria-controls", id ?? "");
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "false");
  });

  test("the opener toggles on Enter and on Space", async ({ page }) => {
    const { opener, inner } = shell(page);
    await opener.focus();
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "false");
    await expect(inner).toBeHidden();
    await page.keyboard.press("Space");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await expect(inner).toBeVisible();
  });
});

test.describe("T24 the resize close", () => {
  test("a resize close moves focus from a nav link to the opener", async ({ page }) => {
    await shell(page).link.focus();
    await resize(page, { width: 767, height: 720 });
    await expect(shell(page).inner).toBeHidden();
    await expect(shell(page).opener).toBeFocused();
  });

  test("Tab and Shift+Tab reach no nav link after the resize close", async ({ page }) => {
    await shell(page).link.focus();
    await resize(page, { width: 767, height: 720 });
    expect(await travelReachesSidebar(page, "Tab")).toBe(false);
    await shell(page).opener.focus();
    expect(await travelReachesSidebar(page, "Shift+Tab")).toBe(false);
  });

  test("readers find the opener and no nav entry after the resize close", async ({ page }) => {
    await shell(page).link.focus();
    await resize(page, { width: 767, height: 720 });
    await expectClosedForReaders(page);
  });
});

test.describe("T25 the panel", () => {
  test("the open panel sits 8 px inset with 14 px corners and the inset shadow under a 48 px header", async ({ page }) => {
    const { panel, header } = shell(page);
    expect(await box(panel)).toEqual({ x: 288, y: 8, width: 824, height: 704 });
    expect((await box(header)).height).toBe(48);
    expect(await style(panel, "border-top-left-radius")).toBe("14px");
    expect(await style(panel, "border-bottom-right-radius")).toBe("14px");
    const shadow = await style(panel, "box-shadow");
    expect(shadow).toContain("rgba(0, 0, 0, 0.1) 0px 1px 3px 0px");
    expect(shadow).toContain("rgba(0, 0, 0, 0.1) 0px 1px 2px -1px");
  });

  test("the closed panel fills the window without corners or shadow", async ({ page }) => {
    await toggle(page);
    const { panel, header } = shell(page);
    expect(await box(panel)).toEqual({ x: 0, y: 0, ...wide });
    expect(await box(header)).toEqual({ x: 0, y: 0, width: 1120, height: 48 });
    expect(await style(panel, "border-top-left-radius")).toBe("0px");
    expect(await style(panel, "box-shadow")).not.toMatch(/rgba\(0, 0, 0, 0\.1\)/);
  });

  test("the opener, divider and title keep their order and move left together", async ({ page }) => {
    const { opener, divider, title } = shell(page);
    const places = async () => [(await box(opener)).x, (await box(divider)).x, (await box(title)).x];
    const open = await places();
    await toggle(page);
    const closed = await places();
    expect(open).toEqual([...open].sort((a, b) => a - b));
    expect(closed).toEqual([...closed].sort((a, b) => a - b));
    expect(open.map((x, index) => x - (closed[index] ?? 0))).toEqual([288, 288, 288]);
    expect(closed[0]).toBe(18);
  });

  test("a pointer drag on the edge resizes the sidebar between 208 and 384 px", async ({ page }) => {
    const { edge, inner, panel } = shell(page);
    const grip = await box(edge);
    const y = grip.y + grip.height / 2;
    await page.mouse.move(grip.x + grip.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(250, y, { steps: 4 });
    expect((await box(inner)).width).toBe(250);
    await page.mouse.move(60, y, { steps: 4 });
    expect((await box(inner)).width).toBe(208);
    expect((await box(panel)).x).toBe(208);
    await page.mouse.move(700, y, { steps: 4 });
    expect((await box(inner)).width).toBe(384);
    expect((await box(panel)).x).toBe(384);
    await page.mouse.up();
    await settle(page);
    expect((await box(panel)).x).toBe(384);
  });

  test("the edge shows no line at rest and a 2 px border-coloured line under the pointer", async ({ page }) => {
    const { edge, divider } = shell(page);
    await page.mouse.move(600, 400);
    expect(await style(edge, "background-color", "::after")).toBe("rgba(0, 0, 0, 0)");
    const grip = await box(edge);
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    expect(await style(edge, "background-color", "::after")).toBe(await style(divider, "background-color"));
    expect(await style(edge, "width", "::after")).toBe("2px");
  });

  test("a keyboard close during an edge drag leaves the cursor and the motion as before", async ({ page }) => {
    const { edge } = shell(page);
    const wrapper = page.locator('[data-slot="sidebar-wrapper"]');
    const grip = await box(edge);
    const y = grip.y + grip.height / 2;
    await page.mouse.move(grip.x + grip.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(300, y, { steps: 4 });
    await page.keyboard.press("ControlOrMeta+b");
    await page.mouse.up();
    await settle(page);
    await toggle(page);
    await page.mouse.move(600, 400);
    expect(await style(wrapper, "cursor")).toBe("auto");
    expect(await style(wrapper, "--sidebar-duration")).toBe("380ms");
    await toggle(page);
    expect(await style(wrapper, "--sidebar-duration")).toBe("320ms");
  });

  test("a sidebar dragged to 208 px still closes below 768 px", async ({ page }) => {
    const { edge, inner, panel } = shell(page);
    const grip = await box(edge);
    const y = grip.y + grip.height / 2;
    await page.mouse.move(grip.x + grip.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(100, y, { steps: 4 });
    await page.mouse.up();
    await resize(page, { width: 768, height: 720 });
    expect((await box(panel)).x).toBe(208);
    await resize(page, { width: 767, height: 720 });
    await expect(inner).toBeHidden();
    expect(await box(panel)).toEqual({ x: 0, y: 0, width: 767, height: 720 });
  });
});

test.describe("T26 the opener icon", () => {
  test("the opener draws lucide panel-left open and closed", async ({ page }) => {
    const drawn = () =>
      shell(page).opener.evaluate((opener) =>
        [...(opener.querySelector("svg")?.children ?? [])].map((child) => [
          child.tagName,
          Object.fromEntries(child.getAttributeNames().filter((name) => name !== "class").map((name) => [name, child.getAttribute(name)])),
        ]),
      );
    expect(await drawn()).toEqual(panelLeft);
    await toggle(page);
    expect(await drawn()).toEqual(panelLeft);
  });
});

type Frame = {
  readonly timings: readonly { readonly slot: string; readonly duration: number; readonly easings: readonly string[] }[];
  readonly padding: number;
  readonly width: number;
  readonly opacity: number;
  readonly shadow: string;
};

const sampleHalfway = (page: Page) =>
  page.evaluate(async (slots): Promise<Frame> => {
    document.querySelector<HTMLElement>('[data-slot="sidebar-trigger"]')?.click();
    await new Promise((done) => setTimeout(done, 0));
    const animations = document.getAnimations().filter((animation) => {
      const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
      return target instanceof HTMLElement && slots.includes(target.dataset["slot"] ?? "");
    });
    const timings = animations.map((animation) => {
      const effect = animation.effect as KeyframeEffect;
      const duration = Number(effect.getTiming().duration);
      animation.pause();
      animation.currentTime = duration / 2;
      return {
        slot: (effect.target as HTMLElement).dataset["slot"] ?? "",
        duration,
        easings: [String(effect.getTiming().easing), ...effect.getKeyframes().map((frame) => String(frame.easing))],
      };
    });
    const read = (slot: string) => getComputedStyle(document.querySelector(`[data-slot="${slot}"]`) ?? document.body);
    return {
      timings,
      padding: parseFloat(read("sidebar-inset").paddingTop),
      width: document.querySelector('[data-slot="sidebar-panel"]')?.getBoundingClientRect().width ?? 0,
      opacity: parseFloat(read("sidebar-inner").opacity),
      shadow: read("sidebar-panel").boxShadow,
    };
  }, shellSlots);

const firstFrame = (page: Page) =>
  page.evaluate(async (slots) => {
    document.querySelector<HTMLElement>('[data-slot="sidebar-trigger"]')?.click();
    await new Promise((done) => requestAnimationFrame(done));
    const read = (slot: string) => getComputedStyle(document.querySelector(`[data-slot="${slot}"]`) ?? document.body);
    return {
      running: document.getAnimations().filter((animation) => {
        const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
        return target instanceof HTMLElement && slots.includes(target.dataset["slot"] ?? "");
      }).length,
      padding: parseFloat(read("sidebar-inset").paddingTop),
      width: document.querySelector('[data-slot="sidebar-panel"]')?.getBoundingClientRect().width ?? 0,
      opacity: parseFloat(read("sidebar-inner").opacity),
      radius: read("sidebar-panel").borderTopLeftRadius,
    };
  }, shellSlots);

const shellRunning = (page: Page) =>
  page.evaluate(
    (slots) =>
      document.getAnimations().filter((animation) => {
        const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
        return target instanceof HTMLElement && slots.includes(target.dataset["slot"] ?? "");
      }).length,
    shellSlots,
  );

const expectBetween = (value: number, from: number, to: number) => {
  expect(value).toBeGreaterThan(Math.min(from, to));
  expect(value).toBeLessThan(Math.max(from, to));
};

const expectMotion = (frame: Frame, duration: number) => {
  expect(new Set(frame.timings.map(({ slot }) => slot))).toEqual(new Set(["sidebar", "sidebar-inner", "sidebar-inset", "sidebar-panel"]));
  for (const timing of frame.timings) {
    expect(timing.duration).toBe(duration);
    expect(timing.easings).toContain(curve);
  }
};

test.describe("T27 the motion", () => {
  test("the close runs 320 ms on the design curve through intermediate padding, extent, opacity and shadow", async ({ page }) => {
    const openShadow = await style(shell(page).panel, "box-shadow");
    const frame = await sampleHalfway(page);
    expectMotion(frame, 320);
    expectBetween(frame.padding, 8, 0);
    expectBetween(frame.width, 824, 1120);
    expectBetween(frame.opacity, 1, 0);
    expect(frame.shadow).not.toBe(openShadow);
    await page.evaluate(() => document.getAnimations().forEach((animation) => animation.finish()));
    expect(frame.shadow).not.toBe(await style(shell(page).panel, "box-shadow"));
  });

  test("the open runs 380 ms on the design curve through intermediate padding, extent, opacity and shadow", async ({ page }) => {
    const openShadow = await style(shell(page).panel, "box-shadow");
    await toggle(page);
    const closedShadow = await style(shell(page).panel, "box-shadow");
    const frame = await sampleHalfway(page);
    expectMotion(frame, 380);
    expectBetween(frame.padding, 0, 8);
    expectBetween(frame.width, 1120, 824);
    expectBetween(frame.opacity, 0, 1);
    expect(frame.shadow).not.toBe(openShadow);
    expect(frame.shadow).not.toBe(closedShadow);
  });

  test("under reduced motion the sidebar closes and opens in one step", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await firstFrame(page)).toEqual({ running: 0, padding: 0, width: 1120, opacity: 0, radius: "0px" });
    expect(await firstFrame(page)).toEqual({ running: 0, padding: 8, width: 824, opacity: 1, radius: "14px" });
  });

  test("no shell animation runs at rest after a toggle in either motion mode", async ({ page }) => {
    await shell(page).opener.click();
    await page.waitForTimeout(1000);
    expect(await shellRunning(page)).toBe(0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await shell(page).opener.click();
    await page.waitForTimeout(1000);
    expect(await shellRunning(page)).toBe(0);
  });
});
