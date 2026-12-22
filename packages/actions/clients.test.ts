import { describe, expect, test } from "bun:test";
import { checkLogo } from "../format/brand.ts";
import { clients, type EvidenceRow, launchOf, type LocalClient, localClients } from "./clients.ts";
import { clientsDocumentFile, readEvidence, renderClientsDocument } from "./clients-document.ts";

const row = (client: EvidenceRow["client"], kind: EvidenceRow["class"], revision: string): EvidenceRow => ({
  client,
  class: kind,
  observedOn: "2026-12-01",
  build: "9.9.9",
  observations: { firstMethod: { revision, detail: "initialize" }, list: { outcome: "passed" } },
  features: { listChange: { outcome: "failed" } },
});

const sectionOf = (document: string, heading: string) => document.slice(document.indexOf(heading), document.indexOf("\n## ", document.indexOf(heading) + 1));

describe("the assistant program definitions", () => {
  test("docs/clients.md equals the output of bun packages/actions/clients-document.ts over docs/clients/evidence.json", async () => {
    expect((await Bun.file(clientsDocumentFile).text()).replaceAll("\r\n", "\n")).toBe(renderClientsDocument(await readEvidence()));
  });

  test("an older protocol is unsupported, a synthetic result or a listing alone leaves the read unverified", () => {
    const document = renderClientsDocument({ rows: [row("claude-desktop", "synthetic", "2026-07-28"), row("codex-desktop", "observed", "2025-06-18"), row("grok-terminal", "observed", "2026-07-28")] });
    const readsOf = (heading: string) => sectionOf(document, heading).split("\n").filter((line) => line.startsWith("Read on") || line.startsWith("| 2026-"));
    expect([readsOf("## Claude, Desktop app"), readsOf("## Codex, ChatGPT desktop app"), readsOf("## Grok Build, Terminal")]).toEqual([
      ["Read on Desktop app: unverified.", "| 2026-12-01 | synthetic | 9.9.9 | not recorded | Desktop app | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, 2026-07-28, initialize<br>list, passed | listChange, failed |"],
      ["Read on ChatGPT desktop app: not supported until it updates. An observed row opened on an earlier revision than 2026-07-28.", "| 2026-12-01 | observed | 9.9.9 | not recorded | ChatGPT desktop app | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, 2025-06-18, initialize<br>list, passed | listChange, failed |"],
      ["Read on Terminal: unverified.", "| 2026-12-01 | observed | 9.9.9 | not recorded | Terminal | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, 2026-07-28, initialize<br>list, passed | listChange, failed |"],
    ]);
  });

  test("a read needs the release revision and a passing fixture read in one observed row", () => {
    const current = row("claude-code", "observed", "2026-07-28");
    const read = (evidence: EvidenceRow): EvidenceRow => ({ ...evidence, observations: { ...evidence.observations, fixtureRead: { outcome: "passed" } } });
    const earlier = read({ ...row("claude-code", "observed", "2025-11-25"), build: "9.9.8" });
    const verdict = (...rows: EvidenceRow[]) => sectionOf(renderClientsDocument({ rows }), "## Claude Code, For coding").split("\n").find((line) => line.startsWith("Read on"));
    const unverified = "Read on For coding: unverified.";
    expect(verdict(read(current))).toBe("Read on For coding: observed on 2026-07-28 in at least one row. This makes no setup offer.");
    expect(verdict(current, earlier)).toBe(unverified);
    expect(verdict(current, read({ ...current, observations: {} }))).toBe(unverified);
    expect(verdict(read({ ...current, class: "synthetic" }), read({ ...current, class: "vendor-declared" }))).toBe(unverified);
    expect(verdict({ ...current, observations: { ...current.observations, fixtureRead: { outcome: "failed" } } })).toBe(unverified);
    expect(verdict({ ...current, observations: { ...current.observations, fixtureRead: { outcome: "passed", revision: "2025-11-25" } } })).toBe(unverified);
  });

  test("every logo file passes the integration logo check", async () => {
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
