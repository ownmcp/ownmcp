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

test("the list says when an account acts again, and Connected once its times are off", async ({ page, engine }) => {
  const ada = await engine.selectorOf("Ada");
  const { revision } = await engine.ask("schedule show", { account: ada });
  const weekday = (["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const)[(new Date().getUTCDay() + 3) % 7];
  if (weekday === undefined) throw new Error("A week has 7 days.");
  const change = await engine.ask("schedule set", { account: ada, rules: [{ rule: { weekdays: [weekday], start: "08:00", end: "09:00", zone: "Etc/UTC", interval: 1, anchor: "2026-01-05" } }], on: true, expectedRevision: revision });
  await page.goto("/accounts");
  const badge = page.locator("[data-location]").getByRole("listitem").filter({ hasText: "Ada" }).locator("[data-slot=badge]");
  await expect(badge).toHaveText(/^Back (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d\d:\d\d$/u);
  await engine.ask("schedule off", { account: ada, expectedRevision: change.revision });
  await page.evaluate(() => void window.dispatchEvent(new Event("focus")));
  await expect(badge).toHaveText("Connected");
});
