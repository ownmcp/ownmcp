import { account, enroll, set } from "./accounts.ts";
import { expect, running, test } from "./fixture.ts";

const path = "/Applications/OwnMCP.app/Contents/Resources/guides/start-fresh.txt";

test("a damaged entry in the keychain leads to the guide and to us, and no step removes it", async ({ page }) => {
  await page.goto("/accounts");
  await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "active")]);
  await set(page, {
    startFresh: path,
    stores: (["journal", "settings", "accounts", "account_list"] as const).map((store) => ({ store, state: store === "journal" ? "key_malformed" : "ready", restartFirst: false, canRenew: false, reason: null, renewedAt: null })),
  });
  await running(page);
  const place = page.locator("[data-part=stores]");
  await expect(place).toContainText("Your keychain has an entry of OwnMCP that is not a key, so OwnMCP cannot open the record of sent messages and used limits. Remove nothing and ask us first, as the guide shows.");
  await place.getByRole("button", { name: "Show how", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName("Ask us about the damaged entry");
  await expect(dialog).toContainText("Your keychain has more entries of OwnMCP, and they look alike. Each of them opens a part of your data.Remove nothing.");
  await expect(dialog.getByRole("listitem")).toHaveText([
    '1.Open the guide.Go to the part "If an entry is not a key".',
    "2.Ask us about the entry for the record of sent messages and used limits, as the guide shows.",
  ]);
  await set(page, { opensPlaces: false });
  await dialog.getByRole("button", { name: "Open the guide", exact: true }).click();
  await expect(dialog.getByRole("listitem").first()).toContainText(`1.Open the guide. In Finder, choose Go, then Go to Folder, and paste this path. Then open the selected file.${path}`);
});
