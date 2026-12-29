import { expect, test } from "./fixture.ts";
import { open, pathOf, remoteClaude } from "./registrations.ts";

test("a locked list asks to unlock the keychain of this Mac", async ({ page }) => {
  const { main } = await open(page, [], { registrationsUnread: "locked" });
  await expect(main.getByRole("status")).toHaveText("The assistants on your private network are lockedUnlock the keychain of this Mac. OwnMCP tries again by itself.");
});

test("an assistant that lost its access names this Mac", async ({ page }) => {
  const { main } = await open(page, [{ ...remoteClaude, disconnected: true }], { path: pathOf("claude") });
  await expect(main.getByRole("status")).toContainText("This Mac belongs to another Tailscale account now.");
});
