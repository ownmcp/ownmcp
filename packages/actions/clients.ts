import { Unconfirmed } from "@ownmcp.dev/contracts/grant";
import { ProfileId } from "@ownmcp.dev/contracts/profile";
import { orUnlisted } from "@ownmcp.dev/contracts/unlisted";
import { Schema } from "effect";

export const systems = ["darwin", "linux", "win32"] as const;

export type System = (typeof systems)[number];

type BaseOf = {
  readonly darwin: "home" | "root";
  readonly linux: "home" | "root";
  readonly win32: "home" | "localAppData" | "appData" | "programFiles";
};

export type Base = BaseOf[System];

export type Place<S extends System = System> = readonly [BaseOf[S], ...string[]];

export const signalKinds = ["bundle", "package", "executable", "loginPath"] as const;

export type SignalKind = (typeof signalKinds)[number];

type Located<S extends System> =
  | (S extends "darwin" ? { readonly kind: "bundle"; readonly at: Place<S> } : never)
  | (S extends "win32" ? { readonly kind: "package"; readonly at: Place<S> } : never)
  | { readonly kind: "executable"; readonly at: Place<S> }
  | { readonly kind: "loginPath"; readonly name: string; readonly behind?: ReadonlyArray<string> };

export type Signal<S extends System = System> = Located<S> & { readonly installPage?: `https://${string}` };

export type Variable = "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | "GROK_HOME";

export type Destination<S extends System = System> = { readonly at: Place<S>; readonly override?: { readonly variable: Variable; readonly file: string } };

export type OsSetup<S extends System = System> = { readonly signals: ReadonlyArray<Signal<S>>; readonly destination: Destination<S>; readonly readOnly?: ReadonlyArray<Place<S>>; readonly extensions?: ReadonlyArray<Place<S>> };

const baseNames: { readonly [S in System]: { readonly [B in Base]?: string } } = {
  darwin: { home: "~", root: "" },
  linux: { home: "~", root: "" },
  win32: { home: "%USERPROFILE%", localAppData: "%LOCALAPPDATA%", appData: "%APPDATA%", programFiles: "%ProgramFiles%" },
};

export const separators: { readonly [S in System]: string } = { darwin: "/", linux: "/", win32: "\\" };

export const placeText = (system: System, [base, ...segments]: Place) => [baseNames[system][base] ?? base, ...segments].join(separators[system]);

export const signalText = (system: System, signal: Signal) => (signal.kind === "loginPath" ? signal.name : placeText(system, signal.at));

export const alias = "ownmcp";

export type Format = { readonly format: "json" | "jsonc"; readonly key: readonly ["mcpServers", typeof alias] } | { readonly format: "toml"; readonly key: readonly ["mcp_servers", typeof alias] };

export type Launch = { readonly command: string; readonly args: ReadonlyArray<string> };

export const launchOf = (command: string, profile: string, installation: string): Launch => ({ command, args: ["--client-profile", profile, "--installation", installation] });

export const httpRouteOf = (address: string, installation: string) => `${address.replace(/\/+$/u, "")}/installations/${installation}/mcp`;

type Entry = { readonly [name: string]: Schema.Json };

export type Entries = { readonly stdio: (launch: Launch) => Entry; readonly http?: (url: string) => Entry };

export type Commands = {
  readonly add: { readonly stdio: (launch: Launch) => ReadonlyArray<string>; readonly http?: (url: string) => ReadonlyArray<string> };
  readonly remove: ReadonlyArray<string>;
  readonly overwrites?: true;
  readonly replacesLink?: true;
};

export type Group = "device" | "phoneAndWeb";

export type Version = { readonly args: ReadonlyArray<string>; readonly build: RegExp };

type Shown = { readonly id: string; readonly name: string; readonly surface: string; readonly logo: `logos/${string}.svg`; readonly group: Group };

