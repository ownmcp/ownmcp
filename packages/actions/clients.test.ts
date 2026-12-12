import { describe, expect, test } from "bun:test";
import { checkLogo } from "../format/brand.ts";
import { clients, type EvidenceRow, launchOf, type LocalClient, localClients } from "./clients.ts";
import { clientsDocumentFile, readEvidence, renderClientsDocument } from "./clients-document.ts";

const observedRow: EvidenceRow = {
  client: "claude-code",
  build: "2.1.332",
  observedOn: "2026-11-27",
  system: "linux",
  surface: "Terminal",
  channel: "latest",
  route: "localStdio",
  tier: "Pro",
  runtime: "Agent SDK v2",
  settings: "defaults",
  observations: { configuration: { outcome: "passed", source: "observed" }, firstMethod: { outcome: "passed", source: "observed", detail: "2026-07-28" } },
  features: { listChange: { outcome: "failed", source: "vendorDeclared" } },
};

const sectionOf = (document: string, heading: string) => document.slice(document.indexOf(heading), document.indexOf("\n## ", document.indexOf(heading) + 1));

describe("the assistant program definitions", () => {
  test("docs/clients.md equals the output of bun packages/actions/clients-document.ts over docs/clients/evidence.json", async () => {
    expect((await Bun.file(clientsDocumentFile).text()).replaceAll("\r\n", "\n")).toBe(renderClientsDocument(await readEvidence()));
  });

  test("an evidence row appears with each recorded observation and feature in its program's section, and a program without a row reads unobserved", () => {
    const document = renderClientsDocument({ rows: [observedRow] });
    expect({
      observed: sectionOf(document, "## Claude Code, For coding").split("\n").filter((line) => line.startsWith("| 2026-")),
      unobserved: sectionOf(document, "## Claude, Desktop app").split("\n").filter((line) => line.startsWith("Evidence")),
    }).toEqual({
      observed: ["| 2026-11-27 | 2.1.332 | Linux | Terminal | latest | localStdio | Pro | Agent SDK v2 | defaults | configuration passed, observed<br>firstMethod passed, observed, 2026-07-28 | listChange failed, vendorDeclared |"],
      unobserved: ["Evidence: no dated observation exists. The program reads unobserved, and nothing here claims support."],
    });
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
