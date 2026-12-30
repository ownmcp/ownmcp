import { openDialog } from "./assistants.ts";
import { expect, test } from "./fixture.ts";
import { inState, setRoute } from "./network.ts";

test("the step of the person names the Terminal app and the Return key", async ({ page }) => {
  const { dialog, connect } = await openDialog(page, {
    connects: {
      state: "client_managed",
      destination: "/Users/alex/.claude.json",
      reason: "existing_file",
      step: { kind: "add", key: "mcpServers.ownmcp", command: ["claude", "mcp", "add", "ownmcp"], after: "Quit Claude Code, then start it again." },
    },
  });
  await connect("Claude Code").click();
  await expect(dialog).toHaveAccessibleDescription("Copy the text, paste it into the Terminal app and press Return. OwnMCP notices when you are done.");
});

test("the step for the other computer names this Mac, and the keychain that hides the sign-in", async ({ page }) => {
  const { dialog, setUp } = await openDialog(page, { registrationsUnread: "locked", route: { shown: inState("off", { system: "darwin" }), unread: null, turned: null } });
  await setUp.click();
  await expect(dialog).toHaveAccessibleDescription("Claude Code on another computer reaches this Mac over your private network. That is off right now.");
  await setRoute(page, { shown: inState("ready", { system: "darwin" }) });
  await expect(dialog.getByRole("status").filter({ hasText: "locked" })).toHaveText("The assistants on your private network are locked. Unlock the keychain of this Mac. OwnMCP tries again by itself.");
});