export type LocalClient = Shown & {
  readonly setup: "local";
  readonly format: Format;
  readonly entries: Entries;
  readonly commands?: Commands;
  readonly writer?: "commands" | "appServer";
  readonly version?: Version;
  readonly unsupported?: { readonly through: string };
  readonly after: string;
  readonly back: string | null;
  readonly systems: { readonly [S in System]: OsSetup<S> };
};

export type AddressClient = Shown & { readonly setup: "address"; readonly explanation: string; readonly systems?: never };

type Client = LocalClient | AddressClient;

const json = { format: "json", key: ["mcpServers", alias] } as const;

const jsonc = { format: "jsonc", key: ["mcpServers", alias] } as const;

const toml = { format: "toml", key: ["mcp_servers", alias] } as const;

const commandAndArgs = ({ command, args }: Launch): Entry => ({ command, args: [...args] });

const urlOnly = (url: string): Entry => ({ url });

const bundles = (name: string) => [
  { kind: "bundle", at: ["root", "Applications", name] },
  { kind: "bundle", at: ["home", "Applications", name] },
] as const;

const executables = (name: string, installPage: `https://${string}`, ...folders: ReadonlyArray<Place<"darwin" | "linux">>) =>
  folders.map(([base, ...segments]) => ({ kind: "executable", at: [base, ...segments, name], installPage }) as const satisfies Signal<"darwin"> & Signal<"linux">);

const localBin = ["home", ".local", "bin"] as const;

const grokBin = ["home", ".grok", "bin"] as const;

const usrLocalBin = ["root", "usr", "local", "bin"] as const;

const usrBin = ["root", "usr", "bin"] as const;

const packageManagerBins = [["root", "opt", "homebrew", "bin"], usrLocalBin] as const;

const winGetLinks = ["localAppData", "Microsoft", "WinGet", "Links"] as const;

const claudeCodeSetup = "https://code.claude.com/docs/en/setup";

const codexReadme = "https://github.com/openai/codex/blob/main/README.md";

const codexPrograms = ["node_modules/@openai/codex/node_modules/@openai", "node_modules/@openai"].flatMap((folder) =>
  [["x64", "x86_64"], ["arm64", "aarch64"]].map(([arch, target]) => `${folder}/codex-win32-${arch}/vendor/${target}-pc-windows-msvc/bin/codex.exe`),
);

const antigravitySetup = "https://antigravity.google/download";

const grokInstall = "https://docs.grok.com/build/overview";

const antigravityServers = ["home", ".gemini", "config", "mcp_config.json"] as const;

export const editorRefusal = "OwnMCP does not work with its code editor yet";

