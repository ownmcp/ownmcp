import type { Locator, Page } from "@playwright/test";
import { expect, resize, settle, test } from "./fixture.ts";

const frames = [17, 40, 63].map((x) => ({ x, y: 17, width: 14, height: 14 }));
const union = { x: 17, y: 17, width: 60, height: 14 };
const controls = ["button", "a[href]", "input", "select", "textarea", "[contenteditable]", ...["button", "link", "switch", "checkbox", "menuitem", "tab"].map((role) => `[role="${role}"]`), '[tabindex]:not([tabindex="-1"])'];

type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

const shell = (page: Page) => ({
  opener: page.getByRole("button", { name: "Sidebar" }),
  sidebar: page.locator('[data-slot="sidebar"]'),
  titlebar: page.locator('[data-slot="sidebar-titlebar"]'),
  slot: page.locator('[data-slot="sidebar-window-controls"]'),
  header: page.locator('[data-slot="sidebar-panel"] header'),
  divider: page.locator('[data-slot="sidebar-panel"] header [data-slot="separator"]'),
  title: page.locator('[data-slot="sidebar-panel"] header h1'),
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
  await page.setViewportSize({ width: 600, height: 720 });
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

test.describe("the macOS header", () => {
  test("closed, a slot covers the window buttons, and the opener, divider and title follow it in order", async ({ page }) => {
    await toggle(page);
    const { opener, slot, divider, title } = shell(page);
    const room = await box(slot);
    expect(room.x).toBeLessThanOrEqual(union.x + 1);
    expect(room.x + room.width).toBeGreaterThanOrEqual(union.x + union.width);
    const places = [room.x + room.width, (await box(opener)).x, (await box(divider)).x, (await box(title)).x];
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  test("open, the header starts 18 px right of the sidebar", async ({ page }) => {
    const { opener, sidebar, slot } = shell(page);
    expect((await box(opener)).x).toBe((await box(sidebar)).width + 18);
    expect((await box(slot)).width).toBe(0);
  });

  test("a window that crosses 768 px moves the panel and the opener in one frame, both ways", async ({ page }) => {
    await resize(page, { width: 768, height: 720 });
    const drawn = await page.evaluateHandle(() => {
      const places: string[] = [];
      const beat = document.body.appendChild(document.createElement("div"));
      beat.style.cssText = "position: fixed; visibility: hidden";
      new ResizeObserver(() => {
        const boxes = ['[data-slot="sidebar-panel"]', '[data-sidebar="trigger"]'].map((part) => document.querySelector(part)?.getBoundingClientRect());
        const place = boxes.map((box) => `${box?.x} ${box?.y}`).join(", ");
        if (places.at(-1) !== place) places.push(place);
      }).observe(beat);
      const next = () => {
        beat.style.width = beat.style.width === "1px" ? "2px" : "1px";
        requestAnimationFrame(next);
      };
      requestAnimationFrame(next);
      return places;
    });
    for (const [width, mode] of [[767, "floating"], [768, "docked"]] as const) {
      await settle(page);
      await page.setViewportSize({ width, height: 720 });
      await expect(shell(page).sidebar).toHaveAttribute("data-mode", mode);
    }
    await settle(page);
    expect(await drawn.jsonValue()).toEqual(["288 8, 306 16", "0 0, 88 8", "288 8, 306 16"]);
  });

  test("the sidebar's top bar is a blank drag region the pointer hits directly, docked and floating", async ({ page }) => {
    for (const [x, y] of [[150, 20], [150, 2], [2, 20]] as const) expect(await dragsAt(page, x, y)).toEqual({ slot: "sidebar-titlebar", drags: true });
    await narrow(page);
    await toggle(page);
    expect(await dragsAt(page, 150, 20)).toEqual({ slot: "sidebar-titlebar", drags: true });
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

  test("at 600 px with the sidebar closed every header control clears the window buttons", async ({ page }) => {
    await narrow(page);
    const found = await headerControls(page);
    expect(found.length).toBeGreaterThan(0);
    expect(found.some((control) => control.opener)).toBe(true);
    expect(found.filter((control) => meets(control, union))).toEqual([]);
  });

  test("at 600 px the opener opens the sidebar from the keyboard", async ({ page }) => {
    await narrow(page);
    const { opener } = shell(page);
    await opener.focus();
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeVisible();
  });
});
