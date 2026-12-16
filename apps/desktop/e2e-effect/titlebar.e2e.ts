import { expect, test } from "./fixture.ts";

test("away from macOS the shell draws no window button slot, top bar or drag region", async ({ page }) => {
  await expect(page.locator('[data-slot="sidebar-window-controls"]')).toHaveCount(0);
  await expect(page.locator('[data-slot="sidebar-titlebar"]')).toHaveCount(0);
  await expect(page.locator("[data-tauri-drag-region]")).toHaveCount(0);
});
