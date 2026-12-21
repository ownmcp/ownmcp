import type { Page } from "@playwright/test";
import { expect, test } from "./fixture.ts";

test.beforeEach(async ({ page }) => {
  await page.goto("/scene.html");
  await expect(page.locator('[data-test="german"]')).toBeVisible();
});

const fonts = (page: Page) => page.evaluate(() => window.__OWNMCP_GATE__.run("fonts"));

test("the bundled Geist face loads and paints the ordinary labels", async ({ page }) => {
  expect(await fonts(page)).toMatchObject({
    faces: ["loaded"],
    labels: [
      { text: "alex-morgan", painted: "Geist" },
      { text: "Read only", painted: "Geist" },
      { text: "Allowed", painted: "Geist" },
      { text: "Größe ändern, Schließen", painted: "Geist" },
    ],
  });
});

test("Cyrillic, Greek and CJK text gets a glyph from the fallback fonts", async ({ page }) => {
  expect(await fonts(page)).toMatchObject({ reference: expect.stringMatching(/^U\+/), missing: [] });
});
