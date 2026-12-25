import { openDialog } from "./assistants.ts";
import { expect, test } from "./fixture.ts";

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
