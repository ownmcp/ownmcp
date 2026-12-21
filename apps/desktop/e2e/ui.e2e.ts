import { expect, settle, test } from "./fixture.ts";

test.beforeEach(async ({ page }) => {
  await page.goto("/scene.html");
  await expect(page.getByRole("checkbox", { name: "Checked" })).toBeVisible();
  await settle(page);
});

const stroke = (page: import("@playwright/test").Page, selector: string) =>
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

test("Escape closes the dialog and returns focus to its trigger", async ({ page }) => {
  const trigger = page.locator("#rename");
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Rename account" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Account name" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(trigger).toBeFocused();
});
