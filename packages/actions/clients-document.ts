import { Schema } from "effect";
import { type Base, type Checked, clients, type Destination, type Entries, Evidence, type EvidenceRow, type Group, httpRouteOf, launchOf, type LocalClient, type Place, protocolRevision, qualifiedIn, type Signal, type SignalKind, type System, systems, type Verdict, verdictOf } from "./clients.ts";

export const clientsDocumentFile = new URL("../../docs/clients.md", import.meta.url);

export const evidenceFile = new URL("../../docs/clients/evidence.json", import.meta.url);

export const qualifiedFile = new URL("./qualified.json", import.meta.url);

export const readEvidence = async () => Schema.decodeUnknownSync(Evidence)(await Bun.file(evidenceFile).json());

const systemNames: { readonly [S in System]: string } = { darwin: "macOS", linux: "Linux", win32: "Windows" };

const groupNames: { readonly [G in Group]: string } = { device: "On this device", phoneAndWeb: "On your phone and the web" };

const signalNames: { readonly [K in SignalKind]: string } = { bundle: "App bundle", package: "Package registration", executable: "Executable", loginPath: "Executable on the login path" };

const baseNames: { readonly [S in System]: { readonly [B in Base]?: string } } = {
  darwin: { home: "~", root: "" },
  linux: { home: "~", root: "" },
  win32: { home: "%USERPROFILE%", localAppData: "%LOCALAPPDATA%", appData: "%APPDATA%", programFiles: "%ProgramFiles%" },
};

const separators: { readonly [S in System]: string } = { darwin: "/", linux: "/", win32: "\\" };

const shown = (system: System, [base, ...segments]: Place) => [baseNames[system][base] ?? base, ...segments].join(separators[system]);

const variableIn = (system: System, variable: string) => (system === "win32" ? `%${variable}%` : `$${variable}`);

const destinationText = (system: System, { at, override }: Destination) =>
  override === undefined ? `\`${shown(system, at)}\`` : `\`${variableIn(system, override.variable)}${separators[system]}${override.file}\`, otherwise \`${shown(system, at)}\``;

const checkedText = ({ date, system, program, versions }: Checked) => `checked ${date} on ${systemNames[system]} with ${program} ${versions.join(" and ")}`;

const signalText = (system: System, signal: Signal) => {
  const where = signal.kind === "loginPath" ? `\`${signal.name}\`` : `\`${shown(system, signal.at)}\``;
  const page = signal.installPage === undefined ? "" : ` ([install page](${signal.installPage}))`;
  return `${signalNames[signal.kind]} ${where}${page}, ${signal.checked === undefined ? "not checked" : checkedText(signal.checked)}`;
};

const example = launchOf("<ownmcp-stdio>", "<profile>", "<installation>");

const exampleUrl = httpRouteOf("<address>", "<installation>");

const tomlValue = (value: unknown): string => (Array.isArray(value) ? `[${value.map(tomlValue).join(", ")}]` : JSON.stringify(value));

const entryBlock = (client: LocalClient, entry: { readonly [name: string]: unknown }) => {
  const [table, alias] = client.format.key;
  if (client.format.format === "json") return ["```json", JSON.stringify({ [table]: { [alias]: entry } }, null, 2), "```"];
  return ["```toml", `[${table}.${alias}]`, ...Object.entries(entry).map(([name, value]) => `${name} = ${tomlValue(value)}`), "```"];
};

const entryLines = (client: LocalClient, entries: Entries) => [
  "Local stdio entry:",
  "",
  ...entryBlock(client, entries.stdio(example)),
  ...(entries.http === undefined ? [] : ["", "HTTP entry:", "", ...entryBlock(client, entries.http(exampleUrl))]),
];

const commandLines = (client: LocalClient) => {
  const { commands } = client;
  if (commands === undefined) return ["The vendor documents no command that adds or removes the entry."];
  return [
    `- Add for local stdio: \`${commands.add.stdio(example).join(" ")}\``,
    ...(commands.add.http === undefined ? [] : [`- Add for HTTP: \`${commands.add.http(exampleUrl).join(" ")}\``]),
    `- Remove: \`${commands.remove.join(" ")}\``,
  ];
};

const offerText = (client: LocalClient) =>
  client.offer === "afterResult"
    ? "The dialog offers setup for a surface, operation and route only after a dated passing result for the tested build."
    : "The dialog offers no setup. The format is a configurator fixture.";

const verdictTexts: { readonly [V in Verdict]: string } = {
  unverified: "unverified.",
  notSupported: `not supported until it updates. An observed row opened on an earlier revision than ${protocolRevision}.`,
  observed: `observed on ${protocolRevision} in at least one row. This makes no setup offer.`,
};

const notRecorded = (value: string | undefined) => value ?? "not recorded";