export const clients = [
  {
    id: "claude-desktop",
    name: "Claude",
    surface: "Desktop app",
    logo: "logos/claude.svg",
    group: "device",
    setup: "local",
    format: json,
    entries: { stdio: commandAndArgs },
    after: "Quit Claude completely, then open it again.",
    back: null,
    systems: {
      darwin: {
        signals: bundles("Claude.app"),
        destination: { at: ["home", "Library", "Application Support", "Claude", "claude_desktop_config.json"] },
        extensions: [["home", "Library", "Application Support", "Claude", "Claude Extensions"]],
      },
      linux: {
        signals: [{ kind: "executable", at: ["root", "usr", "bin", "claude-desktop"] }, { kind: "loginPath", name: "claude-desktop" }],
        destination: { at: ["home", ".config", "Claude", "claude_desktop_config.json"] },
      },
      win32: {
        signals: [
          { kind: "package", at: ["localAppData", "Packages", "Claude_pzs8sxrjxfjjc"] },
          { kind: "executable", at: ["localAppData", "AnthropicClaude", "claude.exe"] },
        ],
        destination: { at: ["appData", "Claude", "claude_desktop_config.json"] },
        readOnly: [["localAppData", "Claude-Data", "claude_pzs8sxrjxfjjc", "claude_desktop_config.json"]],
        extensions: [
          ["appData", "Claude", "Claude Extensions"],
          ["localAppData", "Claude-Data", "claude_pzs8sxrjxfjjc", "Claude Extensions"],
        ],
      },
    },
  },
  {
    id: "claude-code",
    name: "Claude Code",
    surface: "For coding",
    logo: "logos/claude-code.svg",
    group: "device",
    setup: "local",
    format: json,
    entries: { stdio: (launch) => ({ type: "stdio", ...commandAndArgs(launch) }), http: (url) => ({ type: "http", url }) },
    commands: {
      add: {
        stdio: ({ command, args }) => ["claude", "mcp", "add", "--transport", "stdio", "--scope", "user", alias, "--", command, ...args],
        http: (url) => ["claude", "mcp", "add", "--transport", "http", "--scope", "user", alias, url],
      },
      remove: ["claude", "mcp", "remove", alias, "--scope", "user"],
    },
    writer: "commands",
    version: { args: ["--version"], build: /^(\S+) \(Claude Code\)$/mu },
    after: "Start a new Claude Code session, then run /mcp to see OwnMCP.",
    back: null,
    systems: {
      darwin: {
        signals: [...executables("claude", claudeCodeSetup, localBin, ...packageManagerBins), { kind: "loginPath", name: "claude" }],
        destination: { at: ["home", ".claude.json"], override: { variable: "CLAUDE_CONFIG_DIR", file: ".claude.json" } },
      },
      linux: {
        signals: [...executables("claude", claudeCodeSetup, localBin, usrLocalBin, usrBin), { kind: "loginPath", name: "claude" }],
        destination: { at: ["home", ".claude.json"], override: { variable: "CLAUDE_CONFIG_DIR", file: ".claude.json" } },
      },
      win32: {
        signals: [{ kind: "executable", at: ["home", ".local", "bin", "claude.exe"] }, { kind: "executable", at: [...winGetLinks, "claude.exe"] }, { kind: "loginPath", name: "claude.exe" }, { kind: "loginPath", name: "claude.cmd", behind: ["node_modules/@anthropic-ai/claude-code/bin/claude.exe"] }],
        destination: { at: ["home", ".claude.json"], override: { variable: "CLAUDE_CONFIG_DIR", file: ".claude.json" } },
      },
    },
  },
  {
    id: "grok-build",
    name: "Grok Build",
    surface: "Code editor",
    logo: "logos/grok.svg",
    group: "device",
    setup: "local",
    format: json,
    entries: { stdio: commandAndArgs, http: urlOnly },
    after: "Restart Grok Build.",
    back: null,
    systems: {
      darwin: { signals: [...bundles("Grok Build.app"), ...bundles("Cursor.app")], destination: { at: ["home", ".cursor", "mcp.json"] } },
      linux: {
        signals: [{ kind: "executable", at: ["root", "usr", "share", "cursor", "cursor"] }],
        destination: { at: ["home", ".cursor", "mcp.json"] },
      },
      win32: {
        signals: [
          { kind: "executable", at: ["localAppData", "Programs", "cursor", "Cursor.exe"] },
          { kind: "executable", at: ["programFiles", "cursor", "Cursor.exe"] },
        ],
        destination: { at: ["home", ".cursor", "mcp.json"] },
      },
    },
  },
  {
    id: "codex-cli",
    name: "Codex",
    surface: "Terminal",
    logo: "logos/openai.svg",
    group: "device",
    setup: "local",
    format: toml,
    entries: { stdio: commandAndArgs, http: urlOnly },
    commands: {
      add: { stdio: ({ command, args }) => ["codex", "mcp", "add", alias, "--", command, ...args], http: (url) => ["codex", "mcp", "add", alias, "--url", url] },
      remove: ["codex", "mcp", "remove", alias],
      overwrites: true,
    },
    writer: "appServer",
    version: { args: ["--version"], build: /^codex-cli (\S+)$/mu },
    after: "Start a new Codex session.",
    back: "To use OwnMCP in Codex again, start a new chat there.",
    systems: {
      darwin: { signals: [...executables("codex", codexReadme, localBin, ...packageManagerBins), { kind: "loginPath", name: "codex" }], destination: { at: ["home", ".codex", "config.toml"], override: { variable: "CODEX_HOME", file: "config.toml" } } },
      linux: { signals: [...executables("codex", codexReadme, localBin, usrLocalBin), { kind: "loginPath", name: "codex" }], destination: { at: ["home", ".codex", "config.toml"], override: { variable: "CODEX_HOME", file: "config.toml" } } },
      win32: {
        signals: [
          { kind: "executable", at: ["localAppData", "Programs", "OpenAI", "Codex", "bin", "codex.exe"] },
          { kind: "executable", at: [...winGetLinks, "codex.exe"] },
          { kind: "loginPath", name: "codex.exe" },
          { kind: "loginPath", name: "codex.cmd", behind: codexPrograms },
        ],
        destination: { at: ["home", ".codex", "config.toml"], override: { variable: "CODEX_HOME", file: "config.toml" } },
      },
    },
  },
  {
    id: "codex-desktop",
    name: "Codex",
    surface: "ChatGPT desktop app",
    logo: "logos/openai.svg",
    group: "device",
    setup: "local",
    format: toml,
    entries: { stdio: commandAndArgs, http: urlOnly },
    after: "In ChatGPT, open Settings, then MCP servers, and select Restart.",
    back: "To use OwnMCP in Codex again, start a new chat there.",
    systems: {
      darwin: { signals: [...bundles("ChatGPT.app"), ...bundles("Codex.app")], destination: { at: ["home", ".codex", "config.toml"], override: { variable: "CODEX_HOME", file: "config.toml" } } },
      linux: { signals: [{ kind: "loginPath", name: "chatgpt" }], destination: { at: ["home", ".codex", "config.toml"], override: { variable: "CODEX_HOME", file: "config.toml" } } },
      win32: { signals: [], destination: { at: ["home", ".codex", "config.toml"], override: { variable: "CODEX_HOME", file: "config.toml" } } },
    },
  },
  {
    id: "antigravity-cli",
    name: "Antigravity",
    surface: "Terminal",
    logo: "logos/antigravity.svg",
    group: "device",
    setup: "local",
    format: jsonc,
    entries: { stdio: commandAndArgs, http: (url) => ({ serverUrl: url }) },
    commands: {
      add: { stdio: ({ command, args }) => ["agy", "mcp", "add", alias, "--", command, ...args], http: (url) => ["agy", "mcp", "add", alias, url] },
      remove: ["agy", "mcp", "remove", alias],
      overwrites: true,
      replacesLink: true,
    },
    writer: "commands",
    version: { args: ["--version"], build: /^(\d+\.\d+\.\d+\S*)$/mu },
    after: "Start a new Antigravity session. Antigravity asks you before it uses a tool.",
    back: null,
    systems: {
      darwin: { signals: [...executables("agy", antigravitySetup, localBin), { kind: "loginPath", name: "agy" }], destination: { at: antigravityServers } },
      linux: { signals: [...executables("agy", antigravitySetup, localBin), { kind: "loginPath", name: "agy" }], destination: { at: antigravityServers } },
      win32: { signals: [{ kind: "executable", at: ["localAppData", "agy", "bin", "agy.exe"] }, { kind: "loginPath", name: "agy.exe" }], destination: { at: antigravityServers } },
    },
  },
  {
    id: "antigravity-desktop",
    name: "Antigravity",
    surface: "Desktop app",
    logo: "logos/antigravity.svg",
    group: "device",
    setup: "local",
    format: jsonc,
    entries: { stdio: commandAndArgs, http: (url) => ({ serverUrl: url }) },
    after: "Quit Antigravity completely, then open it again.",
    back: null,
    systems: {
      darwin: { signals: bundles("Antigravity.app"), destination: { at: antigravityServers } },
      linux: { signals: [{ kind: "executable", at: ["root", "opt", "Antigravity", "antigravity-app"] }, { kind: "loginPath", name: "antigravity-app" }], destination: { at: antigravityServers } },
      win32: { signals: [{ kind: "executable", at: ["localAppData", "Programs", "Antigravity", "Antigravity.exe"] }], destination: { at: antigravityServers } },
    },
  },
  {
    id: "grok-terminal",
    name: "Grok Build",
    surface: "Terminal",
    logo: "logos/grok.svg",
    group: "device",
    setup: "local",
    format: toml,
    entries: { stdio: commandAndArgs, http: urlOnly },
    commands: {
      add: { stdio: ({ command, args }) => ["grok", "mcp", "add", alias, "--", command, ...args], http: (url) => ["grok", "mcp", "add", "--transport", "http", alias, url] },
      remove: ["grok", "mcp", "remove", alias],
    },
    version: { args: ["version"], build: /^grok (\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?) /mu },
    unsupported: { through: "2.0.25" },
    after: "In grok, open /mcps and press r.",
    back: null,
    systems: {
      darwin: { signals: [...executables("grok", grokInstall, grokBin, localBin, ...packageManagerBins), { kind: "loginPath", name: "grok" }], destination: { at: ["home", ".grok", "config.toml"], override: { variable: "GROK_HOME", file: "config.toml" } } },
      linux: { signals: [...executables("grok", grokInstall, grokBin, localBin), { kind: "loginPath", name: "grok" }], destination: { at: ["home", ".grok", "config.toml"], override: { variable: "GROK_HOME", file: "config.toml" } } },
      win32: { signals: [{ kind: "executable", at: ["home", ".grok", "bin", "grok.exe"] }, { kind: "loginPath", name: "grok.exe" }], destination: { at: ["home", ".grok", "config.toml"], override: { variable: "GROK_HOME", file: "config.toml" } } },
    },
  },
  {
    id: "other",
    name: "Other assistant",
    surface: "Custom server address",
    logo: "logos/assistant.svg",
    group: "phoneAndWeb",
    setup: "address",
    explanation: "Paste this address into an assistant that takes a custom server address, speaks MCP 2026-07-28 over Streamable HTTP and signs in to the relay with OAuth.",
  },
] as const satisfies ReadonlyArray<Client>;

