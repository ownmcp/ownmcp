import { assistant, inSettings, openAssistants } from "./assistants.ts";
import { expect, test } from "./fixture.ts";

test("the step of the person names the Terminal app and the Return key", async ({ page }) => {
  const { dialog, press } = await openAssistants(page, {
    path: "/assistant/claude-code",
    profiles: [assistant("claude-code")],
    setup: [inSettings("claude-code")],
    undoes: {
      state: "client_managed",
      destination: "/Users/alex/.claude.json",
      reason: "shared_file",
      step: { kind: "remove", key: "mcpServers.ownmcp", command: ["claude", "mcp", "remove", "ownmcp"], after: "Quit Claude Code, then start it again." },
    },
  });
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await press("Disconnect").click();
  await expect(dialog.locator('dt:text-is("Your step") + dd')).toHaveText("To remove the entry, copy the text, paste it into the Terminal app and press Return.");
});
