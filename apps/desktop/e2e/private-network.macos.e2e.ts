import { expect, test } from "./fixture.ts";
import { address, inState, networkView, observed, openPage } from "./network.ts";

for (const [state, text] of [
  ["off", "OffAssistants on your other computers cannot reach this Mac."],
  ["ready", "ReadyThis Mac is studio in your Tailscale network."],
  ["tagged", "Tailscale does not know whose Mac this isThis Mac belongs to a tag in Tailscale and to no person. Sign it in to Tailscale as a person. OwnMCP goes on by itself."],
  ["sign_ins_unavailable", "The list of assistants is lockedThe address stays closed until OwnMCP can open the list of your assistants. Unlock the keychain of this Mac. OwnMCP goes on by itself. If this stays, run this command."],
  ["withdrawal_unverified", "Tailscale may still send to OwnMCPRestart Tailscale on this Mac, then select “Check again”. If Tailscale is no longer installed, you can leave this as it is."],
] as const) {
  test(`${state} names this Mac`, async ({ page }) => {
    await openPage(page, "/settings/private-network", { shown: inState(state, { system: "darwin", address }) });
    await expect(networkView(page).state).toHaveText(text);
    await expect(page.getByText("Assistants on your other computers reach this Mac over Tailscale.", { exact: true })).toBeVisible();
    await expect(page.getByText("While this is on, anyone with a user account on this Mac can also reach your connected accounts.", { exact: true })).toBeVisible();
  });
}

test("Connection details names this Mac", async ({ page }) => {
  await openPage(page, "/settings/connection-details", { shown: inState("ready", { system: "darwin", observation: observed("ready", "ready", "2026-12-28T14:28:00.000Z") }) });
  await expect(page.getByRole("term").first()).toHaveText("Tailscale HTTPS on this Mac");
});
