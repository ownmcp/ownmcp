import { enroll, set, sites } from "./accounts.ts";
import { expect, running, test } from "./fixture.ts";

test("on a Mac the words name the Mac", async ({ page }) => {
  await page.goto("/accounts");
  await enroll(page, [], { linkedin: sites.linkedin });
  await set(page, { registry: { integrations: [{ integration: "x", label: "X", needsNewerApp: true, switchedOff: false }], failure: "clock" } });
  await running(page);
  await page.getByRole("button", { name: "Add integration", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("status").filter({ hasText: "New sites" })).toHaveText("The date or time on this Mac looks wrong. New sites may be missing.");
  await dialog.getByRole("button", { name: /^X/ }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "needs a newer" })).toHaveText("X needs a newer OwnMCPThis Mac has OwnMCP 0.1.0. Get the newest version at ownmcp.dev.");
});
