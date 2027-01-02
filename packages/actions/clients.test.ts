import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { checkLogo } from "../format/brand.ts";
import { checkedSignalsIn, clients, editorRefusal, Evidence, type EvidenceRow, httpRouteOf, isOffered, launchOf, type LocalClient, localClients, qualifiedBuilds, qualifiedIn, signalText, systems, verdictOf } from "./clients.ts";
import { clientsDocumentFile, qualifiedFile, readEvidence, renderClientsDocument, renderQualified, renderSignals, signalsFile } from "./clients-document.ts";
import { connectReport } from "./reports.ts";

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
      ["Read on Desktop app: unverified.", "| 2026-12-01 | synthetic | 9.9.9 | not recorded | not recorded | Desktop app | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, 2026-07-28, initialize<br>list, passed | listChange, failed |"],
      ["Read on ChatGPT desktop app: not supported until it updates. An observed row opened on an earlier revision than 2026-07-28.", "| 2026-12-01 | observed | 9.9.9 | not recorded | not recorded | ChatGPT desktop app | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, 2025-06-18, initialize<br>list, passed | listChange, failed |"],
      ["Read on Terminal: unverified.", "| 2026-12-01 | observed | 9.9.9 | not recorded | not recorded | Terminal | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, 2026-07-28, initialize<br>list, passed | listChange, failed |"],
    ]);
  });

  test("client connect refuses the assistants that the evidence calls not supported, each up to the build of its latest row, says it for one without a readable version, and does so for no other", async () => {
    const { rows } = await readEvidence();
    const refused = localClients.flatMap(({ id, unsupported }: LocalClient) => (unsupported === undefined ? [] : [{ id, build: unsupported.through }]));
    const told: ReadonlyArray<string> = localClients.flatMap(({ id }) => (connectReport({ state: "already_configured", destination: "/file" }, { client: id }).includes(`${editorRefusal}.`) ? [id] : []));
    const seen = localClients.flatMap(({ id, surface, version }: LocalClient) => {
      const own = rows.filter((held) => held.client === id && (held.surface ?? surface) === surface && held.class === "observed");
      return verdictOf(own) === "notSupported" ? [{ id, readable: version !== undefined, build: own.filter(({ observations }) => observations.firstMethod !== undefined).toSorted((left, right) => right.observedOn.localeCompare(left.observedOn))[0]?.build ?? "no build" }] : [];
    });
    expect({ refused, told, any: refused.length > 0 }).toEqual({ refused: seen.flatMap(({ id, readable, build }) => (readable ? [{ id, build }] : [])), told: seen.flatMap(({ id, readable }) => (readable ? [] : [id])), any: true });
  });

  test("a read needs the release revision and a passing fixture read in one observed row", () => {
    const current = row("claude-code", "observed", "2026-07-28");
    const read = (evidence: EvidenceRow): EvidenceRow => ({ ...evidence, observations: { ...evidence.observations, fixtureRead: { outcome: "passed" } } });
    const earlier = read({ ...row("claude-code", "observed", "2025-11-25"), build: "9.9.8" });
    const verdict = (...rows: EvidenceRow[]) => sectionOf(renderClientsDocument({ rows }), "## Claude Code, For coding").split("\n").find((line) => line.startsWith("Read on"));
    const unverified = "Read on For coding: unverified.";
    expect(verdict(read(current))).toBe("Read on For coding: observed on 2026-07-28 in at least one row.");
    expect(verdict(current, earlier)).toBe(unverified);
    expect(verdict(current, read({ ...current, observations: {} }))).toBe(unverified);
    expect(verdict(read({ ...current, class: "synthetic" }), read({ ...current, class: "vendor-declared" }))).toBe(unverified);
    expect(verdict({ ...current, observations: { ...current.observations, fixtureRead: { outcome: "failed" } } })).toBe(unverified);
    expect(verdict({ ...current, observations: { ...current.observations, fixtureRead: { outcome: "passed", revision: "2025-11-25" } } })).toBe(unverified);
  });

  test("the app offers a program only on a system where an observed row on this computer read an account", () => {
    const read: EvidenceRow = { ...row("claude-code", "observed", "2026-07-28"), system: "linux", route: "localStdio", scope: "personal", observations: { firstMethod: { revision: "2026-07-28" }, fixtureRead: { outcome: "passed" } } };
    const offered = (rows: ReadonlyArray<EvidenceRow>) => localClients.flatMap(({ id }) => systems.flatMap((system) => (isOffered(qualifiedIn({ rows }), id, system) ? [[id, system]] : [])));
    const { system: _, ...nowhere } = read;
    expect(offered([read])).toEqual([["claude-code", "linux"]]);
    expect(offered([{ ...read, class: "vendor-declared" }, { ...read, route: "relayHttp" }, nowhere, { ...read, observations: { firstMethod: { revision: "2026-07-28" }, vendorWrite: { outcome: "passed" } } }])).toEqual([]);
  });

  test("every logo file passes the integration logo check", async () => {
    const checked = await Promise.all(clients.map(async ({ id, logo }) => [id, checkLogo(await Bun.file(new URL(`./${logo}`, import.meta.url)).bytes())] as const));
    expect(checked).toEqual(clients.map(({ id }) => [id, []] as const));
  });

  test("every HTTP entry carries the installation id in its route", () => {
    const httpEntries = localClients.flatMap(({ id, entries }: LocalClient) => (entries.http === undefined ? [] : [{ id, addresses: Object.values(entries.http(httpRouteOf("https://relay.example/", "abcdefghijklmnopqrstuvwxyz"))).filter((value) => String(value).includes("://")) }]));
    expect(httpEntries).toEqual(httpEntries.map(({ id }) => ({ id, addresses: ["https://relay.example/installations/abcdefghijklmnopqrstuvwxyz/mcp"] })));
  });

  const passing: EvidenceRow = {
    client: "codex-cli",
    class: "observed",
    observedOn: "2026-12-09",
    build: "0.172.0",
    system: "linux",
    filesystem: "ext4",
    route: "localStdio",
    scope: "personal",
    observations: { creation: { outcome: "passed", detail: "free text" } },
    features: {},
  };

  const without = (key: "build" | "system" | "filesystem" | "route" | "scope"): EvidenceRow => {
    const { [key]: _, ...rest } = passing;
    return rest;
  };

  test("packages/actions/qualified.json equals the output of bun packages/actions/clients-document.ts over docs/clients/evidence.json", async () => {
    expect((await Bun.file(qualifiedFile).text()).replaceAll("\r\n", "\n")).toBe(renderQualified(await readEvidence()));
  });

  test("packages/actions/signals.json equals the output of bun packages/actions/clients-document.ts over docs/clients/evidence.json", async () => {
    expect((await Bun.file(signalsFile).text()).replaceAll("\r\n", "\n")).toBe(renderSignals(await readEvidence()));
  });

  test("every signal in the evidence is a signal of its program on its system", async () => {
    const known = localClients.flatMap(({ id, systems: setups }: LocalClient) => systems.flatMap((system) => setups[system].signals.map((signal) => `${id} ${system} ${signalText(system, signal)}`)));
    const found = (await readEvidence()).rows.flatMap(({ client, system, foundBy = [] }) => foundBy.map((signal) => `${client} ${system} ${signal}`));
    expect(found.filter((signal) => !known.includes(signal))).toEqual([]);
  });

  test("only an observed row with a passing detection on a named system checks its signals, each one once", () => {
    const found: EvidenceRow = { client: "claude-code", class: "observed", observedOn: "2026-12-24", system: "darwin", foundBy: ["~/.local/bin/claude"], observations: { detection: { outcome: "passed" } }, features: {} };
    const { system: _, ...elsewhere } = found;
    const without: ReadonlyArray<EvidenceRow> = [{ ...found, class: "synthetic" }, { ...found, class: "vendor-declared" }, { ...found, observations: { detection: { outcome: "failed" } } }, { ...found, observations: {} }, elsewhere];
    expect([checkedSignalsIn({ rows: [found, found] }), checkedSignalsIn({ rows: without })]).toEqual([[{ client: "claude-code", system: "darwin", signal: "~/.local/bin/claude" }], []]);
  });

  test("an observed passing creation or removal qualifies with its program, build, system, filesystem, route, scope, operation and date, and no free text", () => {
    const shared = { client: "codex-cli" as const, build: "0.172.0", system: "linux" as const, filesystem: "ext4", route: "localStdio" as const, scope: "personal" as const, date: "2026-12-09" };
    expect(qualifiedIn({ rows: [{ ...passing, observations: { ...passing.observations, removal: { outcome: "passed" } } }] })).toEqual([
      { ...shared, operation: "creation" },
      { ...shared, operation: "removal" },
    ]);
  });

  test("an observed passing write by the program itself qualifies on its system, whatever the filesystem", () => {
    const { filesystem: _, ...elsewhere } = { ...passing, system: "darwin" as const, observations: { vendorWrite: { outcome: "passed" as const } } };
    const wanted = { client: "codex-cli", system: "darwin", route: "localStdio", scope: "personal", operation: "vendorWrite" } as const;
    const failed: EvidenceRow = { ...elsewhere, observations: { vendorWrite: { outcome: "failed" } } };
    const buildsIn = (...rows: ReadonlyArray<EvidenceRow>) => qualifiedBuilds(qualifiedIn({ rows }), wanted);
    expect([buildsIn(elsewhere), buildsIn({ ...elsewhere, filesystem: "unknown" }), buildsIn({ ...elsewhere, system: "win32" }), buildsIn(failed), buildsIn({ ...elsewhere, class: "synthetic" })]).toEqual([["0.172.0"], ["0.172.0"], [], [], []]);
  });

  test.each<readonly [string, EvidenceRow]>([
    ["a synthetic row", { ...passing, class: "synthetic" }],
    ["a vendor-declared row", { ...passing, class: "vendor-declared" }],
    ["a failed creation", { ...passing, observations: { creation: { outcome: "failed" } } }],
    ["a row without a creation or removal", { ...passing, observations: { configuration: { outcome: "passed" } } }],
    ["a row with an unknown filesystem", { ...passing, filesystem: "unknown" }],
    ["a row of another route", { ...passing, route: "deviceHttp" }],
    ["a row without a build", without("build")],
    ["a row without a system", without("system")],
    ["a row without a filesystem", without("filesystem")],
    ["a row without a route", without("route")],
    ["a row without a scope", without("scope")],
  ])("%s qualifies nothing", (_, row) => {
    expect(qualifiedIn({ rows: [row] })).toEqual([]);
  });

  test("a qualified operation gives its build only for its own program, system, filesystem and operation", () => {
    const wanted = { client: "codex-cli", system: "linux", filesystem: "ext4", route: "localStdio", scope: "personal", operation: "creation" } as const;
    const cases = [wanted, { ...wanted, client: "codex-desktop" }, { ...wanted, system: "darwin" }, { ...wanted, filesystem: "btrfs" }, { ...wanted, operation: "removal" }] as const;
    expect(cases.map((each) => qualifiedBuilds(qualifiedIn({ rows: [passing] }), each))).toEqual([["0.172.0"], [], [], [], []]);
  });

  test("a synthetic row is refused until it names the run that recorded it", () => {
    const accepts = Schema.is(Evidence);
    const synthetic: EvidenceRow = { ...passing, class: "synthetic" };
    expect([accepts({ rows: [synthetic] }), accepts({ rows: [{ ...synthetic, run: "https://github.com/ownmcp/ownmcp/actions/runs/1" }] })]).toEqual([false, true]);
  });

  test("each program has its own id", () => {
    expect(new Set(clients.map(({ id }) => id)).size).toBe(clients.length);
  });

  test("every local stdio entry holds the absolute program with spaces as one value and --client-profile and --installation as its arguments", () => {
    const launch = launchOf("/opt/Own MCP/bin/ownmcp-stdio", "work", "abcdefghijklmnopqrstuvwxyz");
    const stdio = ({ id, entries }: LocalClient) => {
      const entry = entries.stdio(launch);
      return [id, entry["command"], entry["args"]];
    };
    expect(localClients.map(stdio)).toEqual(
      localClients.map(({ id }) => [id, "/opt/Own MCP/bin/ownmcp-stdio", ["--client-profile", "work", "--installation", "abcdefghijklmnopqrstuvwxyz"]]),
    );
  });
});