const recorded = (results: { readonly [name: string]: { readonly outcome?: string; readonly revision?: string; readonly detail?: string } | undefined }) => {
  const lines = Object.entries(results).flatMap(([name, result]) => (result === undefined ? [] : [[name, result.outcome, result.revision, result.detail].filter((part) => part !== undefined).join(", ")]));
  return lines.length === 0 ? "none" : lines.join("<br>");
};

const evidenceLines = (client: { readonly id: string; readonly surface: string }, evidence: Evidence) => {
  const rows = evidence.rows.filter((row) => row.client === client.id);
  const surfaces = [...new Set([client.surface, ...rows.map((row) => row.surface ?? client.surface)])];
  return [
    ...surfaces.map((surface) => `Read on ${surface}: ${verdictTexts[verdictOf(rows.filter((row) => (row.surface ?? client.surface) === surface))]}`),
    "",
    ...(rows.length === 0
      ? []
      : [
          "Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.",
          "",
          "| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |",
          "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
          ...rows.map(
            (row: EvidenceRow) =>
              `| ${row.observedOn} | ${row.run === undefined ? row.class : `[${row.class}](${row.run})`} | ${notRecorded(row.build)} | ${row.system === undefined ? "not recorded" : systemNames[row.system]} | ${notRecorded(row.filesystem)} | ${row.surface ?? client.surface} | ${notRecorded(row.channel)} | ${notRecorded(row.route)} | ${notRecorded(row.tier)} | ${notRecorded(row.runtime)} | ${notRecorded(row.settings)} | ${recorded(row.observations)} | ${recorded(row.features)} |`,
          ),
          "",
        ]),
  ];
};

const localSection = (client: LocalClient, evidence: Evidence) => [
  `## ${client.name}, ${client.surface}`,
  "",
  `Program \`${client.id}\`, group "${groupNames[client.group]}", logo \`packages/actions/${client.logo}\`.`,
  "",
  offerText(client),
  "",
  ...evidenceLines(client, evidence),
  `The entry is \`${client.format.key.join(".")}\` in ${client.format.format.toUpperCase()}.`,
  "",
  "| System | Personal destination | Installation signals |",
  "| --- | --- | --- |",
  ...systems.map((system) => {
    const { signals, destination } = client.systems[system];
    return `| ${systemNames[system]} | ${destinationText(system, destination)} | ${signals.length === 0 ? "none known" : signals.map((signal) => signalText(system, signal)).join("<br>")} |`;
  }),
  "",
  ...entryLines(client, client.entries),
  "",
  ...commandLines(client),
  "",
  `After a write: ${client.after}`,
  "",
];

export const renderClientsDocument = (evidence: Evidence) =>
  [
    "# Assistant programs",
    "",
    "`bun packages/actions/clients-document.ts` writes this file and `packages/actions/qualified.json` from the definitions in `packages/actions/clients.ts` and the dated evidence in `docs/clients/evidence.json`. Edit either, then run it.",
    "",
    "`client detect` looks only at checked signals. A signal is checked on a system once the released program was installed there, was found by that signal, and was no longer found after its removal. A program is `found` when one checked signal is present, and `not found` when every signal of the program on that system is checked and absent. In every other case the answer is `unknown`. The command checks that a path exists, reads no file content, starts no program and sends nothing. A configuration file or directory alone never counts as installed.",
    "",
    "`<ownmcp-stdio>` stands for the absolute path of the installed `ownmcp-stdio` program, `<profile>` for a client profile id, `<installation>` for the id of this installation and `<address>` for the server address. No row below claims a connection result.",
    "",
    "`client connect` creates a missing personal file only where every copy of the program that it finds reports a build with an observed row of a passing `creation` on that system and filesystem, and `client undo` removes its own file only where every copy has one of a passing `removal`. Everywhere else both return the documented step for the user. A copy is an executable at a place that this page lists, or the first one in an absolute folder on the login path. A copy at any other place, such as an nvm folder, stays unseen.",
    "",
    ...clients.flatMap((client) =>
      client.setup === "local"
        ? localSection(client, evidence)
        : [`## ${client.name}, ${client.surface}`, "", `Program \`${client.id}\`, group "${groupNames[client.group]}", logo \`packages/actions/${client.logo}\`.`, "", client.explanation, "", ...evidenceLines(client, evidence), "It has no local setup and no installation check.", ""],
    ),
  ]
    .join("\n")
    .replace(/\n+$/u, "\n");

export const renderQualified = (evidence: Evidence) => `${JSON.stringify(qualifiedIn(evidence), null, 2)}\n`;

export const writeClientsDocuments = async (evidence: Evidence) => {
  await Bun.write(clientsDocumentFile, renderClientsDocument(evidence));
  await Bun.write(qualifiedFile, renderQualified(evidence));
};

if (import.meta.main) await writeClientsDocuments(await readEvidence());