type Listed = (typeof clients)[number];

export type ClientId = Listed["id"];

export type LocalDefinition = Extract<Listed, { readonly setup: "local" }>;

export const localClients = clients.filter((client): client is LocalDefinition => client.setup === "local");

const LocalClientId = Schema.Literals(localClients.map(({ id }) => id));

const ClientAnswered = orUnlisted(LocalClientId);

export const Detected = Schema.Union([
  Schema.Struct({ client: ClientAnswered, status: Schema.Literal("found"), signal: Schema.Literals(signalKinds) }),
  Schema.Struct({ client: ClientAnswered, status: Schema.Literals(["not found", "unknown"]) }),
]);

export type Detected = typeof Detected.Type;

export const protocolRevision = "2026-07-28";

const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));

const Observation = Schema.Struct({
  outcome: Schema.optionalKey(Schema.Literals(["passed", "failed"])),
  revision: Schema.optionalKey(Schema.Union([Day, Schema.Literal("earlier")])),
  detail: Schema.optionalKey(Schema.String),
});

const unobserved = Schema.optionalKey(Observation);

const Observations = Schema.Struct({
  detection: unobserved,
  settingsFile: unobserved,
  configuration: unobserved,
  creation: unobserved,
  removal: unobserved,
  vendorWrite: unobserved,
  attach: unobserved,
  oauthIdentity: unobserved,
  firstMethod: unobserved,
  list: unobserved,
  chatCall: unobserved,
  fixtureRead: unobserved,
  markedWrite: unobserved,
});

