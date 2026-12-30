import { describe, expect, test } from "bun:test";
import { client, GitHubError, workflowText } from "./github.ts";

describe("the GitHub client", () => {
  test("keeps a workflow annotation on one line", () => {
    expect(workflowText("changelog.d/desktop/a\n::warning::b\r100%.md")).toBe("changelog.d/desktop/a%0A::warning::b%0D100%25.md");
  });

  test("names the request that got no answer", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("{}") });
    const { origin } = server.url;
    await server.stop(true);
    await expect(client("token", origin).get("repos/ownmcp/ownmcp")).rejects.toThrow("GitHub gave no answer for GET repos/ownmcp/ownmcp");
  });

  test.each([
    ["with the limit of the token and its reset", { "x-ratelimit-resource": "core", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798632664" }, ' The limit "core" has 0 requests left and resets at 2026-12-30T12:11:04.000Z.'],
    ["alone without these headers", {}, ""],
  ])("names a 403 %s", async (_, headers, limit) => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("{}", { status: 403, headers }) });
    try {
      const refused = await client("token", server.url.origin).get("repos/ownmcp/ownmcp").catch((error: unknown) => error);
      expect(refused).toEqual(new GitHubError(`GitHub answered 403 for GET repos/ownmcp/ownmcp.${limit}`));
    } finally {
      await server.stop(true);
    }
  });

  test.each([
    ["breaks off", "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"sha\": \"1"],
    ["is no JSON", "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 6\r\n\r\n<html>"],
  ])("names the request whose answer %s", async (_, answer) => {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => void socket.end(answer) } });
    try {
      await expect(client("token", `http://127.0.0.1:${server.port}`).put("repos/ownmcp/ownmcp/pulls/1/merge", {})).rejects.toThrow("GitHub gave no answer for PUT repos/ownmcp/ownmcp/pulls/1/merge");
    } finally {
      server.stop(true);
    }
  });

  test("refuses a link outside the API root", async () => {
    await expect(client("token", "https://api.github.com").get("https://example.com/repos/ownmcp/ownmcp")).rejects.toThrow("outside https://api.github.com");
  });
});
