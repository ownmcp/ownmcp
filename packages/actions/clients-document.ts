import { Schema } from "effect";
import { checkedSignalsIn, clients, type Destination, type Entries, Evidence, type EvidenceRow, type Group, httpRouteOf, isOffered, launchOf, type LocalClient, localClients, placeText, protocolRevision, qualifiedIn, separators, type Signal, type SignalKind, signalText, type System, systems, type Verdict, verdictOf } from "./clients.ts";

export const clientsDocumentFile = new URL("../../docs/clients.md", import.meta.url);

export const evidenceFile = new URL("../../docs/clients/evidence.json", import.meta.url);

export const qualifiedFile = new URL("./qualified.json", import.meta.url);

export const signalsFile = new URL("./signals.json", import.meta.url);

export const readEvidence = async () => Schema.decodeUnknownSync(Evidence)(await Bun.file(evidenceFile).json());

const systemNames: { readonly [S in System]: string } = { darwin: "macOS", linux: "Linux", win32: "Windows" };

const groupNames: { readonly [G in Group]: string } = { device: "On this device", phoneAndWeb: "On your phone and the web" };

const signalNames: { readonly [K in SignalKind]: string } = { bundle: "App bundle", package: "Package registration", executable: "Executable", loginPath: "Executable on the login path" };

const variableIn = (system: System, variable: string) => (system === "win32" ? `%${variable}%` : `$${variable}`);

const destinationText = (system: System, { at, override }: Destination) =>
  override === undefined ? `\`${placeText(system, at)}\`` : `\`${variableIn(system, override.variable)}${separators[system]}${override.file}\`, otherwise \`${placeText(system, at)}\``;

const checkedText = (client: string, system: System, signal: string, { rows }: Evidence) => {
  const seen = rows.filter((row) => row.client === client && row.system === system && checkedSignalsIn({ rows: [row] }).some((checked) => checked.signal === signal));
  const latest = seen.map(({ observedOn }) => observedOn).toSorted().at(-1);
  if (latest === undefined) return "not checked";
  const builds = new Set(seen.filter(({ observedOn }) => observedOn === latest).flatMap(({ build }) => (build === undefined ? [] : [build])));
  return `checked ${latest}${builds.size === 0 ? "" : ` with ${[...builds].join(" and ")}`}`;
};

const signalLine = (client: string, system: System, signal: Signal, evidence: Evidence) => {
  const text = signalText(system, signal);
  const page = signal.installPage === undefined ? "" : ` ([install page](${signal.installPage}))`;
  return `${signalNames[signal.kind]} \`${text}\`${page}, ${checkedText(client, system, text, evidence)}`;
};

const example = launchOf("<ownmcp-stdio>", "<profile>", "<installation>");

const exampleUrl = httpRouteOf("<address>", "<installation>");

const tomlValue = (value: unknown): string => (Array.isArray(value) ? `[${value.map(tomlValue).join(", ")}]` : JSON.stringify(value));

const entryBlock = (client: LocalClient, entry: { readonly [name: string]: unknown }) => {
  const [table, alias] = client.format.key;
  if (client.format.format !== "toml") return ["```json", JSON.stringify({ [table]: { [alias]: entry } }, null, 2), "```"];
  return ["```toml", `[${table}.${alias}]`, ...Object.entries(entry).map(([name, value]) => `${name} = ${tomlValue(value)}`), "```"];
};

const entryLines = (client: LocalClient, entries: Entries) => [
  "Local stdio entry:",
  "",
  ...entryBlock(client, entries.stdio(example)),
  ...(entries.http === undefined ? [] : ["", "HTTP entry:", "", ...entryBlock(client, entries.http(exampleUrl))]),
];

const commandLines = (client: LocalClient) => {
  const { commands, writer } = client;
  if (writer === "appServer") return ["OwnMCP writes and removes this entry through the program's app server. `codex mcp add` overwrites an entry of the same name, so OwnMCP shows the entry for the file instead. It shows `codex mcp add` and `codex mcp remove` where the file has its servers in an inline table or in dotted keys, because an entry for the file could stop Codex from starting there."];
  if (commands === undefined) return ["The vendor documents no command that adds or removes the entry."];
  return [
    ...(commands.overwrites ? [`OwnMCP runs these commands itself. \`${commands.add.stdio(example).slice(0, 3).join(" ")}\` overwrites an entry of the same name, so OwnMCP looks at the file first, and shows the entry for the file where it cannot write.`, ""] : []),
    `- Add for local stdio: \`${commands.add.stdio(example).join(" ")}\``,
    ...(commands.add.http === undefined ? [] : [`- Add for HTTP: \`${commands.add.http(exampleUrl).join(" ")}\``]),
    `- Remove: \`${commands.remove.join(" ")}\``,
  ];
};

const sharesFile = (one: LocalClient, other: LocalClient, system: System) => {
  const [file, otherFile] = [one, other].map(({ systems }) => systems[system]?.destination);
  return file !== undefined && JSON.stringify(file) === JSON.stringify(otherFile);
};

const offerText = (client: LocalClient, evidence: Evidence) => {
  const offered = systems.filter((system) => isOffered(qualifiedIn(evidence), client.id, system)).map((system) => systemNames[system]);
  const partner = localClients.find((other) => other.id !== client.id && systems.some((system) => sharesFile(other, client, system) && isOffered(qualifiedIn(evidence), other.id, system)));
  if (offered.length === 0 && partner !== undefined) return `The app offers one setup for "${partner.name}, ${partner.surface}" and "${client.name}, ${client.surface}", because both read the same settings file. No observed row has a read of an account through "${client.name}, ${client.surface}" yet.`;
  return offered.length === 0 ? "The app offers no setup, because no observed row has a read of an account." : `The app offers its setup on ${offered.join(", ")}: an observed row has a read of an account there.`;
};