const Features = Schema.Struct({
  listChange: unobserved,
  feedAcknowledgement: unobserved,
  feedDelivery: unobserved,
  hostRefresh: unobserved,
  appsMount: unobserved,
  textFallback: unobserved,
  writePolicy: unobserved,
});

export const EvidenceRow = Schema.Struct({
  client: Schema.Literals(clients.map(({ id }) => id)),
  class: Schema.Literals(["observed", "synthetic", "vendor-declared"]),
  run: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/u))),
  observedOn: Day,
  build: Schema.optionalKey(Schema.String),
  system: Schema.optionalKey(Schema.Literals(systems)),
  filesystem: Schema.optionalKey(Schema.String),
  surface: Schema.optionalKey(Schema.String),
  channel: Schema.optionalKey(Schema.String),
  route: Schema.optionalKey(Schema.Literals(["localStdio", "deviceHttp", "relayHttp", "privateNetwork", "hosted"])),
  scope: Schema.optionalKey(Schema.Literal("personal")),
  tier: Schema.optionalKey(Schema.String),
  runtime: Schema.optionalKey(Schema.String),
  settings: Schema.optionalKey(Schema.String),
  foundBy: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  observations: Observations,
  features: Features,
});

export type EvidenceRow = typeof EvidenceRow.Type;

