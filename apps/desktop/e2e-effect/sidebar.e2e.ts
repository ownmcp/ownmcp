import type { Locator, Page } from "@playwright/test";
import { expect, settle, test } from "./fixture.ts";

const wide = { width: 1120, height: 720 };
const narrow = { width: 600, height: 720 };
const panelLeft = [
  ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
  ["path", { d: "M9 3v18" }],
];
const curve = "cubic-bezier(0.23, 1, 0.32, 1)";

const shell = (page: Page) => ({
  opener: page.getByRole("button", { name: "Sidebar" }),
  sidebar: page.locator('[data-slot="sidebar"]'),
  container: page.locator('[data-slot="sidebar-container"]'),
  controlled: page.locator("#sidebar"),
  link: page.locator('nav[aria-label="Sections"] a').first(),
  inset: page.locator('[data-slot="sidebar-inset"]'),
  panel: page.locator('[data-slot="sidebar-panel"]'),
  header: page.locator('[data-slot="sidebar-panel"] header'),
  divider: page.locator('[data-slot="sidebar-panel"] header [data-slot="separator"]'),
  title: page.locator('[data-slot="sidebar-panel"] header h1'),
});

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

const shellAnimations = (page: Page) =>
  page.evaluate(
    () =>
      document.getAnimations().filter((animation) => {
        const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
        return target instanceof HTMLElement && ["sidebar-container", "sidebar-gap", "sidebar-inset", "sidebar"].includes(target.dataset["slot"] ?? "");
      }).length,
  );

const style = (locator: Locator, property: string) => locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

const focusInsideSidebar = (page: Page) => page.evaluate(() => document.activeElement?.closest('[data-slot="sidebar"]') != null);

const travelReachesSidebar = async (page: Page, key: "Tab" | "Shift+Tab") => {
  const reached: boolean[] = [];
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press(key);
    reached.push(await focusInsideSidebar(page));
  }
  return reached.some(Boolean);
};

const travelReachesInset = async (page: Page) => {
  const reached: boolean[] = [];
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press("Tab");
    reached.push(await page.evaluate(() => document.activeElement?.closest('[data-slot="sidebar-inset"]') != null));
  }
  return reached.some(Boolean);
};

const expectClosedForReaders = async (page: Page) => {
  const { opener } = shell(page);
  expect(await page.locator("nav a").evaluateAll((links) => links.filter((link) => link.closest("[inert]") === null && link.checkVisibility({ visibilityProperty: true })).length)).toBe(0);
  await expect(opener).toHaveAccessibleName("Sidebar");
  await expect(opener).toHaveAttribute("aria-expanded", "false");
  await expect(opener).toHaveAttribute("aria-controls", "sidebar");
};

const openFloating = async (page: Page) => {
  await resize(page, narrow);
  await toggle(page);
  await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeVisible();
};

test.describe("the design width", () => {
  test("768 px keeps the docked sidebar and 767 px closes it", async ({ page }) => {
    const { sidebar, panel, header } = shell(page);
    await resize(page, { width: 768, height: 720 });
    await expect(sidebar).toHaveAttribute("data-mode", "docked");
    expect(await box(sidebar)).toMatchObject({ x: 0, width: 256 });
    expect(await box(panel)).toEqual({ x: 256, y: 8, width: 504, height: 704 });
    await resize(page, { width: 767, height: 720 });
    await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeHidden();
    await expect(sidebar).toHaveAttribute("data-mode", "floating");
    expect(await box(panel)).toEqual({ x: 0, y: 0, width: 767, height: 720 });
    expect(await box(header)).toEqual({ x: 0, y: 0, width: 767, height: 48 });
  });

  test("a sidebar open before the window narrows is open again at 1120 px", async ({ page }) => {
    await resize(page, narrow);
    await resize(page, wide);
    await expect(shell(page).opener).toHaveAttribute("aria-expanded", "true");
    expect((await box(shell(page).panel)).x).toBe(256);
  });

  test("a sidebar closed before the window narrows stays closed after a floating open", async ({ page }) => {
    await toggle(page);
    await openFloating(page);
    await page.keyboard.press("Escape");
    await settle(page);
    await resize(page, wide);
    await expect(shell(page).opener).toHaveAttribute("aria-expanded", "false");
    expect(await box(shell(page).panel)).toEqual({ x: 8, y: 8, width: 1104, height: 704 });
  });

  test("below 768 px the open sidebar floats at the window's left edge over a backdrop", async ({ page }) => {
    await openFloating(page);
    expect(await box(shell(page).controlled)).toEqual({ x: 0, y: 0, width: 288, height: 720 });
    expect(await box(shell(page).panel)).toEqual({ x: 0, y: 0, ...narrow });
  });

  test("a click aimed at the page behind the floating sidebar reaches nothing", async ({ page }) => {
    await openFloating(page);
    await shell(page).panel.evaluate((panel) => panel.addEventListener("click", () => panel.setAttribute("data-hit", "")));
    await page.mouse.click(520, 300);
    await expect(shell(page).panel).not.toHaveAttribute("data-hit");
  });

  test("a Tab aimed at the page behind the floating sidebar reaches nothing", async ({ page }) => {
    await openFloating(page);
    expect(await travelReachesInset(page)).toBe(false);
  });

  test("a click on the backdrop closes the floating sidebar and returns focus to the opener", async ({ page }) => {
    await openFloating(page);
    await page.mouse.click(520, 300);
    await settle(page);
    await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeHidden();
    await expect(shell(page).opener).toBeFocused();
  });

  for (const [way, close] of [
    ["Escape", (page: Page) => page.keyboard.press("Escape")],
    ["a backdrop click", (page: Page) => page.mouse.click(520, 300)],
  ] as const) {
    test(`${way} after a click on the empty floating sidebar returns focus to the opener`, async ({ page }) => {
      await openFloating(page);
      const area = await box(shell(page).controlled);
      await page.mouse.click(area.x + area.width / 2, area.y + area.height - 24);
      await close(page);
      await settle(page);
      await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeHidden();
      await expect(shell(page).opener).toBeFocused();
    });
  }
});

