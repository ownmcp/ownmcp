import { describe, expect, test } from "bun:test";
import { checkLogo } from "../format/brand.ts";
import { clients, type EvidenceRow, fileOperationPassed, httpRouteOf, launchOf, type LocalClient, localClients } from "./clients.ts";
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

  test("a read without an observed row is unverified, an observed earlier revision is not supported, and an observed July revision is observed", () => {
    const document = renderClientsDocument({ rows: [row("claude-desktop", "synthetic", "2026-07-28"), row("codex-desktop", "observed", "2025-06-18"), row("grok-terminal", "observed", "2026-07-28")] });
    const readsOf = (heading: string) => sectionOf(document, heading).split("\n").filter((line) => line.startsWith("Read on") || line.startsWith("| 2026-"));
    expect([readsOf("## Claude, Desktop app"), readsOf("## Codex, ChatGPT desktop app"), readsOf("## Grok Build, Terminal")]).toEqual([
      ["Read on Desktop app: unverified. No observed row exists, and nothing here claims support.", "| 2026-12-01 | synthetic | 9.9.9 | not recorded | not recorded | Desktop app | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, 2026-07-28, initialize<br>list, passed | listChange, failed |"],
      ["Read on ChatGPT desktop app: not supported until it updates. An observed row opened on an earlier revision than 2026-07-28.", "| 2026-12-01 | observed | 9.9.9 | not recorded | not recorded | ChatGPT desktop app | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, 2025-06-18, initialize<br>list, passed | listChange, failed |"],
      ["Read on Terminal: observed on 2026-07-28 in at least one row. This makes no setup offer.", "| 2026-12-01 | observed | 9.9.9 | not recorded | not recorded | Terminal | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, 2026-07-28, initialize<br>list, passed | listChange, failed |"],
    ]);
  });

  test("every logo file passes the integration logo check of stage 2", async () => {
    const checked = await Promise.all(clients.map(async ({ id, logo }) => [id, checkLogo(await Bun.file(new URL(`./${logo}`, import.meta.url)).bytes())] as const));
    expect(checked).toEqual(clients.map(({ id }) => [id, []] as const));
  });

  test("every HTTP entry carries the installation id in its route", () => {
    const routes = localClients.flatMap(({ id, entries }: LocalClient) => (entries.http === undefined ? [] : [[id, entries.http(httpRouteOf("https://relay.example/", "abcdefghijklmnopqrstuvwxyz"))["url"]]]));
    expect(routes).toEqual(routes.map(([id]) => [id, "https://relay.example/installations/abcdefghijklmnopqrstuvwxyz/mcp"]));
  });

  test("a file operation qualifies only on an observed row with its passing outcome for that program, build, system and filesystem", () => {
    const passed = (patch: Partial<EvidenceRow>): EvidenceRow => ({
      client: "codex-cli",
      class: "observed",
      observedOn: "2026-12-09",
      build: "0.172.0",
      system: "linux",
      filesystem: "ext4",
      observations: { creation: { outcome: "passed" } },
      features: {},
      ...patch,
    });
    const cases = [
      passed({}),
      passed({ class: "synthetic" }),
      passed({ system: "darwin" }),
      passed({ filesystem: "btrfs" }),
      passed({ client: "codex-desktop" }),
      passed({ observations: { creation: { outcome: "failed" } } }),
      passed({ observations: { removal: { outcome: "passed" } } }),
      passed({ build: "0.173.0" }),
    ];
    expect(cases.map((row) => fileOperationPassed([row], "creation", { client: "codex-cli", build: "0.172.0", system: "linux", filesystem: "ext4" }))).toEqual([true, false, false, false, false, false, false, false]);
  });

  test("each program has its own id", () => {
    expect(new Set(clients.map(({ id }) => id)).size).toBe(clients.length);
  });

  test("every local stdio entry holds the absolute command with spaces as one value and stdio with --client-profile and --installation as its arguments", () => {
    const launch = launchOf("/opt/Own MCP/bin/ownmcp", "work", "abcdefghijklmnopqrstuvwxyz");
    const stdio = ({ id, entries }: LocalClient) => {
      const entry = entries.stdio(launch);
      return [id, entry["command"], entry["args"]];
    };
    expect(localClients.map(stdio)).toEqual(
      localClients.map(({ id }) => [id, "/opt/Own MCP/bin/ownmcp", ["stdio", "--client-profile", "work", "--installation", "abcdefghijklmnopqrstuvwxyz"]]),
    );
  });
});