export const Evidence = Schema.Struct({
  rows: Schema.Array(EvidenceRow.check(Schema.makeFilter((row) => row.class !== "synthetic" || row.run !== undefined || "A synthetic row names the run that recorded it."))),
});

export type Evidence = typeof Evidence.Type;

export type Verdict = "unverified" | "notSupported" | "observed";

const reachedRevision = (row: EvidenceRow) => row.observations.firstMethod?.revision;

export const verdictOf = (rows: ReadonlyArray<EvidenceRow>): Verdict => {
  const observed = rows.filter((row) => row.class === "observed");
  const current = observed.filter((row) => reachedRevision(row) === protocolRevision);
  if (current.length > 0) {
    const passed = current.some(({ observations: { fixtureRead } }) => fixtureRead?.outcome === "passed" && (fixtureRead.revision === undefined || fixtureRead.revision === protocolRevision));
    return passed ? "observed" : "unverified";
  }
  const revisions = observed.map(reachedRevision);
  return revisions.some((revision) => revision === "earlier" || (revision !== undefined && revision < protocolRevision)) ? "notSupported" : "unverified";
};

export const CheckedSignal = Schema.Struct({ client: LocalClientId, system: Schema.Literals(systems), signal: Schema.String });

export type CheckedSignal = typeof CheckedSignal.Type;

const isCheckedSignal = Schema.is(CheckedSignal);

export const checkedSignalsIn = ({ rows }: Evidence): ReadonlyArray<CheckedSignal> => {
  const found = rows.flatMap(({ client, system, class: kind, foundBy = [], observations: { detection } }) =>
    kind === "observed" && detection?.outcome === "passed" ? foundBy.map((signal) => ({ client, system, signal })).filter(isCheckedSignal) : [],
  );
  return found.filter((each, index) => found.findIndex((other) => other.client === each.client && other.system === each.system && other.signal === each.signal) === index);
};

export const fileOperations = ["creation", "removal"] as const;

export type Operation = (typeof fileOperations)[number] | "vendorWrite" | "accountRead";

export const QualifiedOperation = Schema.Struct({
  client: LocalClientId,
  build: Schema.String,
  system: Schema.Literals(systems),
  filesystem: Schema.optionalKey(Schema.String),
  route: Schema.Literal("localStdio"),
  scope: Schema.Literal("personal"),
  operation: Schema.Literals([...fileOperations, "vendorWrite", "accountRead"]),
  date: Day,
});

export type QualifiedOperation = typeof QualifiedOperation.Type;

export const unknownFilesystem = "unknown";

const isQualified = Schema.is(QualifiedOperation);