test.describe("the manual close", () => {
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
    const { opener, controlled } = shell(page);
    await expect(controlled).toHaveAttribute("data-slot", "sidebar-inner");
    await expect(opener).toHaveAttribute("aria-controls", "sidebar");
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await openFloating(page);
    await expect(controlled).toHaveAttribute("role", "dialog");
    await expect(opener).toHaveAttribute("aria-controls", "sidebar");
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "false");
  });

  test("the opener toggles on Enter and on Space", async ({ page }) => {
    const { opener, sidebar } = shell(page);
    await opener.focus();
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "false");
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");
    await page.keyboard.press("Space");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await expect(sidebar).toHaveAttribute("data-state", "expanded");
  });
});

test.describe("the resize close", () => {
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

test.describe("the panel", () => {
  test("the open panel sits 8 px inset with 14 px corners and the inset shadow under a 48 px header", async ({ page }) => {
    const { panel, inset, header } = shell(page);
    expect(await box(panel)).toEqual({ x: 256, y: 8, width: 856, height: 704 });
    expect((await box(header)).height).toBe(48);
    expect(await style(inset, "border-top-left-radius")).toBe("14px");
    expect(await style(inset, "border-bottom-right-radius")).toBe("14px");
    const shadow = await style(inset, "box-shadow");
    expect(shadow).toContain("rgba(0, 0, 0, 0.1) 0px 1px 3px 0px");
    expect(shadow).toContain("rgba(0, 0, 0, 0.1) 0px 1px 2px -1px");
  });

  test("the closed panel keeps its 8 px inset on every side", async ({ page }) => {
    await toggle(page);
    const { panel, header } = shell(page);
    expect(await box(panel)).toEqual({ x: 8, y: 8, width: 1104, height: 704 });
    expect(await box(header)).toEqual({ x: 8, y: 8, width: 1104, height: 48 });
  });

  test("the opener, divider and title keep their order and move left together", async ({ page }) => {
    const { opener, divider, title } = shell(page);
    const places = async () => [(await box(opener)).x, (await box(divider)).x, (await box(title)).x];
    const open = await places();
    await toggle(page);
    const closed = await places();
    expect(open).toEqual([...open].sort((a, b) => a - b));
    expect(closed).toEqual([...closed].sort((a, b) => a - b));
    expect(open.map((x, index) => x - (closed[index] ?? 0))).toEqual([248, 248, 248]);
    expect(closed[0]).toBe(26);
  });

  test("the sidebar has no drag edge", async ({ page }) => {
    await expect(page.locator('[data-slot="sidebar-edge"], [data-slot="sidebar-rail"]')).toHaveCount(0);
  });
});

test.describe("the opener icon", () => {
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

test.describe("the motion", () => {
  test("the sidebar moves for 200 ms on the starter's sidebar curve", async ({ page }) => {
    const { container } = shell(page);
    expect(await style(container, "transition-duration")).toBe("0.2s");
    expect(await style(container, "transition-timing-function")).toBe(curve);
    expect(await style(page.locator('[data-slot="sidebar-gap"]'), "transition-timing-function")).toBe(curve);
  });

  test("under reduced motion the sidebar closes and opens in one step", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const slot of ["sidebar-container", "sidebar-gap"]) expect(await style(page.locator(`[data-slot="${slot}"]`), "transition-property")).toBe("none");
    await shell(page).opener.click();
    expect(await shellAnimations(page)).toBe(0);
  });

  test("no shell animation runs at rest after a toggle in either motion mode", async ({ page }) => {
    await toggle(page);
    await toggle(page);
    expect(await shellAnimations(page)).toBe(0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await toggle(page);
    expect(await shellAnimations(page)).toBe(0);
  });
});
