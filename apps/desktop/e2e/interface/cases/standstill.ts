import type { Page } from "@playwright/test";
import { type Engine, expect, test } from "../fixture.ts";

test.use({ chrome: true });

test.skip(process.platform !== "linux" && process.env["CI"] === undefined, "The run opens windows of Chrome on the screen of the developer.");

test.setTimeout(240_000);

const dialogOn = (page: Page) => {
  const dialog = page.getByRole("dialog");
  return { dialog, press: (name: string) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true }).click() };
};

const opensTheOnlyChrome = async (page: Page, engine: Engine) => {
  const { dialog, press } = dialogOn(page);
  await expect(dialog).toHaveAccessibleName("Finish signing in to Fixture site", { timeout: 90_000 });
  await expect.poll(engine.chromes, { timeout: 30_000 }).toBe(1);

  await press("Cancel");
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(engine.chromes, { timeout: 30_000 }).toBe(0);
  expect(await engine.ask("account list", {})).toEqual({ accounts: [] });
};

test("a person whose first Connect meets a disk that stands still for 12 seconds cancels, and the second Connect opens the only Chrome", async ({ page, engine }) => {
  const { dialog, press } = dialogOn(page);
  const add = page.getByRole("button", { name: "Add integration", exact: true });
  await page.goto("/accounts");

  const disk = await engine.diskStandsStill("the next COMMIT", 12);
  await add.click();
  await press("Connect");
  await press("Cancel");
  await disk.movesAgain();
  await expect(dialog).toHaveCount(0, { timeout: 60_000 });

  await add.click();
  await press("Connect");
  await opensTheOnlyChrome(page, engine);
});

test("a person whose Connect comes while the disk stands still for 15 seconds waits, and that one Connect opens the only Chrome", async ({ page, engine }) => {
  const { dialog, press } = dialogOn(page);
  await page.goto("/accounts");
  await page.getByRole("button", { name: "Add integration", exact: true }).click();

  const disk = await engine.diskStandsStill("now", 15);
  await press("Connect");
  await expect(dialog).toHaveAccessibleName(/^Finish signing in to Fixture site$|did not finish$/, { timeout: 90_000 });
  expect(await page.getByRole("dialog", { name: "did not finish" }).count()).toBe(0);
  await disk.movesAgain();
  await opensTheOnlyChrome(page, engine);
});

test("a person whose Connect comes while the disk stands still for 40 seconds reads that the sign-in did not finish, and Try again opens the only Chrome", async ({ page, engine }) => {
  const { dialog, press } = dialogOn(page);
  await page.goto("/accounts");
  await page.getByRole("button", { name: "Add integration", exact: true }).click();

  const disk = await engine.diskStandsStill("now", 40);
  await press("Connect");
  await expect(dialog).toHaveAccessibleName("Sign-in to Fixture site did not finish", { timeout: 60_000 });
  await disk.movesAgain();

  await press("Try again");
  await opensTheOnlyChrome(page, engine);
});
