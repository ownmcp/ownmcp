import type { Locator, Page } from "@playwright/test";
import { fadesOut } from "./fading.ts";
import { expect, settle, test } from "./fixture.ts";

test.beforeEach(async ({ page }) => {
  await page.goto("/scene.html");
  await expect(page.getByRole("checkbox", { name: "Checked" })).toBeVisible();
  await settle(page);
});

const stroke = (page: Page, selector: string) =>
  page.locator(selector).evaluate((path) => {
    const box = path.getBoundingClientRect();
    const chain: Element[] = [];
    for (let node: Element | null = path; node !== null; node = node.parentElement) chain.push(node);
    const shown = chain.every((node) => {
      const style = getComputedStyle(node);
      return Number(style.opacity) > 0 && style.visibility !== "hidden" && style.display !== "none";
    });
    const style = getComputedStyle(path);
    const pixel = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (pixel === null) return { offset: style.strokeDashoffset, painted: false };
    pixel.fillStyle = style.stroke;
    pixel.fillRect(0, 0, 1, 1);
    const opaque = (pixel.getImageData(0, 0, 1, 1).data[3] ?? 0) > 0;
    const stroked = style.stroke !== "none" && opaque && Number.parseFloat(style.strokeWidth) > 0 && Number(style.strokeOpacity) > 0;
    return { offset: style.strokeDashoffset, painted: shown && stroked && (box.width > 0 || box.height > 0) };
  });

test("a checked checkbox shows its tick and a mixed one its minus", async ({ page }) => {
  expect(await stroke(page, "#checked .t-check-tick path")).toEqual({ offset: "0px", painted: true });
  expect(await stroke(page, "#toggle .t-check-tick path")).not.toEqual({ offset: "0px", painted: true });
  await expect(page.locator("#mixed")).toHaveAttribute("aria-checked", "mixed");
  expect(await stroke(page, "#mixed [data-slot=checkbox-indicator] svg:not(.t-check-tick) path")).toEqual({ offset: "0px", painted: true });
  expect(await stroke(page, "#mixed .t-check-tick path")).not.toEqual({ offset: "0px", painted: true });
});

test("Space toggles a focused checkbox", async ({ page }) => {
  const toggle = page.getByRole("checkbox", { name: "Toggle" });
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await settle(page);
  expect(await stroke(page, "#toggle .t-check-tick path")).toEqual({ offset: "0px", painted: true });
});

test("the select opens by keyboard, picks, closes on Escape and returns focus", async ({ page }) => {
  const trigger = page.locator("#writes");
  await expect(trigger).toHaveText("Allowed");
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeHidden();
  await expect(trigger).toHaveText("Not allowed");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveText("Not allowed");
});

test("a second select picks by keyboard next to the first", async ({ page }) => {
  const reads = page.locator("#differs");
  await reads.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeVisible();
  expect(await reads.evaluate((element) => document.querySelectorAll(`#${CSS.escape(element.getAttribute("aria-controls") ?? "")}`).length)).toBe(1);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeHidden();
  await expect(reads).toHaveText(/^(Allowed|Not allowed)$/);
  await expect(reads).toBeFocused();
  await expect(page.locator("#writes")).toHaveText("Allowed");
});

test("a select without a value shows its placeholder", async ({ page }) => {
  await expect(page.locator("#differs")).toHaveText("Differs");
  await expect(page.locator("#differs")).toHaveAttribute("data-placeholder", "");
});

test("the menu opens by keyboard, picks, closes on Escape and returns focus", async ({ page }) => {
  const trigger = page.locator("#level");
  await expect(trigger).toHaveText("Read only");
  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(trigger).toHaveText("Read and write");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(trigger).toBeFocused();
});

for (const [name, trigger, slots] of [
  ["menu", "#level", ["dropdown-menu-content"]],
  ["select", "#writes", ["select-content"]],
  ["dialog", "#discard", ["dialog-overlay", "dialog-content"]],
] as const)
  test(`a ${name} that fades out does not come back, also the second time`, async ({ page }) => {
    const parts = page.locator(slots.map((slot) => `[data-slot=${slot}]`).join(",")).filter({ visible: true });
    for (const _ of ["first", "second"]) {
      await page.locator(trigger).click();
      await fadesOut(page, parts, slots.length, () => page.keyboard.press("Escape"));
    }
  });

test("an overflowing row shows a scrollbar and the fade at its hidden edge, a short row neither", async ({ page }) => {
  const fades = (section: string) =>
    page.locator(`[data-test=${section}] [data-slot=scroll-area]`).evaluate((root) => ({
      start: getComputedStyle(root, "::before").display !== "none",
      end: getComputedStyle(root, "::after").display !== "none",
      scrollbar: root.querySelector("[data-slot=scroll-area-scrollbar]") !== null,
    }));
  expect(await fades("chips")).toEqual({ start: false, end: true, scrollbar: true });
  expect(await fades("short")).toEqual({ start: false, end: false, scrollbar: false });
  await page.locator("[data-test=chip]").last().focus();
  await expect.poll(() => fades("chips")).toEqual({ start: true, end: false, scrollbar: true });
  await settle(page);
});

