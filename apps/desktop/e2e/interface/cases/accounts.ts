import { expect, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active", Ben: "paused", Cleo: "signedOut", Dana: "disconnected" } });

test("the list shows each account of the engine with its label and its state", async ({ page }) => {
  await page.goto("/accounts");
  await expect(page.locator("[data-location]").getByRole("listitem").getByRole("link")).toHaveText([
    "Fixture siteAdaThis deviceConnected",
    "Fixture siteBenThis devicePaused",
    "Fixture siteCleoThis deviceSigned out",
    "Fixture siteDanaThis deviceDisconnected",
  ]);
});