export const qualifiedIn = ({ rows }: Evidence): ReadonlyArray<QualifiedOperation> =>
  rows
    .filter((row) => row.class === "observed")
    .flatMap((row) => {
      const { client, build, system, filesystem, route, scope, observedOn: date, observations } = row;
      return [
        ...(filesystem === undefined || filesystem === unknownFilesystem ? [] : fileOperations.flatMap((operation) => (observations[operation]?.outcome === "passed" ? [{ client, build, system, filesystem, route, scope, operation, date }] : []))),
        ...(observations.vendorWrite?.outcome === "passed" ? [{ client, build, system, route, scope, operation: "vendorWrite", date }] : []),
        ...(verdictOf([row]) === "observed" ? [{ client, build, system, route, scope, operation: "accountRead", date }] : []),
      ];
    })
    .filter(isQualified);

export const isOffered = (qualified: ReadonlyArray<QualifiedOperation>, client: string, system: System) => qualified.some((row) => row.client === client && row.system === system && row.operation === "accountRead");

export const qualifiedBuilds = (qualified: ReadonlyArray<QualifiedOperation>, wanted: Omit<QualifiedOperation, "client" | "build" | "date"> & { readonly client: string }) =>
  qualified.flatMap((row) =>
    row.client === wanted.client && row.system === wanted.system && row.filesystem === wanted.filesystem && row.route === wanted.route && row.scope === wanted.scope && row.operation === wanted.operation ? [row.build] : [],
  );

export const ConnectRequest = Schema.Struct({
  client: LocalClientId,
  profile: Schema.optionalKey(ProfileId.annotate({ description: "Chooses a new or existing OwnMCP profile that sets what this assistant can use (defaults to its last profile, or the client name on first connect)." })),
  others: Schema.optionalKey(Schema.Boolean.annotate({ description: "Set to true to give disconnected assistants whose settings still name this profile, or cannot be read, their access back too. Otherwise nothing changes when there is one, and the answer names them." })),
});

export const UndoRequest = Schema.Struct({
  client: LocalClientId,
  others: Schema.optionalKey(Schema.Boolean.annotate({ description: "Set to true to disconnect the other assistants on the same profile too and to remove the entries of OwnMCP from their settings. Otherwise nothing changes when there is one, and the answer names them." })),
});

export const Step = Schema.Struct({
  kind: Schema.Literals(["add", "remove"]),
  key: Schema.String,
  entry: Schema.optionalKey(Schema.String),
  place: Schema.optionalKey(Schema.Literals(["whole_file", "start_of_file", "start_of_servers"])),
  commandBefore: Schema.optionalKey(Schema.Array(Schema.String)),
  command: Schema.optionalKey(Schema.Array(Schema.String)),
  after: Schema.String,
});

export type Step = typeof Step.Type;

export const Registration = Schema.Union([
  Schema.Struct({ state: Schema.Literal("valid"), profile: ProfileId }),
  Schema.Struct({ state: Schema.Literal("other_installation"), profile: ProfileId, step: Step }),
  Schema.Struct({ state: Schema.Literal("needs_version_after"), build: Schema.String, profile: ProfileId }),
  Schema.Struct({ state: Schema.Literal("not_answering"), waits: Schema.Literals(["connect", "undo"]), destination: Schema.String }),
  Schema.Struct({ state: Schema.Literals(["changed", "absent", "unknown"]) }),
]);

export type Registration = typeof Registration.Type;

export const AccountStore = Schema.Literals(["ready", "locked", "key_missing", "unreadable", "unknown"]);

export const Setup = Schema.Struct({
  clients: Schema.Array(Schema.Struct({ client: ClientAnswered, registration: Registration })),
  accounts: Schema.optionalKey(
    Schema.Array(Schema.Struct({ account: Schema.String, session: Schema.Literals(["signed_in", "signed_out", "unknown"]), store: AccountStore })),
  ),
  relay: Schema.Literal("not_configured"),
  deletedTextLeft: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});

export type Setup = typeof Setup.Type;

export const observedKinds = ["absent", "own_fingerprint", "foreign_entry", "unreadable"] as const;

export type ObservedKind = (typeof observedKinds)[number];

