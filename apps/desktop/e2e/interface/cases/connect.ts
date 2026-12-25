import type { Page } from "@playwright/test";
import { expect, refusedAs, test } from "../fixture.ts";

test.use({ chrome: true });

test.skip(process.platform !== "linux", "The run opens windows of Chrome on a virtual screen.");

test.setTimeout(240_000);

const view = (page: Page) => {
  const dialog = page.getByRole("dialog");
  const row = page.locator("[data-location]").getByRole("listitem");
  return {
    dialog,
    row,
    badge: row.locator("[data-slot=badge]"),
    step: row.locator("[data-part=step]").getByRole("button"),
    press: (name: string) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true }).click(),
    opens: () => expect(dialog).toHaveAccessibleName("Finish signing in to Fixture site", { timeout: 60_000 }),
  };
};

test("a person adds an account in the window of Chrome, cancels, signs in as another person, and signs in again after a sign-out", async ({ page, engine, assistant }) => {
  const { dialog, row, badge, step, press, opens } = view(page);
  const add = page.getByRole("button", { name: "Add account", exact: true });
  await page.goto("/accounts");

  await add.click();
  await press("Connect");
  await opens();
  await press("Cancel");
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect.poll(async () => await engine.ask("account list", {})).toEqual({ accounts: [] });

  await add.click();
  await press("Connect");
  await opens();
  await engine.signsIn("nobody");
  await expect(dialog).toHaveAccessibleDescription("The browser window closed before you were signed in.", { timeout: 60_000 });
  await press("Try again");
  await opens();
  await page.keyboard.press("Escape");
  await expect(badge).toHaveText("Signing in");
  await page.reload();
  await expect(badge).toHaveText("Signing in");
  await step.click();
  await opens();
  await page.keyboard.press("Escape");
  await engine.signsIn("a");
  await expect(badge).toHaveText("Connected", { timeout: 60_000 });
  await expect(add).toHaveCount(0);
  const { accounts } = await engine.ask("account list", {});
  const account = accounts[0]?.selector ?? "";
  expect(await assistant.call("whoami", { account })).toMatchObject({ structuredContent: { id: "a" } });

  await engine.signsOut();
  expect(await assistant.call("whoami", { account })).toMatchObject(refusedAs("SignedOut"));
  await engine.aMinuteLater();
  expect(await assistant.call("whoami", { account })).toMatchObject(refusedAs("SignedOut"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(badge).toHaveText("Signed out");

  await expect(step).toHaveText("Sign in again");
  await step.click();
  await press("Sign in");
  await opens();
  await engine.signsIn("b");
  await expect(dialog).toContainText("That was a different Fixture site account, so OwnMCP did not keep the sign-in.", { timeout: 60_000 });
  await press("Close");
  await expect(badge).toHaveText("Signed out");
  await step.click();
  await press("Sign in");
  await opens();
  await engine.signsIn("a");
  await expect(dialog).toHaveCount(0, { timeout: 60_000 });
  await expect(badge).toHaveText("Connected");
  await expect(row.getByRole("link")).toBeFocused();
  expect(await assistant.call("whoami", { account })).toMatchObject({ structuredContent: { id: "a" } });
});
