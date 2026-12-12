import { describe, expect, test } from "bun:test";
import { checkLogo } from "../format/brand.ts";
import { clients, launchOf, type LocalClient, localClients } from "./clients.ts";
import { clientsDocumentFile, renderClientsDocument } from "./clients-document.ts";

describe("the assistant program definitions", () => {
  test("docs/clients.md equals the output of bun packages/actions/clients-document.ts", async () => {
    expect((await Bun.file(clientsDocumentFile).text()).replaceAll("\r\n", "\n")).toBe(renderClientsDocument());
  });

  test("every logo file passes the integration logo check of stage 2", async () => {
    const checked = await Promise.all(clients.map(async ({ id, logo }) => [id, checkLogo(await Bun.file(new URL(`./${logo}`, import.meta.url)).bytes())] as const));
    expect(checked).toEqual(clients.map(({ id }) => [id, []] as const));
  });

  test("each program has its own id", () => {
    expect(new Set(clients.map(({ id }) => id)).size).toBe(clients.length);
  });

  test("every local stdio entry holds the absolute command with spaces as one value and stdio with --client-profile as its arguments", () => {
    const launch = launchOf("/opt/Own MCP/bin/ownmcp", "work");
    const stdio = ({ id, entries }: LocalClient) => {
      const entry = entries.stdio(launch);
      return [id, entry["command"], entry["args"]];
    };
    expect(localClients.map(stdio)).toEqual(
      localClients.map(({ id }) => [id, "/opt/Own MCP/bin/ownmcp", ["stdio", "--client-profile", "work"]]),
    );
  });
});
