import { describe, expect, test } from "bun:test";
import { client, workflowText } from "./github.ts";

describe("the GitHub client", () => {
  test("keeps a workflow annotation on one line", () => {
    expect(workflowText("changelog.d/desktop/a\n::warning::b\r100%.md")).toBe("changelog.d/desktop/a%0A::warning::b%0D100%25.md");
  });

  test("refuses a link outside the API root", async () => {
    await expect(client("token", "https://api.github.com").get("https://example.com/repos/ownmcp/ownmcp")).rejects.toThrow("outside https://api.github.com");
  });
});