test("a caller's class and style replace the Button and Sidebar recipe values", async ({ page }) => {
  const report = await page.evaluate(() => window.__OWNMCP_GATE__.run("overrides"));
  expect(report).toMatchObject({
    tokens: { property: expect.stringContaining("background-color") },
    still: { property: "none", duration: "0s" },
    tinted: { background: "rgb(18, 52, 86)" },
    sidebar: { property: "left, right, width, opacity, translate, visibility", width: "317px", duration: "0.5s", timing: "linear" },
  });
  expect(report["recipe"]).toEqual(report["tokens"]);
});

test.describe("the dialog", () => {
  const view = (page: Page) => {
    const dialog = page.getByRole("dialog", { name: "Discard this draft?" });
    return {
      trigger: page.locator("#discard"),
      dialog,
      discard: dialog.getByRole("button", { name: "Discard", exact: true }),
      discarded: page.locator("#discarded"),
    };
  };

  for (const [name, open] of [
    ["Enter", (trigger: Locator) => trigger.press("Enter")],
    ["Space", (trigger: Locator) => trigger.press("Space")],
    ["a click", (trigger: Locator) => trigger.click()],
  ] as const) {
    test(`opened by ${name} has the focus itself, and Enter and Space press none of its buttons`, async ({ page }) => {
      const { trigger, dialog, discarded } = view(page);
      await open(trigger);
      await expect(dialog).toBeFocused();
      await expect(dialog).toHaveAccessibleDescription("Your text is lost.");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Space");
      await settle(page);
      await expect(dialog).toBeFocused();
      await expect(discarded).toHaveText("0 discarded");
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("button", { name: "Keep editing" })).toBeFocused();
    });
  }

  for (const [name, leave] of [
    ["Escape", (page: Page) => page.keyboard.press("Escape")],
    ["its way back", (page: Page) => page.getByRole("button", { name: "Keep editing" }).click()],
    ["its cross", (page: Page) => page.getByRole("button", { name: "Close" }).click()],
    ["a click beside it", (page: Page) => page.mouse.click(5, 5)],
  ] as const) {
    test(`${name} closes it, does nothing else and gives the focus back`, async ({ page }) => {
      const { trigger, dialog, discarded } = view(page);
      await trigger.press("Enter");
      await expect(dialog).toBeFocused();
      await leave(page);
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await expect(discarded).toHaveText("0 discarded");
    });
  }

  for (const [window, width] of [
    [1120, 384],
    [600, 384],
    [390, 358],
  ] as const) {
    test(`in a window of ${window} px it is ${width} px wide with its buttons in one row`, async ({ page }) => {
      await page.setViewportSize({ width: window, height: 720 });
      const { trigger, dialog, discard } = view(page);
      await trigger.press("Enter");
      await settle(page);
      const [frame, back, main] = await Promise.all([dialog, dialog.getByRole("button", { name: "Keep editing" }), discard].map((part) => part.boundingBox()));
      expect(frame).toMatchObject({ x: (window - width) / 2, width });
      expect(back?.y).toBe(main?.y);
    });
  }

  test("its main button works once and gives the focus back", async ({ page }) => {
    const { trigger, dialog, discard, discarded } = view(page);
    await trigger.press("Enter");
    await discard.dblclick();
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(discarded).toHaveText("1 discarded");
  });

  test("the second half of a double click that closed it presses nothing on the page below", async ({ page }) => {
    const { trigger, dialog, discard } = view(page);
    await trigger.press("Enter");
    await page.evaluate(() => {
      const below = document.createElement("button");
      below.id = "below";
      below.textContent = "0";
      below.style.cssText = "position:fixed;inset:0";
      below.addEventListener("click", () => void (below.textContent = String(Number(below.textContent) + 1)));
      document.body.append(below);
    });
    const box = await discard.boundingBox();
    if (box === null) throw new Error("The button has no box.");
    const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
    await page.mouse.click(...at);
    await expect(dialog).toHaveCount(0);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await expect(trigger).toBeFocused();
    await expect(page.locator("#below")).toHaveText("0");
    await page.mouse.click(...at);
    await expect(page.locator("#below")).toHaveText("1");
  });

  test("the second half of a double click that opened it leaves it open", async ({ page }) => {
    const { trigger, dialog, discarded } = view(page);
    const box = await trigger.boundingBox();
    if (box === null) throw new Error("The button has no box.");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(dialog).toBeFocused();
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await settle(page);
    await expect(dialog).toBeVisible();
    await expect(discarded).toHaveText("0 discarded");
    await page.mouse.click(5, 5);
    await expect(dialog).toHaveCount(0);
  });
});
