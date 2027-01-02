import { expect, test } from "../fixture.ts";

test.use({ registry: true });

test("a device without a network gets its sites after Try again, up to the button that connects one", async ({ page, engine }) => {
  await page.goto("/accounts");
  await page.locator("[data-location]").getByRole("button", { name: "Add integration", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toHaveText("OwnMCP cannot get the list of sitesCheck your internet connection, then try again.");
  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText(/^Tried again at \d\d:\d\d$/);
  await engine.publish();
  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await dialog.getByRole("button", { name: /^Fixture site/ }).click();
  await expect(dialog).toHaveAccessibleName("Connect Fixture site");
  await expect(dialog.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
});
