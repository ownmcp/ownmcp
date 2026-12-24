import { expect, test } from "../fixture.ts";

test.use({ chrome: "silent check" });

test.skip(process.platform !== "linux", "The run opens windows of Chrome on a virtual screen.");

test.setTimeout(300_000);

test("the row of a sign-in whose check gets no answer from Chrome changes without a click, and a new sign-in connects", async ({ page, engine }) => {
  const dialog = page.getByRole("dialog");
  const row = page.locator("[data-location]").getByRole("listitem");
  const badge = row.locator("[data-slot=badge]");
  const press = (name: string) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true }).click();
  const opens = () => expect(dialog).toHaveAccessibleName("Finish signing in to Fixture site", { timeout: 60_000 });
  await page.goto("/accounts");
  await page.getByRole("button", { name: "Add account", exact: true }).click();
  await press("Connect");
  await opens();
  await page.keyboard.press("Escape");
  await expect(badge).toHaveText("Signing in");
  const closing = Date.now();
  await engine.signsIn("a");
  const seen: Array<readonly [seconds: number, text: string]> = [];
  await expect
    .poll(
      async () => {
        const text = (await row.innerText()).replaceAll(/\s+/g, " ");
        if (seen.at(-1)?.[1] !== text) seen.push([Math.round((Date.now() - closing) / 100) / 10, text]);
        return (await badge.innerText()) !== "Signing in";
      },
      { timeout: 150_000, intervals: [250] },
    )
    .toBe(true);
  console.log(`MEASURED row ${JSON.stringify(seen)}`);
  await engine.chromeAnswers();
  await row.locator("[data-part=step]").getByRole("button").click();
  await expect(dialog).toBeVisible();
  console.log(`MEASURED dialog ${JSON.stringify((await dialog.innerText()).replaceAll(/\s+/g, " "))}`);
  const again = Date.now();
  await dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name: /^(Try again|Connect)$/ }).click();
  await opens();
  console.log(`MEASURED window again after ${Date.now() - again} ms`);
  await page.keyboard.press("Escape");
  await engine.signsIn("nobody");
});
