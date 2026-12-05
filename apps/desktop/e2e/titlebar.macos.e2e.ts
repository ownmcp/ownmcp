import type { Locator, Page } from "@playwright/test";
import { expect, settle, test } from "./fixture.ts";

const frames = [17, 40, 63].map((x) => ({ x, y: 17, width: 14, height: 14 }));
const union = { x: 17, y: 17, width: 60, height: 14 };
const controls = ["button", "a[href]", "input", "select", "textarea", "[contenteditable]", ...["button", "link", "switch", "checkbox", "menuitem", "tab"].map((role) => `[role="${role}"]`), '[tabindex]:not([tabindex="-1"])'];

type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

const shell = (page: Page) => ({
  opener: page.getByRole("button", { name: "Sidebar" }),
  inner: page.locator('[data-slot="sidebar-inner"]'),
  titlebar: page.locator('[data-slot="sidebar-titlebar"]'),
  slot: page.locator('[data-slot="sidebar-window-controls"]'),
  header: page.locator('[data-slot="sidebar-panel"] header'),
  divider: page.locator('[data-slot="sidebar-panel"] header [data-slot="separator"]'),
  title: page.locator('[data-slot="sidebar-panel"] header span'),
  edge: page.locator('[data-slot="sidebar-edge"]'),
});

const box = async (locator: Locator) => {
  const found = await locator.boundingBox();
  if (found === null) throw new Error("The element has no box.");
  return found;
};

const toggle = async (page: Page) => {
  await shell(page).opener.click();
  await settle(page);
};

const narrow = async (page: Page) => {
  await page.setViewportSize({ width: 720, height: 720 });
  await settle(page);
};

const meets = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const headerControls = (page: Page) =>
  page.evaluate((selectors) => {
    const header = document.querySelector('[data-slot="sidebar-panel"] header');
    const found = new Set(selectors.flatMap((selector) => [...(header?.querySelectorAll<HTMLElement>(selector) ?? [])]));
    return [...found]
      .filter((element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden")
      .map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { opener: element.dataset["sidebar"] === "trigger", x, y, width, height };
      });
  }, controls);

const dragsAt = (page: Page, x: number, y: number) =>
  page.evaluate(
    ([px, py]) => {
      const target = document.elementFromPoint(px, py);
      if (!(target instanceof HTMLElement)) return { slot: null, drags: false };
      return { slot: target.dataset["slot"] ?? target.tagName.toLowerCase(), drags: target.getAttribute("data-tauri-drag-region") === "" };
    },
    [x, y] as const,
  );

const underButtons = (page: Page) =>
  page.evaluate(
    ([boxes, selector]) =>
      boxes.map(({ x, y, width, height }) => {
        const target = document.elementFromPoint(x + width / 2, y + height / 2);
        return target === null || target.closest(selector) === null;
      }),
    [frames, controls.join(", ")] as const,
  );

test.describe("T17 and T18 the macOS header", () => {
  test("closed, the opener, divider and title sit right of a 67 px slot for the window buttons", async ({ page }) => {
    await toggle(page);
    const { opener, slot, divider, title } = shell(page);
    expect(await box(slot)).toEqual({ x: 17, y: 0, width: 67, height: 48 });
    expect(await box(opener)).toEqual({ x: 92, y: 10, width: 28, height: 28 });
    expect((await box(divider)).x).toBe(128);
    expect((await box(title)).x).toBe(137);
  });

  test("open, the header starts 18 px right of the sidebar at its current width", async ({ page }) => {
    const { opener, inner, edge, slot } = shell(page);
    expect((await box(opener)).x).toBe((await box(inner)).width + 18);
    expect((await box(slot)).width).toBe(0);
    const grip = await box(edge);
    await page.mouse.move(grip.x + grip.width / 2, grip.y + 200);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 - 60, grip.y + 200, { steps: 6 });
    await page.mouse.up();
    await settle(page);
    const width = (await box(inner)).width;
    expect(width).toBe(228);
    expect((await box(opener)).x).toBe(width + 18);
  });

  test("the sidebar's 40 px top bar is a blank drag region the pointer hits directly", async ({ page }) => {
    const { titlebar } = shell(page);
    expect(await box(titlebar)).toEqual({ x: 0, y: 0, width: 288, height: 40 });
    expect(await dragsAt(page, 150, 20)).toEqual({ slot: "sidebar-titlebar", drags: true });
    await narrow(page);
    await toggle(page);
    expect(await box(titlebar)).toEqual({ x: 9, y: 9, width: 286, height: 40 });
    expect(await dragsAt(page, 150, 28)).toEqual({ slot: "sidebar-titlebar", drags: true });
  });

  test("the header's empty area is a drag region open and closed, and the opener is not", async ({ page }) => {
    const { header, opener } = shell(page);
    const open = await box(header);
    expect(await dragsAt(page, open.x + open.width - 12, open.y + 24)).toEqual({ slot: "header", drags: true });
    await toggle(page);
    expect(await dragsAt(page, 1120 - 12, 24)).toEqual({ slot: "header", drags: true });
    const place = await box(opener);
    expect(await dragsAt(page, place.x + 14, place.y + 14)).toMatchObject({ drags: false });
    expect(await opener.evaluate((element) => element.closest("[data-tauri-drag-region]") === element)).toBe(false);
  });

  test("no control lies under the window buttons open, closed or floating", async ({ page }) => {
    expect(await underButtons(page)).toEqual([true, true, true]);
    await toggle(page);
    expect(await underButtons(page)).toEqual([true, true, true]);
    await narrow(page);
    await toggle(page);
    expect(await underButtons(page)).toEqual([true, true, true]);
  });

  test("at 720 px with the sidebar closed every header control clears the window buttons", async ({ page }) => {
    await narrow(page);
    const found = await headerControls(page);
    expect(found.length).toBeGreaterThan(0);
    expect(found.some((control) => control.opener)).toBe(true);
    expect(found.filter((control) => meets(control, union))).toEqual([]);
  });

  test("at 720 px the opener opens the sidebar from the keyboard", async ({ page }) => {
    await narrow(page);
    const { opener, inner } = shell(page);
    await opener.focus();
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await expect(inner).toBeVisible();
  });
});