const verdictTexts: { readonly [V in Verdict]: string } = {
  unverified: "unverified.",
  notSupported: `not supported until it updates. An observed row opened on an earlier revision than ${protocolRevision}.`,
  observed: `observed on ${protocolRevision} in at least one row.`,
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
  offerText(client, evidence),
  "",
  ...evidenceLines(client, evidence),
  `The entry is \`${client.format.key.join(".")}\` in ${client.format.format.toUpperCase()}.`,
  "",
  "| System | Personal destination | Installation signals |",
  "| --- | --- | --- |",
  ...systems.map((system) => {
    const { signals, destination } = client.systems[system];
    return `| ${systemNames[system]} | ${destinationText(system, destination)} | ${signals.length === 0 ? "none known" : signals.map((signal) => signalLine(client.id, system, signal, evidence)).join("<br>")} |`;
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
    "`bun packages/actions/clients-document.ts` writes this file, `packages/actions/qualified.json` and `packages/actions/signals.json` from the definitions in `packages/actions/clients.ts` and the dated evidence in `docs/clients/evidence.json`. Edit either, then run it.",
    "",
    "`client detect` looks only at checked signals. A signal is checked on a system once the released program was installed there, was found by that signal, and was no longer found after its removal. The observation `detection` in the evidence records that. A program is `found` when one checked signal is present, and `not found` when every signal of the program on that system is checked and absent. In every other case the answer is `unknown`. An absent executable on the login path proves nothing, because the engine can have a shorter path than a terminal, so such a program is never `not found`. The command checks that a path exists, reads no file content, starts no program and sends nothing. A configuration file or directory alone never counts as installed.",
    "",
    "`<ownmcp-stdio>` stands for the absolute path of the installed `ownmcp-stdio` program, `<profile>` for a client profile id, `<installation>` for the id of this installation and `<address>` for the server address. No row below claims a connection result.",
    "",
    "A program that starts `ownmcp-stdio` keeps the input of the command open until the answer to a change arrives. Once the input ends, OwnMCP sends no change that still waits. A change that is already at the site runs on, and a read still gets its answer.",
    "",
    "After a person's yes to a second copy of a change, the program repeats the call with `repeatOf`, the attempt the answer named, in place of `intentId`. A new `intentId` is never that yes.",
    "",
    "OwnMCP reads `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `GROK_HOME` from the environment of its app, not from the terminal that runs `client connect`. An app that starts when the user signs in to the computer has no variable that is set only in a terminal, so OwnMCP uses the default folder. On Windows the same is true for an app that a command starts.",
    "",
    "`client connect` creates a missing personal file only where every copy of the program that it finds reports a build with an observed row of a passing `creation` on that system and filesystem, and `client undo` removes its own file only where every copy has one of a passing `removal`. In every other case both let the program change its own settings: Claude Code through `claude mcp add` and `claude mcp remove`, Codex through `codex app-server`, Antigravity through `agy mcp add` and `agy mcp remove`. That needs an observed row of a passing `vendorWrite` on that system. A pass counts for its build and every later one. OwnMCP first tests its own command, reads the file again after each change, and names every other entry that is missing or different. Without such a row, and where the write changes nothing, both return the documented step for the user. They also return it for a settings file that this user may not write, for a Codex file that has its servers in an inline table or in dotted keys at the top, for an Antigravity file with a comment or a comma before a closing bracket and for one that is a link, and for an own entry in Codex that is an inline table or holds a table or a comment. `client undo` returns it too when the own entry holds more than OwnMCP writes. A copy is an executable at a place that this page lists, or the first one in an absolute folder on the login path. A copy at any other place, such as an nvm folder, stays unseen.",
    "",
    "Known behaviour of the programs, measured on 24 December 2026:",
    "",
    "- `claude mcp remove` removes the entry that has the name when the command runs, whatever it holds. It took 50 to 600 ms. OwnMCP looks at the entry right before it, so an entry that takes the name in between is removed.",
    "- Claude Code keeps copies of its own settings file in the folder `~/.claude/backups`, the 5 newest. OwnMCP keeps none.",
    "- `agy mcp add` replaces an entry of the same name without a question, and writes the file again without its comments, and puts a file in the place of a link. Measured on 1 January 2027 with 1.6.7. OwnMCP looks at the entry right before it, so an entry that takes the name in between is replaced.",
    "- Antigravity in the terminal and the Antigravity desktop app read the same file. The app 2.43.1 reads it when it starts, and started its server before anyone signed in to Google. A call of a tool in the app is not tried yet. Antigravity IDE 2.10.0 started no server of that file without that sign-in, so this page does not name it.",
    "- Codex writes `config.toml` with LF line ends and without a byte order mark, also when the file had CRLF or one before.",
    "- The Claude app 20.3155.1 on Windows shows the file of `client connect` with a warning about access to everything on the computer, and asks twice before it installs it. It has the extension under Settings, Desktop app, Extensions. This was measured on 26 December 2026. The installation on macOS and a read of an account in the Claude app are not tried yet.",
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

export const renderSignals = (evidence: Evidence) => `${JSON.stringify(checkedSignalsIn(evidence), null, 2)}\n`;

export const writeClientsDocuments = async (evidence: Evidence) => {
  await Bun.write(clientsDocumentFile, renderClientsDocument(evidence));
  await Bun.write(qualifiedFile, renderQualified(evidence));
  await Bun.write(signalsFile, renderSignals(evidence));
};

if (import.meta.main) await writeClientsDocuments(await readEvidence());