export const managedReasons = ["existing_file", "missing_directory", "no_qualified_operation", "shared_file", "replacement", "extension"] as const;

export type ManagedReason = (typeof managedReasons)[number];

const Affected = { changed: Schema.optionalKey(Schema.Array(Schema.String)) };

const Unresolved = Schema.Struct({ state: Schema.Literal("unresolved"), operation: Schema.String, destination: Schema.String, observed: Schema.Literals(observedKinds), step: Step, ...Affected });

const Kept = { destination: Schema.String, reason: Schema.Literals(managedReasons), step: Step };

const Managed = { state: Schema.Literal("client_managed"), ...Kept, ...Affected };

const Registered = { receipt: Schema.String, destination: Schema.String, readiness: Schema.Literal("unverified"), next: Schema.String };

const Access = { profile: Schema.optionalKey(ProfileId), withoutAccess: Schema.optionalKey(ProfileId), alsoConnected: Schema.optionalKey(Schema.Array(Schema.String)) };

export const Connected = Schema.Union([
  Schema.Struct({ state: Schema.Literal("applied"), ...Registered, ...Access, ...Affected }),
  Schema.Struct({ state: Schema.Literal("already_registered"), ...Registered, ...Access }),
  Schema.Struct({ state: Schema.Literal("already_configured"), destination: Schema.String, ...Access }),
  Schema.Struct({ state: Schema.Literal("not_supported"), build: Schema.String, ...Unconfirmed }),
  Schema.Struct({ ...Managed, ...Access }),
  Schema.Struct({ ...Unresolved.fields, ...Unconfirmed }),
]);

export type Connected = typeof Connected.Type;

const removed = { state: Schema.Literal("removed"), receipt: Schema.optionalKey(Schema.String), destination: Schema.String, ...Affected };

const alreadyAbsent = { state: Schema.Literal("already_absent"), destination: Schema.String, receipt: Schema.optionalKey(Schema.String) };

const uncertainReasons = ["changed", "unreadable"] as const;

export type UncertainReason = (typeof uncertainReasons)[number];

const AlsoThere = Schema.Struct(Kept);

export type AlsoThere = typeof AlsoThere.Type;

const Beside = { alsoLeft: Schema.optionalKey(Schema.Literals(uncertainReasons)), alsoThere: Schema.optionalKey(Schema.Array(AlsoThere)) };

const stillThere = { ...Managed, receipt: Schema.optionalKey(Schema.String), ...Beside };

const unfinished = { ...Unresolved.fields, ...Beside };

export const Undone = Schema.Union([Schema.Struct(removed), Schema.Struct(alreadyAbsent), Schema.Struct(stillThere), Schema.Struct(unfinished)]);

export type Undone = typeof Undone.Type;

const leftReasons = [...uncertainReasons, "failed"] as const;

export type LeftReason = (typeof leftReasons)[number];

const OtherEntry = Schema.Struct({ client: Schema.String, entry: Schema.Literals(["gone", "left", "extension", "changed", "unsure"]), destination: Schema.optionalKey(Schema.String), ...Affected });

export type OtherEntry = typeof OtherEntry.Type;

const endedToo = { alsoDisconnected: Schema.optionalKey(Schema.Array(Schema.String)), otherEntries: Schema.optionalKey(Schema.Array(OtherEntry)), closedProfile: Schema.optionalKey(ProfileId), maybeByHand: Schema.optionalKey(ProfileId), ...Unconfirmed };

export const Disconnected = Schema.Union([
  Schema.Struct({ ...removed, ...endedToo }),
  Schema.Struct({ ...alreadyAbsent, ...endedToo }),
  Schema.Struct({ ...stillThere, ...endedToo }),
  Schema.Struct({ ...unfinished, ...endedToo }),
  Schema.Struct({ state: Schema.Literal("entry_left"), reason: Schema.Literals(leftReasons), ...endedToo }),
]);

export type Disconnected = typeof Disconnected.Type;
