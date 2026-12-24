import { expect, test } from "../fixture.ts";

test("the page that the instructions of the MCP server name has that word as its title", async ({ page, assistant }) => {
  const instructions = await assistant.instructions();
  const [, named] = /the (\w+) page adds an account/.exec(instructions) ?? [];
  expect(named, instructions).toBeDefined();
  await page.goto("/accounts");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(named ?? "");
});
