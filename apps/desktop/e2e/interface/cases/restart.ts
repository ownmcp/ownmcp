import { expect, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active", Ben: "active" } });

test("the page says that the engine stopped, and loads by itself from the next engine", async ({ page, engine }) => {
  await page.goto("/accounts");
  const accounts = page.locator("[data-location]").getByRole("listitem").getByRole("link");
  await expect(accounts).toHaveText(["Fixture siteAdaThis deviceConnected", "Fixture siteBenThis deviceConnected"]);

  await engine.ask("account pause", { account: await engine.selectorOf("Ben") });
  await engine.stop();
  await expect(page.getByRole("alert")).toHaveText("This page cannot load while the engine is stopped. Open Settings to restart it.");

  await engine.start();
  await expect(accounts).toHaveText(["Fixture siteAdaThis deviceConnected", "Fixture siteBenThis devicePaused"]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});
