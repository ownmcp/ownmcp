import { expect, running, test } from "../fixture.ts";
import { painted } from "./painted.ts";

test("a picture of the app passes, and an empty one ends with an error", async ({ page }) => {
  await running(page);
  await expect(painted(page, await page.screenshot())).resolves.toBeInstanceOf(Buffer);
  await page.addStyleTag({ content: "html { opacity: 0 }" });
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(painted(page, await page.screenshot())).rejects.toThrow("The picture is empty");
});
