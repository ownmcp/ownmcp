import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { ChildProcess as NodeProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { type EvidenceRow, type LocalClient, localClients, type QualifiedOperation } from "@ownmcp.dev/actions/clients";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { evidenceFile, readEvidence, writeClientsDocuments } from "../../../packages/actions/clients-document.ts";
import { Deferred, Effect, Fiber, Option, Result } from "effect";
import type { Configurator, Point } from "../src/clients/configurator.ts";
import { installationFile } from "../src/clients/installation.ts";
import { journalFiles, openJournal } from "../src/clients/journal.ts";
import { buildsOf, filesystemOf, journalIn, osUserOf, qualifiedBy } from "../src/clients/layer.ts";
import { answersItself } from "../src/clients/programs.ts";
import { system } from "../src/system.ts";
import { daclOf, othersIn } from "../src/windows/acl.ts";
import { currentUserSid } from "../src/windows/pipe.ts";
import {
  alwaysAnswers,
  bytesOf,
  configuratorIn,
  connectIn,
  definition,
  destinationIn,
  installationOf,
  installVendor,
  type Options,
  type Outcome,
  outcomeOf,
  prepareDirectory,
  reconcileIn,
  type Root,
  rootIn,
  undoIn,
  using,
  vendorCalls,
  type VendorClient,
} from "./configurator-fixture.ts";
import { scratch } from "./harness.ts";
import { dropRestoreRight } from "./ordinary-rights.ts";

const posix = system !== "win32";

const otherId = "abcdefghijklmnopqrstuvwxyz";

type Observation = "configuration" | "creation" | "removal";

const results = new Map<string, Map<Observation, boolean>>();

const noted = (clients: ReadonlyArray<string>, observations: ReadonlyArray<Observation>, passed: boolean) => {
  for (const client of clients) {
    const recorded = results.get(client) ?? new Map<Observation, boolean>();
    for (const observation of observations) recorded.set(observation, passed);
    results.set(client, recorded);
  }
};

const expectedEntry = (where: Root, client: LocalClient) => {
  const args = ["--client-profile", "default", "--installation", installationOf(where)];
  return client.id === "claude-code" ? { type: "stdio", command: where.command, args } : { command: where.command, args };
};

const decoded = (client: LocalClient, text: string): unknown => (client.format.format === "toml" ? Bun.TOML.parse(text) : JSON.parse(text));

const stateOf = (outcome: Outcome) => ("ok" in outcome && typeof outcome.ok === "object" && outcome.ok !== null && "state" in outcome.ok ? outcome.ok.state : "error" in outcome ? outcome.error._tag : "unknown");

const field = (outcome: Outcome, name: string) => ("ok" in outcome && typeof outcome.ok === "object" && outcome.ok !== null && name in outcome.ok ? Reflect.get(outcome.ok, name) : undefined);

const leftovers = (file: string) => (fs.existsSync(path.dirname(file)) ? fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".ownmcp-")) : []);

const modeOf = (file: string) => fs.statSync(file).mode & 0o777;

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const moved = (root: string) => ({ CODEX_HOME: path.join(root, "codex home"), GROK_HOME: path.join(root, "grok home") });

describe("the personal formats in two fixture roots", () => {
  const shared = ["codex-cli", "codex-desktop", "grok-terminal"] as const;

  const placesIn = (where: Root) => Object.fromEntries(shared.map((id) => [id, destinationIn(where, definition(id))]));

  const expectedPlaces = (where: Root, variables: boolean) => ({
    "codex-cli": variables ? path.join(where.root, "codex home", "config.toml") : path.join(where.root, "home", ".codex", "config.toml"),
    "codex-desktop": variables ? path.join(where.root, "codex home", "config.toml") : path.join(where.root, "home", ".codex", "config.toml"),
    "grok-terminal": variables ? path.join(where.root, "grok home", "config.toml") : path.join(where.root, "home", ".grok", "config.toml"),
  });

  const connectAll = async (where: Root) => {
    for (const client of localClients) prepareDirectory(where, client);
    const outcomes: Array<readonly [string, unknown]> = [];
    for (const client of localClients) outcomes.push([client.id, stateOf(await connectIn(where, client.id))]);
    return Object.fromEntries(outcomes);
  };

  const noteFormats = (ids: ReadonlyArray<string>, outcomes: Readonly<Record<string, unknown>>, passed: boolean) => {
    noted(ids, ["configuration"], passed);
    noted(
      ids.filter((id) => outcomes[id] === "applied"),
      ["creation"],
      passed,
    );
  };

  const filesIn = (where: Root) =>
    Object.fromEntries(
      localClients.map((client) => {
        const file = destinationIn(where, client);
        const text = bytesOf(file) ?? "";
        return [client.id, { file, entry: decoded(client, text), mode: posix ? modeOf(file) : 0o600, table: client.format.format === "toml" ? text.startsWith("[mcp_servers.ownmcp]\n") : text.startsWith("{\n") }];
      }),
    );

  const expectedFiles = (where: Root) =>
    Object.fromEntries(
      localClients.map((client) => {
        const [table, alias] = client.format.key;
        return [client.id, { file: destinationIn(where, client), entry: { [table]: { [alias]: expectedEntry(where, client) } }, mode: 0o600, table: true }];
      }),
    );

  const connected = { "claude-desktop": "applied", "claude-code": "applied", "grok-build": "applied", "codex-cli": "applied", "codex-desktop": "already_registered", "antigravity-cli": "applied", "antigravity-desktop": "already_registered", "grok-terminal": "applied" };

  test("with CODEX_HOME and GROK_HOME unset, each program gets its complete private entry at the vendor default, and both Codex readers share one registration in one config.toml", async () => {
    const where = rootIn("formats-unset");
    const outcomes = await connectAll(where);
    const seen = { outcomes, places: placesIn(where), files: filesIn(where) };
    const wanted = { outcomes: connected, places: expectedPlaces(where, false), files: expectedFiles(where) };
    noteFormats(
      localClients.map(({ id }) => id),
      outcomes,
      JSON.stringify(seen) === JSON.stringify(wanted),
    );
    expect(seen).toEqual(wanted);
  });

  test("with CODEX_HOME and GROK_HOME set to directories with spaces in a second root, both Codex readers and the Grok terminal move there and nothing reaches the defaults", async () => {
    const where = rootIn("formats-set", moved);
    const outcomes = await connectAll(where);
    const seen = {
      outcomes,
      places: placesIn(where),
      files: filesIn(where),
      defaults: [bytesOf(path.join(where.root, "home", ".codex", "config.toml")), bytesOf(path.join(where.root, "home", ".grok", "config.toml"))],
    };
    const wanted = { outcomes: connected, places: expectedPlaces(where, true), files: expectedFiles(where), defaults: [undefined, undefined] };
    noteFormats(shared, outcomes, JSON.stringify(seen) === JSON.stringify(wanted));
    expect(seen).toEqual(wanted);
  });

  test("a program that reuses the entry of another one records no creation", () => {
    expect([[...(results.get("codex-cli") ?? [])], [...(results.get("codex-desktop") ?? [])]]).toEqual([
      [
        ["configuration", true],
        ["creation", true],
      ],
      [["configuration", true]],
    ]);
  });
});

describe("the outcomes of a connect", () => {
  const foreign = (where: Root, client: LocalClient, entry: { readonly [name: string]: unknown }) =>
    client.format.format !== "toml" ? JSON.stringify({ mcpServers: { ownmcp: entry }, other: 1 }, null, 4) : `# kept\n[mcp_servers.ownmcp]\ncommand = ${JSON.stringify(entry["command"])}\nargs = ${JSON.stringify(entry["args"])}\n\n[other]\nx = 1\n`;

  type Case = { readonly name: string; readonly client: LocalClient["id"]; readonly before: (where: Root, client: LocalClient) => string | undefined; readonly expected: unknown; readonly qualified?: boolean; readonly only?: boolean };

  const cases: ReadonlyArray<Case> = [
    { name: "an equal full entry yields already_configured and no receipt", client: "claude-desktop", before: (where, client) => foreign(where, client, expectedEntry(where, client)), expected: "already_configured" },
    { name: "an equal entry with the empty env that Claude Code 2.1.333 adds yields already_configured", client: "claude-code", before: (where, client) => foreign(where, client, { ...expectedEntry(where, client), env: {} }), expected: "already_configured" },
    { name: "an equal entry with the enabled = true that Grok Build 1.0.116 adds yields already_configured", client: "grok-terminal", before: (where, client) => foreign(where, client, expectedEntry(where, client)).replace("\n\n[other]", "\nenabled = true\n\n[other]"), expected: "already_configured" },
    { name: "an equal entry that is switched off yields NameInUse", client: "grok-terminal", before: (where, client) => foreign(where, client, expectedEntry(where, client)).replace("\n\n[other]", "\nenabled = false\n\n[other]"), expected: "NameInUse" },
    { name: "an equal entry with the disabled = false that Antigravity 1.6.7 adds yields already_configured", client: "antigravity-cli", before: (where, client) => foreign(where, client, { ...expectedEntry(where, client), disabled: false }), expected: "already_configured" },
    { name: "an equal entry that Antigravity has disabled yields NameInUse", client: "antigravity-cli", before: (where, client) => foreign(where, client, { ...expectedEntry(where, client), disabled: true }), expected: "NameInUse" },
    { name: "the empty file that Antigravity creates yields the documented step", client: "antigravity-desktop", before: () => "", expected: "client_managed existing_file" },
    { name: "an Antigravity file with a comment that breaks off yields InvalidConfig", client: "antigravity-desktop", before: () => '{\n  // mine\n  "mcpServers": ', expected: "InvalidConfig malformed" },
    { name: "an Antigravity file with a comment and a key that decodes twice yields InvalidConfig", client: "antigravity-desktop", before: () => '{\n  // mine\n  "mcpServers": {}, "mcpServers": {},\n}\n', expected: "InvalidConfig duplicate_key" },
    { name: "an equal entry with a variable in its env yields already_configured", client: "claude-code", before: (where, client) => foreign(where, client, { ...expectedEntry(where, client), env: { DEBUG: "1" } }), expected: "already_configured" },
    { name: "an equal entry with a limit on its tools yields already_configured", client: "codex-cli", before: (where, client) => foreign(where, client, expectedEntry(where, client)).replace("\n\n[other]", '\nenabled_tools = ["ownmcp_status_show"]\n\n[other]'), expected: "already_configured" },
    { name: "an equal entry of another command with a variable in its env yields NameInUse", client: "claude-code", before: (where, client) => foreign(where, client, { ...expectedEntry(where, client), command: "/usr/bin/other", env: { DEBUG: "1" } }), expected: "NameInUse" },
    { name: "a different entry at the alias yields NameInUse", client: "grok-build", before: (where, client) => foreign(where, client, { command: "/usr/bin/other", args: ["serve"] }), expected: "NameInUse" },
    { name: "a different TOML table at the alias yields NameInUse", client: "codex-cli", before: (where, client) => foreign(where, client, { command: "/usr/bin/other", args: ["serve"] }), expected: "NameInUse" },
    { name: "an entry of this command for another installation yields the documented replacement", client: "claude-desktop", before: (where, client) => foreign(where, client, { command: where.command, args: ["--client-profile", "work", "--installation", otherId] }), expected: "client_managed replacement" },
    { name: "a TOML entry of this command without an installation yields the documented replacement", client: "codex-cli", before: (where, client) => foreign(where, client, { command: where.command, args: [] }), expected: "client_managed replacement" },
    { name: "an entry of this command for another installation with a variable in its env yields the documented replacement", client: "claude-code", before: (where, client) => foreign(where, client, { command: where.command, args: ["--installation", otherId], env: { DEBUG: "1" } }), expected: "client_managed replacement" },
    { name: "an entry of another command for another installation yields NameInUse", client: "grok-build", before: (where, client) => foreign(where, client, { command: "/usr/bin/other", args: ["--client-profile", "work", "--installation", otherId] }), expected: "NameInUse" },
    { name: "an entry that joins this installation and its profile to their flags yields already_configured", client: "grok-build", before: (where, client) => foreign(where, client, { command: where.command, args: ["--client-profile=default", `--installation=${installationOf(where)}`] }), expected: "already_configured" },
    ...[["--verbose"], ["--client-profile", "default"], ["--installation=other"]].map((extra): Case => ({ name: `an entry of this installation that starts with ${extra.join(" ")} beside its arguments yields NameInUse`, client: "grok-build", before: (where, client) => foreign(where, client, { command: where.command, args: ["--client-profile", "default", "--installation", installationOf(where), ...extra] }), expected: "NameInUse" })),
    { name: "an entry of this installation for another profile yields the documented replacement", client: "grok-build", before: (where, client) => foreign(where, client, { command: where.command, args: ["--client-profile", "work", "--installation", installationOf(where)] }), expected: "client_managed replacement" },
    { name: "an entry of this installation for another profile that has a variable in its env yields the documented replacement", client: "grok-build", before: (where, client) => foreign(where, client, { command: where.command, args: ["--client-profile", "work", "--installation", installationOf(where)], env: { DEBUG: "1" } }), expected: "client_managed replacement" },
    { name: "a vacant alias in an existing file yields the documented step", client: "claude-code", before: () => '{\n  "projects": {},\n  "mcpServers": { "other": { "command": "x" } }\n}\n', expected: "client_managed existing_file" },
    { name: "a malformed JSON file yields InvalidConfig", client: "claude-desktop", before: () => '{ "mcpServers": ', expected: "InvalidConfig malformed" },
    { name: "a JSON key that decodes twice yields InvalidConfig", client: "grok-build", before: () => '{ "mcpServers": {}, "mcp\\u0053ervers": {} }', expected: "InvalidConfig duplicate_key" },
    { name: "JSON with comments and a trailing comma yields InvalidConfig for unsupported syntax", client: "claude-code", before: () => '{\n  // mine\n  "mcpServers": {},\n}\n', expected: "InvalidConfig unsupported_syntax" },
    { name: "a TOML key named twice yields InvalidConfig", client: "grok-terminal", before: () => "[mcp_servers.ownmcp]\ncommand = \"a\"\ncommand = \"b\"\n", expected: "InvalidConfig duplicate_key" },
    { name: "a malformed TOML file yields InvalidConfig", client: "codex-desktop", before: () => "[mcp_servers\n", expected: "InvalidConfig malformed" },
    { name: "a missing directory yields the documented step and creates nothing", client: "grok-build", before: () => undefined, expected: "client_managed missing_directory" },
    { name: "a missing file without a qualified creation yields the documented step", client: "claude-code", before: () => undefined, expected: "client_managed no_qualified_operation", qualified: false },
  ];

  const described = (outcome: Outcome) => {
    if ("error" in outcome) return outcome.error._tag === "InvalidConfig" ? `InvalidConfig ${outcome.error.reason}` : outcome.error._tag;
    const reason = field(outcome, "reason");
    return reason === undefined ? stateOf(outcome) : `${String(stateOf(outcome))} ${String(reason)}`;
  };

  test.each(cases.map((each) => [each.name, each] as const))("%s, and every client file keeps its bytes", async (_, each) => {
    const where = rootIn("outcome");
    const client = definition(each.client);
    const file = destinationIn(where, client);
    const text = each.before(where, client);
    if (text !== undefined) write(file, text);
    else if (each.expected !== "client_managed missing_directory") prepareDirectory(where, client);
    const outcome = await connectIn(where, each.client, { qualified: each.qualified ?? true });
    expect({ outcome: described(outcome), bytes: bytesOf(file), directory: fs.existsSync(path.dirname(file)), leftovers: leftovers(file), receipt: field(outcome, "receipt") }).toEqual({
      outcome: each.expected,
      bytes: text,
      directory: each.expected !== "client_managed missing_directory",
      leftovers: [],
      receipt: undefined,
    });
  });

  test("the documented step names the key, the entry of this installation, the vendor command and the step after the write", async () => {
    const where = rootIn("outcome-step");
    prepareDirectory(where, definition("claude-code"));
    const outcome = await connectIn(where, "claude-code", { qualified: false });
    const args = ["--client-profile", "default", "--installation", installationOf(where)];
    expect(field(outcome, "step")).toEqual({
      kind: "add",
      key: "mcpServers.ownmcp",
      entry: `${JSON.stringify({ mcpServers: { ownmcp: { type: "stdio", command: where.command, args } } }, null, 2)}\n`,
      place: "whole_file",
      command: ["claude", "mcp", "add", "--transport", "stdio", "--scope", "user", "ownmcp", "--", where.command, ...args],
      after: "Start a new Claude Code session, then run /mcp to see OwnMCP.",
    });
  });

  test.skipIf(!posix)("an unreadable file yields ConfigUnreadable, and an unwritable folder yields ReadOnly with no file and no stage left", async () => {
    const where = rootIn("outcome-access");
    const unreadable = destinationIn(where, definition("claude-desktop"));
    write(unreadable, "{}");
    fs.chmodSync(unreadable, 0o000);
    const closed = destinationIn(where, definition("codex-cli"));
    fs.mkdirSync(path.dirname(closed), { recursive: true });
    fs.chmodSync(path.dirname(closed), 0o555);
    const outcomes = [await connectIn(where, "claude-desktop"), await connectIn(where, "codex-cli")];
    fs.chmodSync(unreadable, 0o600);
    fs.chmodSync(path.dirname(closed), 0o755);
    expect({ outcomes: outcomes.map(stateOf), unreadable: bytesOf(unreadable), closed: fs.readdirSync(path.dirname(closed)) }).toEqual({ outcomes: ["ConfigUnreadable", "ReadOnly"], unreadable: "{}", closed: [] });
  });
});

describe("a settings path that is no plain file", () => {
  test.skipIf(!posix)("a named pipe yields ConfigUnreadable at once and stays a named pipe", async () => {
    const where = rootIn("outcome-pipe");
    const pipe = destinationIn(where, definition("codex-cli"));
    fs.mkdirSync(path.dirname(pipe), { recursive: true });
    expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
    const writer = Bun.spawn(["sh", "-c", 'sleep 5 && : > "$0"', pipe]);
    const started = performance.now();
    const outcome = stateOf(await connectIn(where, "codex-cli"));
    const beforeWriter = performance.now() - started < 4000;
    writer.kill();
    expect({ outcome, beforeWriter, pipe: fs.lstatSync(pipe).isFIFO() }).toEqual({ outcome: "ConfigUnreadable", beforeWriter: true, pipe: true });
  });

  test.skipIf(!posix)("a link to a settings file in another folder is read through, and an entry of the user behind it is kept", async () => {
    const where = rootIn("outcome-link");
    const linked = destinationIn(where, definition("codex-cli"));
    const kept = path.join(where.root, "dotfiles", "config.toml");
    const text = '[mcp_servers.ownmcp]\ncommand = "/opt/other"\n';
    write(kept, text);
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.symlinkSync(kept, linked);
    expect({ outcome: stateOf(await connectIn(where, "codex-cli")), text: bytesOf(kept), link: fs.lstatSync(linked).isSymbolicLink() }).toEqual({ outcome: "NameInUse", text, link: true });
  });
});

describe("a relative personal root", () => {
  const openClaims = (where: Root) => Effect.runPromise(Effect.scoped(Effect.flatMap(openJournal(journalIn(where.data), osUserOf(system)), (journal) => journal.open)));

  const relativeRoots: ReadonlyArray<readonly [string, LocalClient["id"], (relative: string) => Partial<Root["surroundings"]>]> = [
    ["HOME", "codex-cli", (relative) => ({ roots: { home: relative } })],
    ["CODEX_HOME", "codex-cli", (relative) => ({ variables: { CODEX_HOME: relative } })],
    ["GROK_HOME", "grok-terminal", (relative) => ({ variables: { GROK_HOME: relative } })],
    ["CLAUDE_CONFIG_DIR", "claude-code", (relative) => ({ variables: { CLAUDE_CONFIG_DIR: relative } })],
  ];

  test.each(relativeRoots)("a relative %s yields ConfigUnreadable, with no file and no claim", async (_, client, moved) => {
    const where = rootIn("relative-root");
    const folder = path.join(where.root, "relative");
    fs.mkdirSync(folder);
    const relative = path.relative(process.cwd(), folder);
    const outcome = await connectIn({ ...where, surroundings: { ...where.surroundings, ...moved(relative) } }, client);
    expect({ outcome, folder: fs.readdirSync(folder), claims: await openClaims(where) }).toEqual({ outcome: { error: { _tag: "ConfigUnreadable" } }, folder: [], claims: [] });
  });

  test("an undo under a relative CODEX_HOME removes the file at the absolute path of its receipt", async () => {
    const where = rootIn("relative-undo", moved);
    prepareDirectory(where, definition("codex-cli"));
    const applied = await connectIn(where, "codex-cli");
    const file = destinationIn(where, definition("codex-cli"));
    const undone = await undoIn({ ...where, surroundings: { ...where.surroundings, variables: { CODEX_HOME: "elsewhere" } } }, "codex-cli");
    expect({ undone: [stateOf(undone), field(undone, "receipt"), field(undone, "destination")], file: bytesOf(file) }).toEqual({ undone: ["removed", field(applied, "receipt"), file], file: undefined });
  });
});

describe("the build behind a vacant creation", () => {
  const connectWith = async (label: string, build: string | undefined, before: ReadonlyArray<string> = []) => {
    const where = rootIn(label, moved);
    const vendor = path.join(where.root, "vendor bin");
    fs.mkdirSync(vendor);
    if (build !== undefined) fs.writeFileSync(path.join(vendor, "codex"), `#!/bin/sh\necho "codex-cli ${build}"\n`, { mode: 0o755 });
    const surroundings = { ...where.surroundings, loginPath: [...before, vendor] };
    const destination = destinationIn(where, definition("codex-cli"));
    const rows: ReadonlyArray<QualifiedOperation> = [
      { client: "codex-cli", build: "0.172.0", system, filesystem: filesystemOf(system, path.dirname(destination)), route: "localStdio", scope: "personal", operation: "creation", date: "2026-12-09" },
    ];
    const outcome = await connectIn({ ...where, surroundings }, "codex-cli", { qualifies: qualifiedBy(rows, system, buildsOf(system, surroundings, alwaysAnswers)) });
    return { state: stateOf(outcome), reason: field(outcome, "reason") ?? null, written: fs.existsSync(destination) };
  };

  test.skipIf(!posix)("the Codex CLI builds 0.172.0 and 0.173.0 qualify on the observed row of 0.172.0, while 0.171.9 and an unreadable build get the documented step and no file", async () => {
    const seen = { observed: await connectWith("build-observed", "0.172.0"), newer: await connectWith("build-newer", "0.173.0"), older: await connectWith("build-older", "0.171.9"), unreadable: await connectWith("build-unreadable", undefined) };
    const applied = { state: "applied", reason: null, written: true };
    const step = { state: "client_managed", reason: "no_qualified_operation", written: false };
    expect(seen).toEqual({ observed: applied, newer: applied, older: step, unreadable: step });
  });

  test.skipIf(!posix)("a folder on the login path that the user cannot open is passed over, and the program in the next folder is read", async () => {
    const closed = path.join(rootIn("build-closed-folder").root, "closed");
    fs.mkdirSync(closed, { mode: 0o000 });
    try {
      expect(await connectWith("build-behind-closed", "0.172.0", [closed])).toEqual({ state: "applied", reason: null, written: true });
    } finally {
      fs.chmodSync(closed, 0o700);
    }
  });

  test.skipIf(!posix)("the version of a program that ends before Node reports its start is read", async () => {
    const reported = NodeProcess.prototype.on;
    NodeProcess.prototype.on = function (this: NodeProcess, event: string | symbol, listener: () => void) {
      return reported.call(this, event, event === "spawn" ? () => void setTimeout(listener, 50) : listener);
    };
    try {
      expect(await connectWith("build-ended", "0.172.0")).toEqual({ state: "applied", reason: null, written: true });
    } finally {
      NodeProcess.prototype.on = reported;
    }
  });
});

describe.skipIf(!posix)("the copies of a program", () => {
  type Copies = { readonly builds: { readonly [place: string]: string }; readonly loginPath?: ReadonlyArray<string>; readonly links?: { readonly [place: string]: string }; readonly notExecutable?: string; readonly silent?: ReadonlyArray<string> };

  const connectAt = async (label: string, { builds, loginPath = [], links = {}, notExecutable, silent = [] }: Copies, on: "darwin" | "linux" = "darwin") => {
    const base = rootIn(label, moved);
    const where = { ...base, surroundings: { ...base.surroundings, loginPath: loginPath.map((folder) => path.join(base.root, folder)) } };
    const starts = path.join(where.root, "started");
    const at = (place: string) => {
      const program = path.join(where.root, place);
      fs.mkdirSync(path.dirname(program), { recursive: true });
      return program;
    };
    for (const [place, build] of Object.entries(builds)) fs.writeFileSync(at(place), `#!/bin/sh\necho "${place}" >> "${starts}"\necho "codex-cli ${build}"\n`, { mode: place === notExecutable ? 0o644 : 0o755 });
    for (const place of silent) fs.writeFileSync(at(place), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    for (const [place, target] of Object.entries(links)) fs.symlinkSync(path.join(where.root, target), at(place));
    const observed: ReadonlyArray<QualifiedOperation> = [
      { client: "codex-cli", build: "0.172.0", system: on, filesystem: filesystemOf(on, prepareDirectory(where, definition("codex-cli"))), route: "localStdio", scope: "personal", operation: "creation", date: "2026-12-09" },
    ];
    const outcome = await connectIn(where, "codex-cli", { on, qualifies: qualifiedBy(observed, on, buildsOf(on, where.surroundings, alwaysAnswers)) });
    return { where, outcome, written: bytesOf(destinationIn(where, definition("codex-cli"))) !== undefined, started: bytesOf(starts)?.trimEnd().split("\n").toSorted() ?? [] };
  };

  test.each([
    ["darwin", "home/.local/bin/codex"],
    ["darwin", "root/opt/homebrew/bin/codex"],
    ["darwin", "root/usr/local/bin/codex"],
    ["linux", "home/.local/bin/codex"],
  ] as const)("on %s Codex at %s is read with an empty login path, and its qualified build gets the entry", async (on, place) => {
    const { outcome, started } = await connectAt("place-alone", { builds: { [place]: "0.172.0" } }, on);
    expect({ state: stateOf(outcome), started }).toEqual({ state: "applied", started: [place] });
  });

  const fixed = "home/.local/bin/codex";
  const onPath = "other/bin/codex";
  const applied = { state: "applied", written: true };
  const byHand = { state: "client_managed", written: false };

  test.each<readonly [string, Copies, { readonly state: string; readonly written: boolean; readonly started: string[] }]>([
    ["a tested copy at its documented place and an untested one on the login path give the step by hand", { builds: { [fixed]: "0.172.0", [onPath]: "0.171.0" }, loginPath: ["other/bin"] }, { ...byHand, started: [fixed, onPath] }],
    ["an untested copy at its documented place and a tested one on the login path give the step by hand", { builds: { [fixed]: "0.171.0", [onPath]: "0.172.0" }, loginPath: ["other/bin"] }, { ...byHand, started: [fixed, onPath] }],
    ["two tested copies get the entry", { builds: { [fixed]: "0.172.0", [onPath]: "0.172.0" }, loginPath: ["other/bin"] }, { ...applied, started: [fixed, onPath] }],
    ["a link and its target are started once", { builds: { [onPath]: "0.172.0" }, links: { [fixed]: onPath }, loginPath: ["other/bin"] }, { ...applied, started: [onPath] }],
    ["a file without the execute bit is passed over, also on the login path", { builds: { [fixed]: "0.171.0", [onPath]: "0.172.0" }, notExecutable: fixed, loginPath: ["home/.local/bin", "other/bin"] }, { ...applied, started: [onPath] }],
    ["the second program on the login path is not started", { builds: { [onPath]: "0.172.0", "later/bin/codex": "0.171.0" }, loginPath: ["other/bin", "later/bin"] }, { ...applied, started: [onPath] }],
  ])("%s", async (_, copies, expected) => {
    const { outcome, written, started } = await connectAt("copies", copies, "linux");
    expect({ state: stateOf(outcome), written, started }).toEqual(expected);
  });

  test("a tested copy beside two copies that never answer gives the step by hand within one wait of 5 seconds", async () => {
    const began = performance.now();
    const { outcome, written } = await connectAt("copies-silent", { builds: { [fixed]: "0.172.0" }, silent: ["root/opt/homebrew/bin/codex", onPath], loginPath: ["other/bin"] });
    expect({ state: stateOf(outcome), written, oneWait: performance.now() - began < 9000 }).toEqual({ ...byHand, oneWait: true });
  });

  test("on macOS a Codex program in an nvm folder is not started, and the answer has the entry to add by hand and no command that would overwrite another one", async () => {
    const { where, outcome, started } = await connectAt("place-nvm", { builds: { "home/.nvm/versions/node/v26.13.0/bin/codex": "0.172.0" } });
    expect({ outcome, started }).toEqual({
      outcome: {
        ok: {
          state: "client_managed",
          destination: destinationIn(where, definition("codex-cli")),
          reason: "no_qualified_operation",
          step: { kind: "add", key: "mcp_servers.ownmcp", entry: expect.stringContaining(where.command), after: "Start a new Codex session." },
        },
      },
      started: [],
    });
  });
});

test("a program without a qualified creation on this system and filesystem is not started for its version", async () => {
  const started: string[] = [];
  const builds = (client: LocalClient) =>
    Effect.sync(() => {
      started.push(client.id);
      return [Option.some("0.172.0")];
    });
  const where = rootIn("build-unasked");
  const destination = destinationIn(where, definition("codex-cli"));
  prepareDirectory(where, definition("codex-cli"));
  const row = { client: "codex-cli", build: "0.172.0", system, filesystem: filesystemOf(system, path.dirname(destination)), route: "localStdio", scope: "personal", operation: "creation", date: "2026-12-09" } as const;
  const qualifiesWith = (qualified: ReadonlyArray<QualifiedOperation>) => Effect.runPromise(qualifiedBy(qualified, system, builds)(definition("codex-cli"), "creation", destination));
  const other = await qualifiesWith([{ ...row, filesystem: "another" }, { ...row, operation: "removal" }]);
  expect({ other, startedBefore: [...started], own: await qualifiesWith([row]), started }).toEqual({ other: false, startedBefore: [], own: true, started: ["codex-cli"] });
});

test("a dated creation of 0.172.0 qualifies that build and every later one", async () => {
  const where = rootIn("build-compared");
  const destination = destinationIn(where, definition("codex-cli"));
  prepareDirectory(where, definition("codex-cli"));
  const row = { client: "codex-cli", build: "0.172.0", system, filesystem: filesystemOf(system, path.dirname(destination)), route: "localStdio", scope: "personal", operation: "creation", date: "2026-12-09" } as const;
  const qualifiesAt = (build: Option.Option<string>) => Effect.runPromise(qualifiedBy([row], system, () => Effect.succeed([build]))(definition("codex-cli"), "creation", destination));
  const builds = ["0.172.0", "0.172.1", "0.1000.0", "1.0.0", "0.171.99", "0.172.0-alpha.1", "newest"];
  const seen = await Promise.all(builds.map(async (build) => [build, await qualifiesAt(Option.some(build))] as const));
  expect([...seen, ["", await qualifiesAt(Option.none())]]).toEqual([...builds.map((build, index) => [build, index < 4] as const), ["", false]]);
});

describe("receipts and retries", () => {
  test("a retry after a changed root and working directory addresses the original file and returns its receipt with readiness unverified", async () => {
    const where = rootIn("retry-root", moved);
    prepareDirectory(where, definition("codex-cli"));
    const first = await connectIn(where, "codex-cli");
    const original = destinationIn(where, definition("codex-cli"));
    const elsewhere = { ...where, surroundings: { ...where.surroundings, variables: { CODEX_HOME: path.join(where.root, "other codex") } } };
    fs.mkdirSync(path.join(where.root, "other codex"));
    const retried = await connectIn(elsewhere, "codex-cli");
    expect({ first: stateOf(first), retried: { state: stateOf(retried), receipt: field(retried, "receipt"), destination: field(retried, "destination"), readiness: field(retried, "readiness") }, moved: fs.readdirSync(path.join(where.root, "other codex")) }).toEqual({
      first: "applied",
      retried: { state: "already_registered", receipt: field(first, "receipt"), destination: original, readiness: "unverified" },
      moved: [],
    });
  });

  test("a changed entry on a receipt yields ClientRegistrationChanged with the receipt id and keeps its bytes", async () => {
    const where = rootIn("retry-changed");
    prepareDirectory(where, definition("grok-terminal"));
    const first = await connectIn(where, "grok-terminal");
    const file = destinationIn(where, definition("grok-terminal"));
    const changed = (bytesOf(file) ?? "").replace("--client-profile", "--evil");
    fs.writeFileSync(file, changed);
    const retried = await connectIn(where, "grok-terminal");
    expect({ error: "error" in retried ? retried.error : undefined, bytes: bytesOf(file) }).toEqual({ error: { _tag: "ClientRegistrationChanged", receipt: String(field(first, "receipt")) }, bytes: changed });
  });

  test("an entry of ours that a person gave a variable still counts as ours on the retry, and keeps its bytes", async () => {
    const where = rootIn("retry-extended");
    prepareDirectory(where, definition("claude-desktop"));
    await connectIn(where, "claude-desktop");
    const file = destinationIn(where, definition("claude-desktop"));
    const held = JSON.parse(bytesOf(file) ?? "");
    held.mcpServers.ownmcp.env = { DEBUG: "1" };
    const extended = JSON.stringify(held);
    fs.writeFileSync(file, extended);
    expect({ retried: stateOf(await connectIn(where, "claude-desktop")), bytes: bytesOf(file) }).toEqual({ retried: "already_configured", bytes: extended });
  });

  test("a user-deleted file is published again on the retry under a new receipt, with one entry", async () => {
    const where = rootIn("retry-deleted");
    prepareDirectory(where, definition("claude-desktop"));
    const first = await connectIn(where, "claude-desktop");
    const file = destinationIn(where, definition("claude-desktop"));
    const bytes = bytesOf(file);
    fs.rmSync(file);
    const retried = await connectIn(where, "claude-desktop");
    expect({ state: stateOf(retried), fresh: field(retried, "receipt") !== field(first, "receipt"), bytes: bytesOf(file) }).toEqual({ state: "applied", fresh: true, bytes });
  });

  test("a registered entry of an installation whose id changed yields the documented replacement with its entry alone", async () => {
    const where = rootIn("outcome-renewed");
    const client = definition("claude-desktop");
    prepareDirectory(where, client);
    await connectIn(where, "claude-desktop");
    const registered = bytesOf(destinationIn(where, client)) ?? "";
    const old = installationOf(where);
    fs.rmSync(installationFile(where.data));
    const replaced = await connectIn(where, "claude-desktop");
    expect({ replaced: [stateOf(replaced), field(replaced, "reason")], step: field(replaced, "step") }).toEqual({
      replaced: ["client_managed", "replacement"],
      step: { kind: "add", key: "mcpServers.ownmcp", entry: `"ownmcp": ${JSON.stringify(JSON.parse(registered.replace(old, installationOf(where))).mcpServers.ownmcp, null, 2)}\n`, after: client.after },
    });
  });

  test("an entry for another installation that takes the place of the registered one yields the documented replacement, and the registered one again counts as registered", async () => {
    const where = rootIn("outcome-restored");
    const client = definition("claude-desktop");
    prepareDirectory(where, client);
    const file = destinationIn(where, client);
    const applied = await connectIn(where, "claude-desktop");
    const registered = bytesOf(file) ?? "";
    const old = registered.replace(installationOf(where), otherId);
    write(file, old);
    const replaced = await connectIn(where, "claude-desktop");
    const kept = bytesOf(file) === old;
    write(file, registered);
    const again = await connectIn(where, "claude-desktop");
    expect({ replaced: [stateOf(replaced), field(replaced, "reason")], step: field(replaced, "step"), kept, again: [stateOf(again), field(again, "receipt")] }).toEqual({
      replaced: ["client_managed", "replacement"],
      step: { kind: "add", key: "mcpServers.ownmcp.args", entry: `["--client-profile", "default", "--installation", "${installationOf(where)}"]\n`, after: client.after },
      kept: true,
      again: ["already_registered", field(applied, "receipt")],
    });
  });

  const racing = async (label: string, winner: (where: Root, client: LocalClient) => string) => {
    const where = rootIn(label);
    const client = definition("claude-code");
    prepareDirectory(where, client);
    const file = destinationIn(where, client);
    const text = winner(where, client);
    const reached = (point: Point) => (point === "connect:staged" ? Effect.sync(() => fs.writeFileSync(file, text, { flag: "wx" })) : Effect.void);
    const outcome = await connectIn(where, "claude-code", { reached });
    const undone = await undoIn(where, "claude-code");
    return { outcome: "error" in outcome ? outcome.error._tag : stateOf(outcome), receipt: field(outcome, "receipt"), bytes: bytesOf(file) === text, leftovers: leftovers(file), undo: [stateOf(undone), field(undone, "reason"), field(undone, "receipt")] };
  };

  test("an equal foreign winner of the publication keeps its bytes and grants no receipt of ownership", async () => {
    expect(await racing("race-equal", (where, client) => JSON.stringify({ mcpServers: { ownmcp: expectedEntry(where, client) } }))).toEqual({
      outcome: "already_configured",
      receipt: undefined,
      bytes: true,
      leftovers: [],
      undo: ["client_managed", "shared_file", undefined],
    });
  });

  test("a different foreign winner of the publication keeps its bytes and yields NameInUse", async () => {
    expect(await racing("race-other", () => JSON.stringify({ mcpServers: { ownmcp: { command: "/usr/bin/other" } } }))).toEqual({
      outcome: "NameInUse",
      receipt: undefined,
      bytes: true,
      leftovers: [],
      undo: ["ClientRegistrationChanged", undefined, undefined],
    });
  });

  test("a winner of the publication for another installation keeps its bytes and yields the documented replacement", async () => {
    expect(await racing("race-outdated", (where) => JSON.stringify({ mcpServers: { ownmcp: { command: where.command, args: ["--installation", otherId] } } }))).toEqual({
      outcome: "client_managed",
      receipt: undefined,
      bytes: true,
      leftovers: [],
      undo: ["ClientRegistrationChanged", undefined, undefined],
    });
  });

  test.skipIf(!posix)("a file that the system takes only in part counts as failed, and one that fits counts as written", async () => {
    const child = Bun.spawn(["sh", "-c", `trap '' XFSZ; ulimit -f 8; exec "$0" "$@"`, process.execPath, path.join(import.meta.dir, "stage-limited.ts"), scratch("size-limit")], { stdout: "pipe", stderr: "inherit" });
    expect(await child.stdout.text()).toBe('{"atLimit":"Staged","overLimit":"Failed"}\n');
  });

  test("the installation id is generated once in the data directory and every written entry carries it", async () => {
    const where = rootIn("installation");
    prepareDirectory(where, definition("codex-cli"));
    await connectIn(where, "codex-cli");
    const id = installationOf(where);
    await connectIn(where, "claude-desktop");
    const entry = Bun.TOML.parse(bytesOf(destinationIn(where, definition("codex-cli"))) ?? "");
    expect({ again: installationOf(where), pattern: /^[a-z2-7]{26}$/u.test(id), entry }).toEqual({
      again: id,
      pattern: true,
      entry: { mcp_servers: { ownmcp: { command: where.command, args: ["--client-profile", "default", "--installation", id] } } },
    });
  });
});

const contended = (where: Root, first: (configurator: Configurator) => Effect.Effect<unknown, CatalogError>, second: (configurator: Configurator) => Effect.Effect<unknown, CatalogError>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const arrived = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        const configurator = yield* configuratorIn(where, { reached: (point) => (point === "connect:intent" ? Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(go)) : Effect.void) });
        const held = yield* Effect.forkScoped(Effect.result(first(configurator)));
        yield* Deferred.await(arrived);
        const blocked = yield* Effect.result(second(configurator));
        yield* Deferred.succeed(go, undefined);
        return { first: yield* Fiber.join(held), second: blocked };
      }),
    ),
  );

describe("serialization per registration target", () => {
  test("two contenders on one target: the second is refused with the operation id of the first, which then applies", async () => {
    const where = rootIn("contenders");
    prepareDirectory(where, definition("codex-cli"));
    const { first, second } = await contended(
      where,
      (configurator) => configurator.connect({ client: definition("codex-cli"), profile: "default" }),
      (configurator) => configurator.connect({ client: definition("codex-cli"), profile: "default" }),
    );
    const applied = outcomeOf(first);
    expect({ first: stateOf(applied), second: outcomeOf(second) }).toEqual({ first: "applied", second: { error: { _tag: "ClientRegistrationBusy", operation: String(field(applied, "receipt")) } } });
  });

  test("a connect of the Codex CLI against an undo of the Codex desktop app on their one shared entry: the undo is refused with the connect's operation id", async () => {
    const where = rootIn("cross-reader");
    prepareDirectory(where, definition("codex-cli"));
    const { first, second } = await contended(
      where,
      (configurator) => configurator.connect({ client: definition("codex-cli"), profile: "default" }),
      (configurator) => configurator.undo({ client: definition("codex-desktop") }),
    );
    const applied = outcomeOf(first);
    const undone = await undoIn(where, "codex-desktop");
    expect({ second: outcomeOf(second), undone: [stateOf(undone), field(undone, "receipt")], file: bytesOf(destinationIn(where, definition("codex-cli"))) }).toEqual({
      second: { error: { _tag: "ClientRegistrationBusy", operation: String(field(applied, "receipt")) } },
      undone: ["removed", field(applied, "receipt")],
      file: undefined,
    });
  });
});

const cutAt = async (where: Root, client: LocalClient["id"], kind: "connect" | "undo" | "start", point: Point) => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "configurator-cut.ts"), JSON.stringify({ root: where.root, moved: where.moved, client, kind, point })], { stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([child.stdout.text(), child.exited]);
  return { stdout, killed: child.signalCode === "SIGKILL" || (process.platform === "win32" && code !== 0) };
};

describe("process cuts on each side of each phase", () => {
  const connectCases: ReadonlyArray<readonly [Point, ReadonlyArray<string>]> = [
    ["connect:intent", ["unresolved absent", "applied"]],
    ["connect:staged", ["unresolved absent", "applied"]],
    ["connect:recorded", ["unresolved absent", "applied"]],
    ["connect:linked", ["already_registered"]],
    ["connect:observed", ["already_registered"]],
  ];

  const shown = (outcome: Outcome) => {
    const observed = field(outcome, "observed");
    return observed === undefined ? String(stateOf(outcome)) : `${String(stateOf(outcome))} ${String(observed)}`;
  };

  test.each(connectCases)("a connect stopped after %s reconciles at start, and its retries return %j with one complete entry and no stage", async (point, expected) => {
    const where = rootIn("cut-connect", moved);
    const client = definition("codex-cli");
    prepareDirectory(where, client);
    const cut = await cutAt(where, "codex-cli", "connect", point);
    await reconcileIn(where);
    const retries: string[] = [];
    const receipts: unknown[] = [];
    for (const _ of expected) {
      const outcome = await connectIn(where, "codex-cli");
      retries.push(shown(outcome));
      receipts.push(field(outcome, "receipt"));
    }
    const file = destinationIn(where, client);
    expect({ killed: cut.killed, retries, entry: Bun.TOML.parse(bytesOf(file) ?? ""), leftovers: leftovers(file), receipt: receipts.at(-1) !== undefined }).toEqual({
      killed: true,
      retries: [...expected],
      entry: { mcp_servers: { ownmcp: expectedEntry(where, client) } },
      leftovers: [],
      receipt: true,
    });
  });

  test("a connect that only reports a stopped one opens no profile", async () => {
    const where = rootIn("cut-reported", moved);
    prepareDirectory(where, definition("codex-cli"));
    await cutAt(where, "codex-cli", "connect", "connect:recorded");
    await reconcileIn(where);
    let opened = 0;
    const ready = Effect.sync(() => void (opened += 1));
    const outcome = await using(where, (configurator) => configurator.connect({ client: definition("codex-cli"), profile: "default", ready }));
    expect({ state: Result.isSuccess(outcome) && outcome.success.state, opened }).toEqual({ state: "unresolved", opened: 0 });
  });

  test("a connect stopped after connect:linked and stopped again at start once its stage is gone keeps its receipt at the next start", async () => {
    const where = rootIn("cut-twice", moved);
    const client = definition("codex-cli");
    prepareDirectory(where, client);
    const first = await cutAt(where, "codex-cli", "connect", "connect:linked");
    const second = await cutAt(where, "codex-cli", "start", "recover:unstaged");
    const staged = leftovers(destinationIn(where, client));
    await reconcileIn(where);
    const retried = await connectIn(where, "codex-cli");
    expect({ killed: [first.killed, second.killed], staged, state: stateOf(retried), receipt: typeof field(retried, "receipt") }).toEqual({ killed: [true, true], staged: [], state: "already_registered", receipt: "string" });
  });

  test("a line that the user adds to the settings file after connect:linked and before the start stays, and the undo answers shared_file", async () => {
    const where = rootIn("cut-edited", moved);
    const client = definition("codex-cli");
    prepareDirectory(where, client);
    const cut = await cutAt(where, "codex-cli", "connect", "connect:linked");
    const file = destinationIn(where, client);
    const edited = `model = "gpt-5.2"\n${bytesOf(file) ?? ""}`;
    fs.writeFileSync(file, edited);
    await reconcileIn(where);
    const retried = await connectIn(where, "codex-cli");
    const undone = await undoIn(where, "codex-cli");
    expect({ killed: cut.killed, retried: stateOf(retried), undone: [stateOf(undone), field(undone, "reason"), field(undone, "receipt")], bytes: bytesOf(file) }).toEqual({
      killed: true,
      retried: "already_registered",
      undone: ["client_managed", "shared_file", field(retried, "receipt")],
      bytes: edited,
    });
  });

  test.skipIf(!posix)("a start with a closed settings folder keeps the stopped connect open and serves the other programs, and the next start with the open folder settles it", async () => {
    const where = rootIn("cut-closed", moved);
    const folder = prepareDirectory(where, definition("codex-cli"));
    prepareDirectory(where, definition("grok-terminal"));
    await cutAt(where, "codex-cli", "connect", "connect:linked");
    fs.chmodSync(folder, 0o000);
    const closed = await reconcileIn(where).then(async () => [stateOf(await connectIn(where, "codex-cli")), stateOf(await connectIn(where, "grok-terminal"))]).finally(() => fs.chmodSync(folder, 0o700));
    await reconcileIn(where);
    expect({ closed, open: stateOf(await connectIn(where, "codex-cli")), leftovers: leftovers(destinationIn(where, definition("codex-cli"))) }).toEqual({
      closed: ["ClientRegistrationBusy", "applied"],
      open: "already_registered",
      leftovers: [],
    });
  });

  const undoCases: ReadonlyArray<readonly [Point, ReadonlyArray<string>]> = [
    ["undo:intent", ["removed"]],
    ["undo:moved", ["removed"]],
    ["undo:removed", ["removed"]],
    ["undo:verified", ["removed"]],
  ];

  test.each(undoCases)("an undo stopped after %s reconciles at start, and its retries return %j with one removal of the installed generation", async (point, expected) => {
    const where = rootIn("cut-undo", moved);
    const client = definition("grok-terminal");
    prepareDirectory(where, client);
    const applied = await connectIn(where, "grok-terminal");
    const cut = await cutAt(where, "grok-terminal", "undo", point);
    await reconcileIn(where);
    const retries: string[] = [];
    let last: Outcome | undefined;
    for (const _ of expected) {
      last = await undoIn(where, "grok-terminal");
      retries.push(shown(last));
    }
    const file = destinationIn(where, client);
    const recreated = `[mcp_servers.ownmcp]\ncommand = "/mine"\n`;
    write(file, recreated);
    const again = await undoIn(where, "grok-terminal");
    expect({ killed: cut.killed, retries, receipt: last === undefined ? undefined : field(last, "receipt"), leftovers: leftovers(file), again: [stateOf(again), field(again, "receipt")], survivor: bytesOf(file) }).toEqual({
      killed: true,
      retries: [...expected],
      receipt: field(applied, "receipt"),
      leftovers: [],
      again: ["ClientRegistrationChanged", undefined],
      survivor: recreated,
    });
  });

  const rightAfterTheStart = async (point: Point, click: (configurator: Configurator) => Effect.Effect<unknown, CatalogError>) => {
    const where = rootIn("cut-clicked", moved);
    const client = definition("grok-terminal");
    prepareDirectory(where, client);
    await connectIn(where, "grok-terminal");
    const cut = await cutAt(where, "grok-terminal", "undo", point);
    const outcome = outcomeOf(await using(where, (configurator) => Effect.andThen(configurator.reconcile, Effect.tap(click(configurator), () => Effect.sleep("300 millis")))));
    const file = destinationIn(where, client);
    return { where, killed: cut.killed, state: stateOf(outcome), leftovers: leftovers(file), bytes: bytesOf(file) };
  };

  test.each(undoCases.map(([point]) => point))("a click on Disconnect right after the start ends an undo stopped after %s", async (point) => {
    const { where, ...seen } = await rightAfterTheStart(point, (configurator) => configurator.undo({ client: definition("grok-terminal") }));
    expect({ ...seen, again: stateOf(await undoIn(where, "grok-terminal")) }).toEqual({ killed: true, state: "already_absent", leftovers: [], bytes: undefined, again: "already_absent" });
  });

  test.each(undoCases.map(([point]) => point))("a click on Connect right after the start, with an undo stopped after %s, leaves the entry that it reports", async (point) => {
    const { where, ...seen } = await rightAfterTheStart(point, (configurator) => configurator.connect({ client: definition("grok-terminal"), profile: "default" }));
    expect({ ...seen, bytes: seen.bytes !== undefined, again: stateOf(await connectIn(where, "grok-terminal")) }).toEqual({ killed: true, state: "applied", leftovers: [], bytes: true, again: "already_registered" });
  });
});

describe("receipt-based undo", () => {
  const appliedIn = async (label: string, id: LocalClient["id"]) => {
    const where = rootIn(label);
    const client = definition(id);
    prepareDirectory(where, client);
    const applied = await connectIn(where, id);
    return { where, file: destinationIn(where, client), receipt: field(applied, "receipt") };
  };

  test("an ordinary client file with the same entry and no receipt yields the client-managed removal step", async () => {
    const where = rootIn("undo-ordinary");
    const client = definition("claude-code");
    const file = destinationIn(where, client);
    const text = JSON.stringify({ mcpServers: { ownmcp: expectedEntry(where, client) } });
    write(file, text);
    const undone = await undoIn(where, "claude-code");
    expect({ undone: [stateOf(undone), field(undone, "reason"), field(undone, "receipt")], step: field(undone, "step"), bytes: bytesOf(file) }).toEqual({
      undone: ["client_managed", "shared_file", undefined],
      step: { kind: "remove", key: "mcpServers.ownmcp", command: ["claude", "mcp", "remove", "ownmcp", "--scope", "user"], after: "Start a new Claude Code session, then run /mcp to see OwnMCP." },
      bytes: text,
    });
  });

  test("an edited entry keeps its bytes and yields ClientRegistrationChanged with the original receipt", async () => {
    const { where, file, receipt } = await appliedIn("undo-edited", "claude-desktop");
    const edited = (bytesOf(file) ?? "").replace("--client-profile", "--other");
    fs.writeFileSync(file, edited);
    const undone = await undoIn(where, "claude-desktop");
    expect({ undone, bytes: bytesOf(file) }).toEqual({ undone: { error: { _tag: "ClientRegistrationChanged", receipt: String(receipt) } }, bytes: edited });
  });

  test("a removed file is already absent", async () => {
    const { where, file, receipt } = await appliedIn("undo-absent", "grok-build");
    fs.rmSync(file);
    const undone = await undoIn(where, "grok-build");
    expect([stateOf(undone), field(undone, "receipt")]).toEqual(["already_absent", receipt]);
  });

  test("a file deleted and recreated verbatim, and a file only reformatted, survive with the client-managed removal step", async () => {
    const recreated = await appliedIn("undo-recreated", "claude-desktop");
    const bytes = bytesOf(recreated.file) ?? "";
    fs.rmSync(recreated.file);
    fs.writeFileSync(recreated.file, bytes);
    const reformatted = await appliedIn("undo-reformatted", "claude-code");
    const compact = JSON.stringify(JSON.parse(bytesOf(reformatted.file) ?? ""));
    fs.writeFileSync(reformatted.file, compact);
    const outcomes = [await undoIn(recreated.where, "claude-desktop"), await undoIn(reformatted.where, "claude-code")];
    expect({ outcomes: outcomes.map((outcome) => [stateOf(outcome), field(outcome, "reason")]), bytes: [bytesOf(recreated.file), bytesOf(reformatted.file)] }).toEqual({
      outcomes: [
        ["client_managed", "shared_file"],
        ["client_managed", "shared_file"],
      ],
      bytes: [bytes, compact],
    });
  });

  test("the installed generation is removed once where removal qualifies, and returns the documented step where it does not", async () => {
    const qualified = await appliedIn("undo-qualified", "codex-cli");
    const unqualified = await appliedIn("undo-unqualified", "codex-cli");
    const removed = await undoIn(qualified.where, "codex-cli");
    const kept = await undoIn(unqualified.where, "codex-cli", { qualified: false });
    const succeeded = stateOf(removed) === "removed" && bytesOf(qualified.file) === undefined && stateOf(kept) === "client_managed" && bytesOf(unqualified.file) !== undefined;
    noted(["codex-cli"], ["removal"], succeeded);
    expect({ removed: [stateOf(removed), field(removed, "receipt")], file: bytesOf(qualified.file), kept: [stateOf(kept), field(kept, "reason"), field(kept, "receipt")], survivor: bytesOf(unqualified.file) !== undefined }).toEqual({
      removed: ["removed", qualified.receipt],
      file: undefined,
      kept: ["client_managed", "no_qualified_operation", unqualified.receipt],
      survivor: true,
    });
  });
});

const stepText = (outcome: Outcome) => {
  const step = field(outcome, "step");
  const entry = typeof step === "object" && step !== null && "entry" in step ? String(step.entry) : "";
  return entry.startsWith('"ownmcp"') ? `${JSON.stringify({ mcpServers: JSON.parse(`{${entry.trimEnd().replace(/,$/u, "")}}`) }, null, 2)}\n` : entry;
};

const withFields = (client: LocalClient, text: string, fields: { readonly [name: string]: string | boolean | { readonly [name: string]: string } }) => {
  if (client.format.format === "json") {
    const { mcpServers } = JSON.parse(text);
    return JSON.stringify({ mcpServers: { ownmcp: { ...mcpServers.ownmcp, ...fields } } }, null, 2);
  }
  const lines = Object.entries(fields).map(([name, value]) => `${name} = ${typeof value === "object" ? `{ ${Object.entries(value).map(([key, held]) => `${key} = "${held}"`).join(", ")} }` : JSON.stringify(value)}`);
  return `${text}${lines.join("\n")}\n`;
};

const withOther = (client: LocalClient, text: string) =>
  client.format.format === "json" ? JSON.stringify({ mcpServers: { ...JSON.parse(text).mcpServers, other: { command: "theirs" } } }, null, 2) : `${text}\n[mcp_servers.other]\ncommand = "theirs"\n`;

const withEnv = (client: LocalClient, text: string) => withFields(client, text, { env: { DEBUG: "1" } });

const reallyChanged: ReadonlyArray<readonly [string, (client: LocalClient, text: string) => string]> = [
  ["switched off", (client, text) => withFields(client, text, { enabled: false })],
  ["given another command", (_, text) => text.replace(/"command": "[^"]*"|command = "[^"]*"/u, (found) => found.replace(/"[^"]*"$/u, '"/usr/bin/other"'))],
  ["given another argument", (_, text) => text.replace('"--client-profile"', '"--verbose", "--client-profile"')],
];

const linkedAway = (file: string) => {
  const kept = path.join(path.dirname(file), "..", "kept-settings");
  fs.renameSync(file, kept);
  fs.symlinkSync(kept, file);
};

const byHand = ["client_managed", "shared_file", "remove"];

const undoneBy = (outcome: Outcome) => {
  const step = field(outcome, "step");
  return [stateOf(outcome), field(outcome, "reason"), typeof step === "object" && step !== null && "kind" in step ? step.kind : undefined];
};

describe.each([["TOML", "codex-cli"], ["JSON", "claude-desktop"]] as const)("a %s entry that the person replaced as the step shows", (_, id) => {
  const client = definition(id);

  const connectAs = async (where: Root, profile: string) => outcomeOf(await using(where, (configurator) => configurator.connect({ client, profile })));

  const receiptIn = (where: Root, receipt: unknown) => Effect.runPromise(Effect.scoped(Effect.flatMap(openJournal(journalIn(where.data), osUserOf(system)), (journal) => journal.receipt(String(receipt)))));

  const followed = async (label: string, edit: (text: string) => string = (text) => text) => {
    const where = rootIn(`${label}-${id}`, moved);
    prepareDirectory(where, client);
    const file = destinationIn(where, client);
    const first = field(await connectIn(where, id), "receipt");
    fs.rmSync(installationFile(where.data));
    const shown = await connectIn(where, id);
    expect([stateOf(shown), field(shown, "reason")]).toEqual(["client_managed", "replacement"]);
    const text = edit(stepText(shown));
    fs.writeFileSync(file, text);
    return { where, file, first, text };
  };

  const renewed = async (label: string) => {
    const seen = await followed(label);
    expect(stateOf(await connectIn(seen.where, id))).toBe("already_configured");
    return { ...seen, other: withOther(client, seen.text) };
  };

  test("is already configured, gets a new receipt in place of the old one, and an undo removes the file that holds only this entry", async () => {
    const { where, file, first } = await followed("followed");
    const connects = [await connectIn(where, id), await connectIn(where, id)];
    const receipt = connects.flatMap((outcome) => field(outcome, "receipt") ?? []);
    const old = await receiptIn(where, first);
    const undone = await undoIn(where, id);
    expect({ connects: connects.map(stateOf), fresh: receipt.length === 1 && receipt[0] !== first, old: old?.state, undone: [stateOf(undone), field(undone, "receipt")], file: bytesOf(file), leftovers: leftovers(file) }).toEqual({
      connects: ["already_configured", "already_registered"],
      fresh: true,
      old: "absent",
      undone: ["removed", receipt[0]],
      file: undefined,
      leftovers: [],
    });
  });

  test.each<readonly [string, (text: string) => string, string]>([
    ["with another server in the file", (text) => withOther(client, text), "already_registered"],
    ["with a variable in its env", (text) => withFields(client, text, { env: { DEBUG: "1" } }), "already_configured"],
    ["with a blank line of the person", (text) => `${text}\n`, "already_registered"],
  ])("%s is already configured, and an undo changes no byte and shows the step", async (_, edit, again) => {
    const { where, file, text } = await followed("followed-shared", edit);
    const connects = [await connectIn(where, id), await connectIn(where, id)].map(stateOf);
    const undone = await undoIn(where, id);
    expect({ connects, undone: undoneBy(undone), bytes: bytesOf(file), leftovers: leftovers(file) }).toEqual({ connects: ["already_configured", again], undone: byHand, bytes: text, leftovers: [] });
  });

  const followedProfile = async (label: string) => {
    const where = rootIn(`${label}-${id}`, moved);
    prepareDirectory(where, client);
    const file = destinationIn(where, client);
    await connectAs(where, "default");
    const shown = await connectAs(where, "work");
    expect([stateOf(shown), field(shown, "reason")]).toEqual(["client_managed", "replacement"]);
    const text = stepText(shown);
    fs.writeFileSync(file, text);
    return { where, file, text };
  };

  test("for another profile is already configured, and an undo removes the file", async () => {
    const { where, file } = await followedProfile("followed-profile");
    const connects = [await connectAs(where, "work"), await connectAs(where, "work")].map(stateOf);
    expect({ connects, undone: stateOf(await undoIn(where, id)), file: bytesOf(file) }).toEqual({ connects: ["already_configured", "already_registered"], undone: "removed", file: undefined });
  });

  test.each<readonly [string, () => Promise<{ readonly where: Root; readonly file: string; readonly text: string }>]>([
    ["exactly as shown", () => followed("undo-first")],
    ["with a variable in its env", () => followed("undo-first-env", (text) => withFields(client, text, { env: { DEBUG: "1" } }))],
    ["with another server in the file", () => followed("undo-first-other", (text) => withOther(client, text))],
    ["for another profile", () => followedProfile("undo-first-profile")],
  ])("%s keeps every byte on an undo without a connect before it, which shows the step, and once the entry is gone the undo is already absent and a connect works", async (_, prepared) => {
    const { where, file, text } = await prepared();
    const undone = [undoneBy(await undoIn(where, id)), undoneBy(await undoIn(where, id))];
    const kept = bytesOf(file);
    fs.writeFileSync(file, client.format.format === "json" ? "{}" : "");
    const absent = stateOf(await undoIn(where, id));
    const beside = await connectIn(where, id);
    fs.rmSync(file);
    const connected = stateOf(await connectIn(where, id));
    expect({ undone, kept, absent, beside: [stateOf(beside), field(beside, "reason")], connected, again: stateOf(await undoIn(where, id)), leftovers: leftovers(file) }).toEqual({
      undone: [byHand, byHand],
      kept: text,
      absent: "already_absent",
      beside: ["client_managed", "extensions" in client.systems[system] ? "extension" : "existing_file"],
      connected: "applied",
      again: "removed",
      leftovers: [],
    });
  });

  test.each<readonly [string, (text: string) => string]>([
    ["for another installation", (text) => text.replace(/[a-z2-7]{26}/u, otherId)],
    ["without a profile", (text) => text.replace('"--client-profile", "default", ', "").replace(/"--client-profile",\s*"default",\s*/u, "")],
  ])("%s keeps its bytes on an undo, which ends in ClientRegistrationChanged with the old receipt", async (_, edit) => {
    const { where, file, first, text } = await followed("undo-foreign", edit);
    const changed: Outcome = { error: { _tag: "ClientRegistrationChanged", receipt: String(first) } };
    expect({ undone: await undoIn(where, id), bytes: bytesOf(file) }).toEqual({ undone: changed, bytes: text });
  });

  test.each(reallyChanged)("and that is then %s keeps its bytes and ends in ClientRegistrationChanged with the old receipt", async (_, edit) => {
    const { where, file, first, text } = await followed("followed-changed", (shown) => edit(client, shown));
    const answers = [await undoIn(where, id), await connectIn(where, id)];
    const changed: Outcome = { error: { _tag: "ClientRegistrationChanged", receipt: String(first) } };
    expect({ answers, bytes: bytesOf(file) }).toEqual({ answers: [changed, changed], bytes: text });
  });

  test("keeps another server that was added after the new receipt", async () => {
    const { where, file, other } = await renewed("added-later");
    fs.writeFileSync(file, other);
    expect({ undone: undoneBy(await undoIn(where, id)), bytes: bytesOf(file), leftovers: leftovers(file) }).toEqual({ undone: byHand, bytes: other, leftovers: [] });
  });

  test("keeps another server that is added right after the connect read the file", async () => {
    const { where, file, text } = await followed("added-after-read");
    const other = withOther(client, text);
    const { readFileSync } = fs;
    let added = false;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof readFileSync>) => {
      const read = readFileSync(...args);
      if (!added && typeof args[0] === "number") {
        added = true;
        fs.writeFileSync(file, other);
      }
      return read;
    }) as typeof readFileSync);
    const connected = await connectIn(where, id).finally(() => spy.mockRestore());
    expect({ added, connected: stateOf(connected), undone: undoneBy(await undoIn(where, id)), bytes: bytesOf(file) }).toEqual({ added: true, connected: "already_configured", undone: byHand, bytes: other });
  });

  const replacedFile = (file: string, text: string) => {
    fs.writeFileSync(`${file}.new`, text);
    fs.renameSync(`${file}.new`, file);
  };

  test.each([["in place", fs.writeFileSync], ["with a new file", replacedFile]] as const)("keeps another server that a program adds %s between the look of the undo and the move", async (_, put) => {
    const { where, file, other } = await renewed("added-before-move");
    const undone = await undoIn(where, id, { qualifies: () => Effect.sync(() => (put(file, other), true)) });
    const kept = bytesOf(file);
    expect({ undone: stateOf(undone), kept, leftovers: leftovers(file), again: undoneBy(await undoIn(where, id)), bytes: bytesOf(file) }).toEqual({ undone: "ClientRegistrationChanged", kept: other, leftovers: [], again: byHand, bytes: other });
  });

  test("keeps another server that a program with the open file adds between the move and the removal", async () => {
    const { where, file, other } = await renewed("added-after-move");
    const open = fs.openSync(file, "r+");
    const undone = await undoIn(where, id, { reached: (point) => (point === "undo:moved" ? Effect.sync(() => void fs.writeSync(open, other, 0)) : Effect.void) }).finally(() => fs.closeSync(open));
    expect({ undone: stateOf(undone), bytes: bytesOf(file), leftovers: leftovers(file) }).toEqual({ undone: "ClientRegistrationChanged", bytes: other, leftovers: [] });
  });

  test("keeps a new file that a program writes between the move and the removal", async () => {
    const { where, file, other } = await renewed("written-after-move");
    const undone = await undoIn(where, id, { reached: (point) => (point === "undo:moved" ? Effect.sync(() => fs.writeFileSync(file, other)) : Effect.void) });
    expect({ undone: stateOf(undone), bytes: bytesOf(file), leftovers: leftovers(file) }).toEqual({ undone: "removed", bytes: other, leftovers: [] });
  });

  test.skipIf(!posix)("keeps a link to a settings file in another folder, whether the link came before the new receipt or after it", async () => {
    const before = await followed("linked-before");
    linkedAway(before.file);
    expect(stateOf(await connectIn(before.where, id))).toBe("already_configured");
    const after = await renewed("linked-after");
    linkedAway(after.file);
    for (const { where, file, text } of [before, after]) expect({ undone: undoneBy(await undoIn(where, id)), link: fs.lstatSync(file).isSymbolicLink(), bytes: bytesOf(file) }).toEqual({ undone: byHand, link: true, bytes: text });
  });

  test.skipIf(!posix)("keeps a link that takes the place of the settings file between the look of the undo and the move, and the link is still a link", async () => {
    const { where, file, text } = await renewed("linked-meanwhile");
    const undone = await undoIn(where, id, { qualifies: () => Effect.sync(() => (linkedAway(file), true)) });
    const link = fs.lstatSync(file).isSymbolicLink() && fs.readlinkSync(file);
    expect({ undone: stateOf(undone), link, bytes: bytesOf(file), leftovers: leftovers(file), again: undoneBy(await undoIn(where, id)) }).toEqual({
      undone: "ClientRegistrationChanged",
      link: path.join(path.dirname(file), "..", "kept-settings"),
      bytes: text,
      leftovers: [],
      again: byHand,
    });
  });

  test.each(reallyChanged)("and that is %s after an undo without a connect before it ends in ClientRegistrationChanged with the old receipt", async (_, edit) => {
    const { where, file, first, text } = await followed("undo-then-changed");
    expect(undoneBy(await undoIn(where, id))).toEqual(byHand);
    const edited = edit(client, text);
    fs.writeFileSync(file, edited);
    const changed: Outcome = { error: { _tag: "ClientRegistrationChanged", receipt: String(first) } };
    expect({ answers: [await undoIn(where, id), await connectIn(where, id)], bytes: bytesOf(file) }).toEqual({ answers: [changed, changed], bytes: edited });
  });

  test.each<readonly [string, (text: string) => string]>([
    ["exactly as shown", (text) => text],
    ["with a variable in its env", (text) => withFields(client, text, { env: { DEBUG: "1" } })],
  ])("%s keeps its bytes when the connect is cut, and the next connect after a start is already configured", async (_, edit) => {
    const { where, file, text } = await followed("followed-cut", edit);
    const { killed } = await cutAt(where, id, "connect", "connect:intent");
    await reconcileIn(where);
    expect({ killed, connected: stateOf(await connectIn(where, id)), bytes: bytesOf(file) }).toEqual({ killed: true, connected: "already_configured", bytes: text });
  });
});

describe.each([["TOML", "codex-cli"], ["JSON", "claude-desktop"]] as const)("a registered %s entry", (_, id) => {
  const client = definition(id);

  const connectAs = async (where: Root, profile: string) => outcomeOf(await using(where, (configurator) => configurator.connect({ client, profile })));

  const registered = async (label: string) => {
    const where = rootIn(`${label}-${id}`, moved);
    prepareDirectory(where, client);
    const receipt = field(await connectIn(where, id), "receipt");
    const file = destinationIn(where, client);
    return { where, file, receipt, own: bytesOf(file) ?? "" };
  };

  const argumentsFor = (where: Root, profile: string) =>
    `["--client-profile", "${profile}", "--installation", "${installationOf(where)}"]\n`;

  const replacementOf = (outcome: Outcome) => [stateOf(outcome), field(outcome, "reason"), field(outcome, "step")];

  const argumentsAlone = (where: Root, profile: string) => ["client_managed", "replacement", { kind: "add", key: [...client.format.key, "args"].join("."), entry: argumentsFor(where, profile), after: client.after }];

  test.each(reallyChanged)("that got a variable in its env, was connected again and is then %s ends in ClientRegistrationChanged with its receipt", async (_, edit) => {
    const { where, file, receipt, own } = await registered("extras-changed");
    fs.writeFileSync(file, withEnv(client, own));
    const connected = stateOf(await connectIn(where, id));
    const edited = edit(client, withEnv(client, own));
    fs.writeFileSync(file, edited);
    const changed: Outcome = { error: { _tag: "ClientRegistrationChanged", receipt: String(receipt) } };
    expect({ connected, answers: [await undoIn(where, id), await connectIn(where, id), await undoIn(where, id)], bytes: bytesOf(file) }).toEqual({ connected: "already_configured", answers: [changed, changed, changed], bytes: edited });
  });

  test("that got a variable in its env and lost it again is registered as before, and an undo removes the file", async () => {
    const { where, file, receipt, own } = await registered("extras-removed");
    fs.writeFileSync(file, withEnv(client, own));
    const extended = stateOf(await connectIn(where, id));
    fs.writeFileSync(file, own);
    const restored = await connectIn(where, id);
    const undone = await undoIn(where, id);
    expect({ extended, restored: [stateOf(restored), field(restored, "receipt")], undone: [stateOf(undone), field(undone, "receipt")], file: bytesOf(file) }).toEqual({ extended: "already_configured", restored: ["already_registered", receipt], undone: ["removed", receipt], file: undefined });
  });

  test("with a variable in its env gets a step with the arguments alone once the installation id changed, and is configured again once they are in place", async () => {
    const { where, file, own } = await registered("extras-outdated");
    const extended = withEnv(client, own);
    fs.writeFileSync(file, extended);
    const old = installationOf(where);
    const connected = stateOf(await connectIn(where, id));
    fs.rmSync(installationFile(where.data));
    const shown = replacementOf(await connectIn(where, id));
    const followed = extended.replace(old, installationOf(where));
    fs.writeFileSync(file, followed);
    expect({ connected, shown, again: stateOf(await connectIn(where, id)), undone: undoneBy(await undoIn(where, id)), bytes: bytesOf(file) }).toEqual({
      connected: "already_configured",
      shown: argumentsAlone(where, "default"),
      again: "already_configured",
      undone: byHand,
      bytes: followed,
    });
  });

  test.each<readonly [string, (text: string) => string, string, string]>([
    ["", (text) => text, "already_registered", "removed"],
    [" and has a variable in its env", (text) => withEnv(client, text), "already_configured", "client_managed"],
  ])("that the person moved to another profile%s gets a step with the arguments alone for the profile before", async (_, edit, again, undone) => {
    const { where, file } = await registered("profile-before");
    const text = edit(stepText(await connectAs(where, "work")));
    fs.writeFileSync(file, text);
    const back = replacementOf(await connectAs(where, "default"));
    const kept = bytesOf(file);
    fs.writeFileSync(file, text.replace('"work"', '"default"'));
    expect({ back, kept, again: stateOf(await connectAs(where, "default")), undone: stateOf(await undoIn(where, id)) }).toEqual({ back: argumentsAlone(where, "default"), kept: text, again, undone });
  });
});

describe("a file that OwnMCP created and that this user may not write any more", () => {
  const icacls = (...args: ReadonlyArray<string>) => Bun.spawnSync(["icacls", ...args]).stdout.toString();
  const user = process.env["USERNAME"] ?? "";
  const rightsOf = (file: string) => (posix ? fs.statSync(file).mode : icacls(file));
  const administrators = "*S-1-5-32-544";

  beforeAll(() => {
    if (!posix) dropRestoreRight();
  });

  test.each<readonly [string, (file: string) => void]>(
    posix
      ? [["has the mode 400", (file) => fs.chmodSync(file, 0o400)]]
      : [
          ["denies its user to write", (file) => void icacls(file, "/deny", `${user}:(WD,AD)`)],
          ["lets its user read only", (file) => void icacls(file, "/inheritance:r", "/grant:r", `${user}:(R)`, "/remove:g", administrators)],
          ["is read-only", (file) => fs.chmodSync(file, 0o444)],
        ],
  )("and that %s keeps its bytes and its rights at an undo, and the answer has the step by hand", async (_, close) => {
    const where = rootIn("created-closed");
    const client = definition("codex-cli");
    prepareDirectory(where, client);
    const created = stateOf(await connectIn(where, "codex-cli"));
    const file = destinationIn(where, client);
    const written = bytesOf(file);
    close(file);
    const rights = rightsOf(file);
    const undone = await undoIn(where, "codex-cli");
    expect({ created, undone: [stateOf(undone), field(undone, "reason")], bytes: bytesOf(file), rights: rightsOf(file) }).toEqual({ created: "applied", undone: ["client_managed", "no_qualified_operation"], bytes: written, rights });
  });
});

describe.skipIf(!posix)("the program of the vendor changes its own settings", () => {
  const vendors = ["claude-code", "codex-cli", "antigravity-cli"] as const;

  const added = { "claude-code": { env: {} }, "codex-cli": {}, "antigravity-cli": { disabled: false } };

  const token = "TOKEN-VALUE-5d1e";

  const claudeBefore = JSON.stringify({ numStartups: 4, mcpServers: { other: { command: "x", env: { KEY: token } }, third: { type: "http", url: "https://example.com" } } }, null, 2);

  const codexBefore = `model = "m"\nsince = 2026-01-01T00:00:00Z\n\n# about other\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.other.env]\nKEY = "${token}"\n\n[tools]\nweb = true\n`;

  const antigravityBefore = JSON.stringify({ more: true, mcpServers: { other: { command: "x", env: { KEY: token } }, third: { serverUrl: "https://example.com" } } }, null, 2);

  const beforeOf = { "claude-code": claudeBefore, "codex-cli": codexBefore, "antigravity-cli": antigravityBefore };

  type Setup = { readonly fault?: string; readonly build?: string; readonly text?: (where: Root) => string | undefined };

  const placed = (label: string, id: VendorClient, { fault, build, text = () => beforeOf[id] }: Setup = {}) => {
    const where = rootIn(label);
    const file = destinationIn(where, definition(id));
    const before = text(where);
    if (before !== undefined) write(file, before);
    installVendor(where, id, { ...(fault === undefined ? {} : { fault }), ...(build === undefined ? {} : { build }) });
    return { where, file, before };
  };

  const programIs = (where: Root, id: VendorClient, fault: string) => installVendor(where, id, { fault });

  type Settings = { readonly [name: string]: unknown };

  const settingsIn = (id: VendorClient, file: string) => {
    const text = bytesOf(file);
    return text === undefined ? undefined : (decoded(definition(id), text) as Settings);
  };

  const tableOf = (id: VendorClient) => definition(id).format.key[0];

  const entriesIn = (id: VendorClient, file: string) => (settingsIn(id, file)?.[tableOf(id)] ?? {}) as Settings;

  const ownIn = (id: VendorClient, file: string) => entriesIn(id, file)["ownmcp"];

  const callsOf = (where: Root) => (bytesOf(vendorCalls(where)) ?? "").split("\n").flatMap((line) => (line === "" ? [] : [JSON.parse(line)]));

  const described = (outcome: Outcome) => [stateOf(outcome), field(outcome, "reason"), field(outcome, "changed")];

  const entryText = (id: VendorClient, command: string, args: ReadonlyArray<string>, extra = "") =>
    id !== "codex-cli"
      ? JSON.stringify({ mcpServers: { other: { command: "x" }, ownmcp: { ...(id === "claude-code" ? { type: "stdio" } : {}), command, args, ...added[id] } } })
      : `[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.ownmcp]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n${extra}\n[tools]\nweb = true\n`;

  const commandIn = (outcome: Outcome) => Reflect.get(Object(field(outcome, "step")), "command");

  const profiled = (profile: string, installation: string) => ["--client-profile", profile, "--installation", installation];

  test.each(vendors)("%s: connect, connect again, undo and undo again leave every other entry and setting as it was", async (id) => {
    const { where, file } = placed("vendor-round", id);
    const { [tableOf(id)]: _, ...rest } = settingsIn(id, file) ?? {};
    const entries = entriesIn(id, file);
    const first = await connectIn(where, id);
    const connected = settingsIn(id, file);
    const outcomes = [first, await connectIn(where, id), await undoIn(where, id), await undoIn(where, id)];
    const numbered = id === "claude-code" ? { numStartups: 1 } : {};
    expect({ outcomes: outcomes.map(described), receipts: new Set(outcomes.map((outcome) => field(outcome, "receipt"))).size, connected, after: settingsIn(id, file) }).toEqual({
      outcomes: [["applied"], ["already_registered"], ["removed"], ["removed"]].map(([state]) => [state, undefined, undefined]),
      receipts: 1,
      connected: { ...rest, ...numbered, [tableOf(id)]: { ...entries, ownmcp: { ...expectedEntry(where, definition(id)), ...added[id] } } },
      after: { ...rest, ...numbered, [tableOf(id)]: entries },
    });
  });

  test.each(vendors)("%s: a connect creates the missing settings, and its undo keeps the entries that came later", async (id) => {
    const { where, file } = placed("vendor-missing", id, { text: () => undefined });
    const onlyVendor = { qualifies: (_: LocalClient, operation: string) => Effect.succeed(operation === "vendorWrite") };
    const applied = await connectIn(where, id, onlyVendor);
    const text = bytesOf(file) ?? "";
    fs.writeFileSync(file, id !== "codex-cli" ? text.replace('"mcpServers":{', '"mcpServers":{"later":{"command":"y"},') : `${text}\n[mcp_servers.later]\ncommand = "y"\n`);
    expect({ applied: described(applied), undone: described(await undoIn(where, id)), entries: entriesIn(id, file) }).toEqual({ applied: ["applied", undefined, undefined], undone: ["removed", undefined, undefined], entries: { later: { command: "y" } } });
  });

  test("an undo right after a connect removes the entry alone, also where the removal of a whole file qualifies", async () => {
    const { where, file } = placed("vendor-whole", "claude-code");
    await connectIn(where, "claude-code");
    const undone = await undoIn(where, "claude-code", { qualified: true });
    expect({ undone: described(undone), entries: Object.keys(entriesIn("claude-code", file)) }).toEqual({ undone: ["removed", undefined, undefined], entries: ["other", "third"] });
  });

  test("the ChatGPT desktop app gets and loses its entry through the Codex program that reads the same file", async () => {
    const { where, file } = placed("vendor-desktop", "codex-cli");
    const applied = await connectIn(where, "codex-desktop");
    const written = ownIn("codex-cli", file);
    expect({ applied: described(applied), written, undone: described(await undoIn(where, "codex-desktop")), left: ownIn("codex-cli", file) }).toEqual({
      applied: ["applied", undefined, undefined],
      written: expectedEntry(where, definition("codex-cli")),
      undone: ["removed", undefined, undefined],
      left: undefined,
    });
  });

  test("the Antigravity desktop app gets and loses its entry through the terminal program that reads the same file", async () => {
    const { where, file } = placed("vendor-antigravity-desktop", "antigravity-cli");
    const applied = await connectIn(where, "antigravity-desktop");
    const written = ownIn("antigravity-cli", file);
    expect({ applied: described(applied), written, undone: described(await undoIn(where, "antigravity-desktop")), left: ownIn("antigravity-cli", file) }).toEqual({
      applied: ["applied", undefined, undefined],
      written: { ...expectedEntry(where, definition("antigravity-cli")), disabled: false },
      undone: ["removed", undefined, undefined],
      left: undefined,
    });
  });

  describe("the settings file of Antigravity", () => {
    const own = (where: Root, profile = "default") => JSON.stringify(expectedEntry(where, definition("antigravity-cli"))).replace('"default"', JSON.stringify(profile));

    test("that is empty is written, and the undo takes the entry out again", async () => {
      const { where, file } = placed("vendor-empty", "antigravity-cli", { text: () => "" });
      const applied = await connectIn(where, "antigravity-cli");
      const written = ownIn("antigravity-cli", file);
      expect({ applied: described(applied), written, undone: described(await undoIn(where, "antigravity-cli")), entries: entriesIn("antigravity-cli", file) }).toEqual({
        applied: ["applied", undefined, undefined],
        written: { ...expectedEntry(where, definition("antigravity-cli")), disabled: false },
        undone: ["removed", undefined, undefined],
        entries: {},
      });
    });

    const noted: ReadonlyArray<readonly [string, (entries: string) => string]> = [
      ["a comment above a server", (entries) => `{\n  "mcpServers": {\n    // work\n    "other": { "command": "x" }${entries}\n  }\n}\n`],
      ["a comment in a block", (entries) => `/* mine */\n{ "mcpServers": { "other": { "command": "x" }${entries} } }\n`],
      ["a comma at the end", (entries) => `{\n  "mcpServers": {\n    "other": { "command": "x" }${entries},\n  },\n}\n`],
    ];

    test.each(noted)("with %s keeps every byte, and the steps of connect, of another profile and of undo have no command, because the command of Antigravity would drop it and would replace an entry of the same name", async (_, text) => {
      const cases = [
        { text: () => text(""), change: (where: Root) => connectIn(where, "antigravity-cli") },
        { text: (where: Root) => text(`, "ownmcp": ${own(where, "work")}`), change: (where: Root) => connectIn(where, "antigravity-cli") },
        { text: (where: Root) => text(`, "ownmcp": ${own(where)}`), change: (where: Root) => undoIn(where, "antigravity-cli") },
      ];
      const seen: Array<unknown> = [];
      for (const { text: before, change } of cases) {
        const { where, file, before: written } = placed("vendor-noted", "antigravity-cli", { text: before });
        const outcome = await change(where);
        seen.push([...described(outcome), Reflect.get(Object(field(outcome, "step")), "key"), commandIn(outcome), bytesOf(file) === written, callsOf(where)]);
      }
      expect(seen).toEqual([
        ["client_managed", "existing_file", undefined, "mcpServers.ownmcp", undefined, true, []],
        ["client_managed", "replacement", undefined, "mcpServers.ownmcp.args", undefined, true, []],
        ["client_managed", "shared_file", undefined, "mcpServers.ownmcp", undefined, true, []],
      ]);
    });

    const commentsIn = (text: string) => text.match(/\/\/.*|\/\*.*?\*\//gu) ?? [];

    const followed = (text: string | undefined, { entry, place }: { readonly entry: string; readonly place?: string }) => {
      if (place === "whole_file") return entry;
      const before = text ?? "";
      if (place === undefined) return `${before}${entry}`;
      const start = before.indexOf("{", place === "start_of_file" ? 0 : before.indexOf('"mcpServers"')) + 1;
      return `${before.slice(0, start)}\n${entry}${before.slice(start)}`;
    };

    test.each([
      ["no file", undefined, "whole_file", [], JSON.parse],
      ["an empty file", "", "whole_file", [], JSON.parse],
      ["a file without a setting", "{}\n", "whole_file", [], JSON.parse],
      ["a file with settings alone", '{ "theme": "dark" }\n', "start_of_file", [], JSON.parse],
      ["a file whose servers are switched off by a comment", '{\n  // "mcpServers": { "other": { "command": "x" } }\n}\n', "start_of_file", [], Bun.JSONC.parse],
      ["a file with a note alone", "// my notes\n", undefined, [], Bun.JSONC.parse],
      ["a file without a server", '{ "mcpServers": {} }\n', "start_of_servers", [], JSON.parse],
      ["a file with another server", '{ "mcpServers": { "other": { "command": "x" } } }\n', "start_of_servers", ["other"], JSON.parse],
      ...noted.map(([name, text]) => [name, text(""), "start_of_servers", ["other"], Bun.JSONC.parse] as const),
    ] as const)("with %s gets the entry of OwnMCP by hand, and every other server, setting and comment stays", async (_, before, place, others, parse) => {
      const { where, file } = placed("vendor-by-hand", "antigravity-cli", { text: () => before });
      const outcome = await connectIn(where, "antigravity-desktop", { qualifies: () => Effect.succeed(false) });
      const step = Object(field(outcome, "step"));
      write(file, followed(bytesOf(file), step));
      const after = bytesOf(file) ?? "";
      const { mcpServers, ...settings } = Object(parse(after));
      const servers = Object(mcpServers);
      expect({ state: stateOf(outcome), place: step.place, servers: Object.keys(servers).sort(), own: servers.ownmcp, settings, comments: commentsIn(after) }).toEqual({
        state: "client_managed",
        place,
        servers: [...others, "ownmcp"].sort(),
        own: expectedEntry(where, definition("antigravity-desktop")),
        settings: before?.includes('"theme"') === true ? { theme: "dark" } : {},
        comments: commentsIn(before ?? ""),
      });
    });

    test("whose entry names another profile shows the new entry alone, so that it goes in place of the old one", async () => {
      const { where } = placed("vendor-by-hand-replacement", "antigravity-cli", { text: (root) => `{ "mcpServers": { "other": { "command": "x" }, "ownmcp": ${own(root, "work")} } }` });
      const outcome = await connectIn(where, "antigravity-cli", { qualifies: () => Effect.succeed(false) });
      const { entry, place } = Object(field(outcome, "step"));
      expect([...described(outcome), place, JSON.parse(`{${entry}}`)]).toEqual(["client_managed", "replacement", undefined, undefined, { ownmcp: expectedEntry(where, definition("antigravity-cli")) }]);
    });

    test.skipIf(!posix)("that is a link stays one, and the steps of connect and undo are for the file, because the command of Antigravity would replace the link with a file", async () => {
      const cases = [
        { text: () => '{ "mcpServers": {} }', change: (where: Root) => connectIn(where, "antigravity-cli") },
        { text: (where: Root) => `{ "mcpServers": { "ownmcp": ${own(where)} } }`, change: (where: Root) => undoIn(where, "antigravity-cli") },
      ];
      const seen: Array<unknown> = [];
      for (const { text, change } of cases) {
        const { where, file, before } = placed("vendor-linked", "antigravity-cli", { text });
        linkedAway(file);
        const outcome = await change(where);
        seen.push([...described(outcome), commandIn(outcome), fs.lstatSync(file).isSymbolicLink(), bytesOf(file) === before, callsOf(where)]);
      }
      expect(seen).toEqual([
        ["client_managed", "existing_file", undefined, undefined, true, true, []],
        ["client_managed", "shared_file", undefined, undefined, true, true, []],
      ]);
    });

    test("with a comment and a foreign entry yields NameInUse and keeps every byte", async () => {
      const text = '{\n  // mine\n  "mcpServers": { "ownmcp": { "command": "/usr/bin/other" } }\n}\n';
      const { where, file } = placed("vendor-noted-foreign", "antigravity-cli", { text: () => text });
      expect({ outcome: described(await connectIn(where, "antigravity-cli"))[0], bytes: bytesOf(file), calls: callsOf(where) }).toEqual({ outcome: "NameInUse", bytes: text, calls: [] });
    });

    test("that is ordinary and gets no write has a step without a command, because the command of Antigravity would replace an entry that takes the name", async () => {
      const { where, file, before } = placed("vendor-unqualified", "antigravity-cli");
      const outcome = await connectIn(where, "antigravity-cli", { qualifies: () => Effect.succeed(false) });
      expect({ outcome: described(outcome), command: commandIn(outcome), bytes: bytesOf(file) }).toEqual({ outcome: ["client_managed", "existing_file", undefined], command: undefined, bytes: before });
    });
  });

  describe("the test of the own side", () => {
    test.each(vendors)("%s: a silent ownmcp-stdio yields InstalledCommandFailed, starts no program of the vendor and leaves the file", async (id) => {
      const { where, file, before } = placed("vendor-own-side", id);
      const outcome = await connectIn(where, id, { answers: () => Effect.succeed(false) });
      expect({ outcome, bytes: bytesOf(file), calls: callsOf(where) }).toEqual({ outcome: { error: { _tag: "InstalledCommandFailed" } }, bytes: before, calls: [] });
    });

    test("a silent ownmcp-stdio also stops the creation of a missing file and leaves the folder empty", async () => {
      const where = rootIn("vendor-own-creation");
      const folder = prepareDirectory(where, definition("codex-cli"));
      const outcome = await connectIn(where, "codex-cli", { answers: () => Effect.succeed(false) });
      expect({ outcome, files: fs.readdirSync(folder) }).toEqual({ outcome: { error: { _tag: "InstalledCommandFailed" } }, files: [] });
    });

    test.each([
      ["the revision that OwnMCP serves", `{"jsonrpc":"2.0","id":1,"result":{"supportedVersions":["2026-07-28"]}}`, true],
      ["an error", `{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}`, false],
      ["an answer to another request", `{"jsonrpc":"2.0","id":7,"result":{"supportedVersions":["2026-07-28"]}}`, false],
      ["no line", "", false],
    ])("takes a command that answers with %s as %p", async (_, line, passed) => {
      const command = path.join(rootIn("own-side").root, "ownmcp-stdio");
      fs.writeFileSync(command, `#!/bin/sh\nread -r request\necho '${line}'\n`, { mode: 0o755 });
      expect(await Effect.runPromise(answersItself({ command, args: [] }))).toBe(passed as boolean);
    });

    test("takes a missing command as failed", async () => {
      expect(await Effect.runPromise(answersItself({ command: path.join(rootIn("own-side").root, "missing"), args: [] }))).toBe(false);
    });
  });

  describe("a name that is taken", () => {
    test.each(vendors)("%s: a foreign entry yields NameInUse, and no program of the vendor writes", async (id) => {
      const { where, file, before } = placed("vendor-foreign", id, { text: () => entryText(id, "/usr/bin/other", ["serve"]) });
      expect({ outcome: described(await connectIn(where, id))[0], bytes: bytesOf(file), calls: callsOf(where) }).toEqual({ outcome: "NameInUse", bytes: before, calls: [] });
    });

    test.each<readonly [VendorClient, string]>([
      ["claude-code", "taken"],
      ["codex-cli", "taken"],
      ["codex-cli", "taken after its read"],
    ])("%s: an entry that takes the name before the write (%s) stays and yields NameInUse", async (id, fault) => {
      const { where, file } = placed("vendor-taken", id, { fault });
      expect({ outcome: described(await connectIn(where, id))[0], entry: ownIn(id, file) }).toEqual({ outcome: "NameInUse", entry: { command: "/usr/bin/theirs" } });
    });

    test.each(vendors)("%s: an entry that takes the name while OwnMCP tests itself stays and yields NameInUse, and no program of the vendor writes", async (id) => {
      const { where, file } = placed("vendor-taken-early", id);
      const theirs = entryText(id, "/usr/bin/theirs", []);
      const outcome = await connectIn(where, id, { answers: () => Effect.sync(() => (fs.writeFileSync(file, theirs), true)) });
      expect({ outcome: described(outcome)[0], bytes: bytesOf(file), calls: callsOf(where) }).toEqual({ outcome: "NameInUse", bytes: theirs, calls: [] });
    });

    const older: ReadonlyArray<readonly [string, (where: Root) => ReadonlyArray<string>]> = [
      ["another installation", () => profiled("default", otherId)],
      ["another profile", (where) => profiled("work", installationOf(where))],
    ];

    test.each(vendors.flatMap((id) => older.map(([name, args]) => [id, name, args] as const)))("%s: the own entry of %s is replaced, and the others stay", async (id, _, args) => {
      const { where, file } = placed("vendor-outdated", id, { text: (root) => entryText(id, root.command, args(root)) });
      const outcome = await connectIn(where, id);
      expect({ outcome: described(outcome), own: ownIn(id, file), other: entriesIn(id, file)["other"], writes: callsOf(where).length }).toEqual({
        outcome: ["applied", undefined, undefined],
        own: { ...expectedEntry(where, definition(id)), ...added[id] },
        other: { command: "x" },
        writes: id === "codex-cli" ? 1 : 2,
      });
    });

    test("codex-cli: the replacement keeps the limits that a person added, and the next connect finds it registered", async () => {
      const { where, file } = placed("vendor-limits", "codex-cli", { text: (root) => entryText("codex-cli", root.command, profiled("default", otherId), 'enabled_tools = ["ownmcp_status_show"]\n') });
      const outcomes = [await connectIn(where, "codex-cli"), await connectIn(where, "codex-cli")];
      expect({ outcomes: outcomes.map(stateOf), own: ownIn("codex-cli", file) }).toEqual({ outcomes: ["applied", "already_registered"], own: { ...expectedEntry(where, definition("codex-cli")), enabled_tools: ["ownmcp_status_show"] } });
    });

    test.each<readonly [string, VendorClient, (where: Root) => string]>([
      ["a value that a person added to the env of an older Claude Code entry", "claude-code", (where) => JSON.stringify({ mcpServers: { ownmcp: { type: "stdio", command: where.command, args: profiled("default", otherId), env: { KEY: token } } } })],
      ["an older Codex entry that is switched off", "codex-cli", (where) => entryText("codex-cli", where.command, profiled("default", otherId), "enabled = false\n")],
    ])("%s keeps the file as it is and yields the step for its arguments", async (_, id, text) => {
      const { where, file, before } = placed("vendor-kept", id, { text });
      const outcome = await connectIn(where, id);
      expect({ outcome: described(outcome), key: Reflect.get(Object(field(outcome, "step")), "key"), bytes: bytesOf(file), calls: callsOf(where) }).toEqual({ outcome: ["client_managed", "replacement", undefined], key: `${tableOf(id)}.ownmcp.args`, bytes: before, calls: [] });
    });
  });

  const ownIs = (where: Root, profile = "default", installation = installationOf(where)) => ({ command: `command = ${JSON.stringify(where.command)}`, args: `args = ${JSON.stringify(profiled(profile, installation))}` });

  type Written = (own: { readonly command: string; readonly args: string }) => string;

  const others = '[mcp_servers.other]\ncommand = "x"\n';

  const table: Written = ({ command, args }) => `[mcp_servers.ownmcp]\n${command}\n${args}\n`;

  const inline: Written = ({ command, args }) => `[mcp_servers]\nownmcp = { ${command}, ${args} }\n`;

  const noted: Written = ({ command, args }) => `[mcp_servers.ownmcp]\n${command}\n# mine\n${args}\n\n${others}`;

  const notedArgs: Written = ({ command, args }) => `[mcp_servers.ownmcp]\n${command}\n${args.replace("[", "[ # mine\n")}\n`;

  describe("a config.toml that a write of Codex could damage", () => {
    test.each<readonly [string, string]>([
      ["all servers in one inline table", '\nmcp_servers = { other = { command = "x" } }\n'],
      ["all servers in one inline table with quotes", '"mcp_servers" = { other = { command = "x" } }\n'],
      ["a server under a dotted key at the top", '\nmcp_servers.other = { command = "x" }\n'],
      ["a server in dotted keys at the top", 'mcp_servers.other.command = "x"\n'],
      ["an empty inline table for the servers", 'mcp_servers = {}\n'],
      ["a server in dotted keys at the top and one below a header", 'mcp_servers.other.command = "x"\n\n[mcp_servers.third]\ncommand = "y"\n'],
      ["a table name with quotes", '["mcp_servers".other]\ncommand = "x"\n'],
    ])("with %s gets no write, and the step is the command of Codex, because an entry for the file would break it", async (_, text) => {
      const { where, file } = placed("vendor-inline", "codex-cli", { text: () => text });
      const outcomes = [await connectIn(where, "codex-cli"), await connectIn(where, "codex-desktop")];
      const command = ["codex", "mcp", "add", "ownmcp", "--", where.command, ...profiled("default", installationOf(where))];
      expect({ outcomes: outcomes.map((outcome) => [...described(outcome), commandIn(outcome)]), bytes: bytesOf(file), calls: callsOf(where) }).toEqual({ outcomes: outcomes.map(() => ["client_managed", "existing_file", undefined, command]), bytes: text, calls: [] });
    });

    test("an ordinary file that gets no write has a step without a command, and its entry fits below what is there", async () => {
      const { where, file } = placed("vendor-ordinary", "codex-cli");
      const outcome = await connectIn(where, "codex-cli", { qualifies: () => Effect.succeed(false) });
      fs.appendFileSync(file, `\n${String(Reflect.get(Object(field(outcome, "step")), "entry"))}`);
      const { other, ownmcp } = entriesIn("codex-cli", file);
      expect({ outcome: described(outcome), command: commandIn(outcome), other, ownmcp }).toEqual({ outcome: ["client_managed", "existing_file", undefined], command: undefined, other: { command: "x", env: { KEY: token } }, ownmcp: expectedEntry(where, definition("codex-cli")) });
    });

    test("that takes such a form while OwnMCP tests itself gets no write either", async () => {
      const { where, file } = placed("vendor-inline-late", "codex-cli");
      const late = '\nmcp_servers = { other = { command = "x" } }\n';
      const outcome = await connectIn(where, "codex-cli", { answers: () => Effect.sync(() => (fs.writeFileSync(file, late), true)) });
      expect({ outcome: described(outcome), bytes: bytesOf(file), calls: callsOf(where) }).toEqual({ outcome: ["client_managed", "existing_file", undefined], bytes: late, calls: [] });
    });

    const risky: ReadonlyArray<readonly [string, Written, boolean?]> = [
      ["in an inline table", inline, true],
      ["in an inline table with variables of the user", ({ command, args }) => `[mcp_servers]\nownmcp = { ${command}, ${args}, env = { A = "1" } }\n`, true],
      ["in dotted keys at the top", ({ command, args }) => `mcp_servers.ownmcp.${command}\nmcp_servers.ownmcp.${args}\n`, true],
      ["with a comment between its lines", noted],
      ["with a comment in its arguments", notedArgs],
      ["with an inline table of its own", (own) => `\n${table(own)}env = { A = "1" }\n`],
      ["with a table below it", (own) => `${table(own)}\n[mcp_servers.ownmcp.env]\nA = "1"\n`],
    ];

    test.each(risky)("an own entry %s gets no write at a change of its profile", async (_, text) => {
      const { where, file, before } = placed("vendor-risky", "codex-cli", { text: (root) => text(ownIs(root, "work")) });
      const outcome = await connectIn(where, "codex-cli");
      const { key, entry, command } = Object(field(outcome, "step"));
      expect({ outcome: described(outcome), step: [key, entry, command], bytes: bytesOf(file), calls: callsOf(where) }).toEqual({
        outcome: ["client_managed", "replacement", undefined],
        step: ["mcp_servers.ownmcp.args", `["--client-profile", "default", "--installation", "${installationOf(where)}"]\n`, undefined],
        bytes: before,
        calls: [],
      });
    });

    test.each(risky)("an own entry %s stays at an undo, and the answer has the step by hand", async (_, text, inKeys = false) => {
      const { where, file, before } = placed("vendor-risky-undo", "codex-cli", { text: (root) => text(ownIs(root)) });
      const outcome = await undoIn(where, "codex-cli");
      expect({ outcome: described(outcome), command: commandIn(outcome), bytes: bytesOf(file), calls: callsOf(where) }).toEqual({ outcome: ["client_managed", "shared_file", undefined], command: inKeys ? ["codex", "mcp", "remove", "ownmcp"] : undefined, bytes: before, calls: [] });
    });

    test.each<readonly [string, string, (text: string) => string]>([
      ["was moved into an inline table", "", (text) => text.replace(/^\[mcp_servers\.ownmcp\]\n(command = .*)\n(args = .*)\n/mu, "[mcp_servers]\nownmcp = { $1, $2 }\n")],
      ["has limits that a person wrote", 'enabled_tools = ["ownmcp_status_show"]\n', (text) => text],
    ])("an own entry that %s after it was registered gets its arguments alone as the step of another profile", async (_, extra, edit) => {
      const { where, file } = placed("vendor-registered", "codex-cli", { text: (root) => entryText("codex-cli", root.command, profiled("default", otherId), extra).replace(others, "") });
      const first = stateOf(await connectIn(where, "codex-cli"));
      const text = edit(bytesOf(file) ?? "");
      fs.writeFileSync(file, text);
      const outcome = await using(where, (configurator) => configurator.connect({ client: definition("codex-cli"), profile: "work" }), { qualifies: () => Effect.succeed(false) });
      const step = { kind: "add" as const, key: "mcp_servers.ownmcp.args", entry: `["--client-profile", "work", "--installation", "${installationOf(where)}"]\n`, after: definition("codex-cli").after };
      expect({ first, moved: text.includes("ownmcp = {"), outcome: Result.isSuccess(outcome) && outcome.success }).toEqual({ first: "applied", moved: extra === "", outcome: { state: "client_managed", destination: file, reason: "replacement", step } });
    });

    test.each<readonly [string, string]>([
      ["a server in an inline table below its header", '# note\n[mcp_servers]\nother = { command = "x" }\n'],
      ["a server in dotted keys below their header", '[mcp_servers]\nother.command = "x"\n'],
      ["an inline env of another server", `\n${others}env = { A = "1" }\n`],
      ["another inline table at the top", `\ntools = { web = true }\n\n${others}`],
      ["Windows line ends", others.replaceAll("\n", "\r\n")],
    ])("with %s is written, and the undo takes the entry out again", async (_, text) => {
      const { where, file } = placed("vendor-harmless", "codex-cli", { text: () => text });
      const before = settingsIn("codex-cli", file);
      const outcomes = [await connectIn(where, "codex-cli"), await undoIn(where, "codex-cli")];
      expect({ outcomes: outcomes.map(described), after: settingsIn("codex-cli", file) }).toEqual({ outcomes: [["applied", undefined, undefined], ["removed", undefined, undefined]], after: before });
    });
  });

  describe("a settings file that this user may not write", () => {
    const closing: ReadonlyArray<readonly [string, (file: string) => () => void]> = [
      ...([0o400, 0o444] as const).map((mode) => [`with the mode ${mode.toString(8)}`, (file: string) => (fs.chmodSync(file, mode), () => fs.chmodSync(file, 0o600))] as const),
      [
        "that is a link into a closed folder",
        (file) => {
          const folder = path.join(path.dirname(file), "closed");
          const target = path.join(folder, "settings");
          fs.mkdirSync(folder);
          fs.renameSync(file, target);
          fs.symlinkSync(target, file);
          fs.chmodSync(folder, 0o500);
          return () => fs.chmodSync(folder, 0o700);
        },
      ],
    ];

    test.each(vendors.flatMap((id) => closing.map(([name, close]) => [id, name, close] as const)))("%s: a file %s keeps every byte, and connect and undo answer with the step by hand", async (id, _, close) => {
      const { where, file, before } = placed("vendor-closed", id);
      const connecting = close(file);
      const connected = described(await connectIn(where, id));
      const kept = bytesOf(file) === before;
      const calls = callsOf(where);
      connecting();
      const again = placed("vendor-closed-undo", id);
      await connectIn(again.where, id);
      const written = bytesOf(again.file);
      const undoing = close(again.file);
      const undone = described(await undoIn(again.where, id));
      const left = bytesOf(again.file) === written;
      undoing();
      expect({ connected, kept, calls, undone, left }).toEqual({ connected: ["client_managed", "existing_file", undefined], kept: true, calls: [], undone: ["client_managed", "shared_file", undefined], left: true });
    });
  });

  describe("the comparison after a write", () => {
    const damages: ReadonlyArray<readonly [VendorClient, string, string]> = [
      ["claude-code", "loses", "mcpServers.other"],
      ["claude-code", "changes", "mcpServers.other"],
      ["antigravity-cli", "loses", "mcpServers.other"],
      ["antigravity-cli", "changes", "mcpServers.other"],
      ["codex-cli", "loses", "mcp_servers.other"],
      ["codex-cli", "changes", "model"],
    ];

    test.each(damages)("%s: a program that %s something else is named in the answer of the connect and of the undo", async (id, fault, name) => {
      const connecting = placed("vendor-damage-add", id, { fault, text: () => beforeOf[id].replace(/\n\[mcp_servers\.other\.env\]\n.*\n/u, "") });
      const connected = await connectIn(connecting.where, id);
      const undoing = placed("vendor-damage-remove", id, { text: () => beforeOf[id].replace(/\n\[mcp_servers\.other\.env\]\n.*\n/u, "") });
      await connectIn(undoing.where, id);
      programIs(undoing.where, id, fault);
      const undone = await undoIn(undoing.where, id);
      expect({ connected: described(connected), undone: described(undone), secret: JSON.stringify([connected, undone]).includes(token) }).toEqual({ connected: ["applied", undefined, [name]], undone: ["removed", undefined, [name]], secret: false });
    });

    test("a program that loses an entry while it removes the older one is not asked to add the new one", async () => {
      const { where, file } = placed("vendor-damage-replace", "claude-code", { fault: "loses", text: (root) => entryText("claude-code", root.command, profiled("default", otherId)) });
      const outcome = await connectIn(where, "claude-code");
      expect({ outcome: described(outcome), entries: entriesIn("claude-code", file), calls: callsOf(where).length }).toEqual({ outcome: ["client_managed", "existing_file", ["mcpServers.other"]], entries: {}, calls: 1 });
    });

    test.each(vendors)("%s: a program that breaks the file yields an unresolved answer that names every other entry", async (id) => {
      const { where } = placed("vendor-breaks", id, { fault: "breaks" });
      const outcome = await connectIn(where, id);
      const changed = { "claude-code": ["mcpServers.other", "mcpServers.third"], "codex-cli": ["mcp_servers.other", "model", "since", "tools"], "antigravity-cli": ["mcpServers.other", "mcpServers.third", "more"] }[id];
      expect([stateOf(outcome), field(outcome, "observed"), field(outcome, "changed")]).toEqual(["unresolved", "unreadable", changed]);
    });

    test.each(vendors)("%s: a program that reports success and writes nothing leaves the step by hand, for the connect and the undo", async (id) => {
      const { where, file, before } = placed("vendor-lies", id, { fault: "lies" });
      const connected = await connectIn(where, id);
      const kept = bytesOf(file) === before;
      programIs(where, id, "none");
      await connectIn(where, id);
      programIs(where, id, "lies");
      const undone = await undoIn(where, id);
      expect({ connected: described(connected), kept, undone: described(undone), present: ownIn(id, file) !== undefined }).toEqual({ connected: ["client_managed", "existing_file", undefined], kept: true, undone: ["client_managed", "shared_file", undefined], present: true });
    });

    test.each(vendors)("%s: a program that fails after its write counts by the file", async (id) => {
      const { where, file } = placed("vendor-late-failure", id, { fault: "fails after its write" });
      const connected = stateOf(await connectIn(where, id));
      const written = ownIn(id, file) !== undefined;
      expect({ connected, written, undone: stateOf(await undoIn(where, id)), left: ownIn(id, file) }).toEqual({ connected: "applied", written: true, undone: "removed", left: undefined });
    });
  });

  test.each(vendors)("%s: no file of OwnMCP and no answer holds a value of the settings", async (id) => {
    const { where } = placed("vendor-secret", id);
    const outcomes = [await connectIn(where, id), await undoIn(where, id)];
    const stored = fs.readdirSync(where.data).map((name) => fs.readFileSync(path.join(where.data, name)).toString("latin1"));
    const copies = fs.readdirSync(path.dirname(destinationIn(where, definition(id)))).filter((name) => /ownmcp|bak|backup/u.test(name));
    expect({ states: outcomes.map(stateOf), stored: stored.some((text) => text.includes(token)), answered: JSON.stringify(outcomes).includes(token), copies }).toEqual({ states: ["applied", "removed"], stored: false, answered: false, copies: [] });
  });

  test("Claude Code gets both quiet variables, a folder without project settings and the values as they are, at the add and the remove", async () => {
    const where = rootIn("vendor-verbatim");
    const command = path.join(where.root, "Own $HOME `id` 'MCP' \"x\" %PATH% & ;", "ownmcp-stdio");
    const odd = { ...where, command };
    write(destinationIn(odd, definition("claude-code")), claudeBefore);
    installVendor(odd, "claude-code");
    await connectIn(odd, "claude-code");
    await undoIn(odd, "claude-code");
    const args = expectedEntry(odd, definition("claude-code")).args;
    expect(callsOf(odd)).toEqual([
      { args: ["mcp", "add", "--transport", "stdio", "--scope", "user", "ownmcp", "--", command, ...args], cwd: "/", quiet: ["1", "1"] },
      { args: ["mcp", "remove", "ownmcp", "--scope", "user"], cwd: "/", quiet: ["1", "1"] },
    ]);
  });

  test("Codex gets no value of the entry as an argument, and starts without plugins and without its sign-in", async () => {
    const { where, file } = placed("vendor-arguments", "codex-cli");
    await connectIn(where, "codex-cli");
    expect({ calls: callsOf(where).map(({ args, cwd }) => ({ args, cwd })), written: ownIn("codex-cli", file) !== undefined }).toEqual({
      calls: [{ args: ["-c", "features.plugins=false", "-c", "cli_auth_credentials_store=ephemeral", "app-server"], cwd: "/" }],
      written: true,
    });
  });

  test("Codex that works on another file is not asked to write", async () => {
    const { where, file, before } = placed("vendor-elsewhere", "codex-cli", { fault: "reads another file" });
    expect({ outcome: described(await connectIn(where, "codex-cli")), bytes: bytesOf(file) }).toEqual({ outcome: ["client_managed", "existing_file", undefined], bytes: before });
  });

  test.each(vendors)("%s: a program that hangs ends with the program it started once its time is up, and the step by hand follows", async (id) => {
    const { where, file, before } = placed("vendor-hangs", id, { fault: "hangs" });
    const began = performance.now();
    const outcome = await connectIn(where, id, { vendorWait: 1500 });
    const inTime = performance.now() - began < 10_000;
    const pids: ReadonlyArray<number> = callsOf(where).flatMap(({ pids = [] }) => pids);
    const alive = pids.filter((pid) => Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim().replace(/^Z.*/u, "") !== "");
    expect({ outcome: described(outcome), inTime, started: pids.length, alive, bytes: bytesOf(file) }).toEqual({ outcome: ["client_managed", "existing_file", undefined], inTime: true, started: 2, alive: [], bytes: before });
  });

  describe("an engine that stops", () => {
    const openClaims = (where: Root) => Effect.runPromise(Effect.scoped(Effect.flatMap(openJournal(journalIn(where.data), osUserOf(system)), (journal) => journal.open)));

    test.each<readonly [VendorClient, Point, string]>(vendors.flatMap((id) => [[id, "connect:asked", "applied"], [id, "connect:changed", "already_registered"]] as const))("%s: a connect stopped after %s is settled at the next start by the file, and the next connect answers %s", async (id, point, next) => {
      const { where, file } = placed("vendor-cut-connect", id);
      const { killed } = await cutAt(where, id, "connect", point);
      await reconcileIn(where);
      const claims = await openClaims(where);
      const again = stateOf(await connectIn(where, id));
      expect({ killed, claims, again, own: ownIn(id, file) !== undefined, undone: stateOf(await undoIn(where, id)) }).toEqual({ killed: true, claims: [], again: next, own: true, undone: "removed" });
    });

    test.each<readonly [VendorClient, Point]>(vendors.flatMap((id) => [[id, "undo:asked"], [id, "undo:changed"]] as const))("%s: an undo stopped after %s is settled at the next start by the file, and the next undo answers removed", async (id, point) => {
      const { where, file } = placed("vendor-cut-undo", id);
      await connectIn(where, id);
      const { killed } = await cutAt(where, id, "undo", point);
      await reconcileIn(where);
      const claims = await openClaims(where);
      const again = stateOf(await undoIn(where, id));
      expect({ killed, claims, again, own: ownIn(id, file) }).toEqual({ killed: true, claims: [], again: "removed", own: undefined });
    });
  });

  describe("the build behind a write", () => {
    const connectAt = async (id: VendorClient, builds: ReadonlyArray<string>, text?: (where: Root) => string) => {
      const base = rootIn("vendor-build");
      const where = { ...base, surroundings: { ...base.surroundings, loginPath: [path.join(base.root, "other")] } };
      write(destinationIn(where, definition(id)), text === undefined ? beforeOf[id] : text(where));
      for (const [index, build] of builds.entries()) installVendor(where, id, { build, ...(index === 0 ? {} : { folder: path.join(base.root, "other") }) });
      const passed: ReadonlyArray<QualifiedOperation> = [{ client: id, build: { "claude-code": "2.1.358", "codex-cli": "0.180.0", "antigravity-cli": "1.6.7" }[id], system, route: "localStdio", scope: "personal", operation: "vendorWrite", date: "2026-12-24" }];
      const outcome = await connectIn(where, id, { qualifies: qualifiedBy(passed, system, buildsOf(system, where.surroundings, alwaysAnswers)) });
      return { where, outcome };
    };

    test.each<readonly [VendorClient, ReadonlyArray<string>, string]>([
      ["claude-code", ["2.1.358"], "applied"],
      ["claude-code", ["2.2.0", "2.1.358"], "applied"],
      ["claude-code", ["2.1.357"], "client_managed"],
      ["claude-code", ["2.1.358", "2.1.9"], "client_managed"],
      ["antigravity-cli", ["1.6.8"], "applied"],
      ["antigravity-cli", ["1.6.6"], "client_managed"],
      ["codex-cli", ["0.181.0-alpha.2"], "applied"],
      ["codex-cli", ["0.180.0", "0.179.0"], "client_managed"],
    ])("%s with the copies %j is %s", async (id, builds, state) => {
      const { outcome } = await connectAt(id, builds);
      expect(stateOf(outcome)).toBe(state);
    });

    test("the step for an older entry of Claude Code is two commands, and the ones of Codex and Antigravity have none", async () => {
      const olderIn = (id: VendorClient) => (where: Root) => entryText(id, where.command, profiled("default", otherId));
      const [claude, codex, antigravity] = [await connectAt("claude-code", ["2.1.357"], olderIn("claude-code")), await connectAt("codex-cli", ["0.179.0"], olderIn("codex-cli")), await connectAt("antigravity-cli", ["1.6.6"], olderIn("antigravity-cli"))];
      const step = (outcome: Outcome) => field(outcome, "step");
      expect([step(claude.outcome), step(codex.outcome), step(antigravity.outcome)]).toEqual([
        expect.objectContaining({ commandBefore: ["claude", "mcp", "remove", "ownmcp", "--scope", "user"], command: expect.arrayContaining(["add", claude.where.command, installationOf(claude.where)]) }),
        { kind: "add", key: "mcp_servers.ownmcp.args", entry: expect.stringContaining(installationOf(codex.where)), after: "Start a new Codex session." },
        { kind: "add", key: "mcpServers.ownmcp", entry: expect.stringContaining(installationOf(antigravity.where)), after: definition("antigravity-cli").after },
      ]);
    });
  });

  describe("an undo", () => {
    test.each(vendors)("%s: an entry that came back after the undo is removed again, and a foreign one stays", async (id) => {
      const { where, file } = placed("vendor-undo-back", id);
      const applied = await connectIn(where, id);
      const connected = bytesOf(file) ?? "";
      await undoIn(where, id);
      write(file, connected);
      const again = await undoIn(where, id);
      const left = ownIn(id, file);
      const theirs = entryText(id, "/usr/bin/other", ["serve"]);
      write(file, theirs);
      const foreign = await undoIn(where, id);
      expect({ again: stateOf(again), left, foreign, bytes: bytesOf(file) }).toEqual({ again: "removed", left: undefined, foreign: { error: { _tag: "ClientRegistrationChanged", receipt: String(field(applied, "receipt")) } }, bytes: theirs });
    });

    test.each(vendors)("%s: without a receipt, an entry that OwnMCP wrote for an earlier installation is removed, and any other content stays", async (id) => {
      const earlier = placed("vendor-undo-earlier", id, { text: (root) => entryText(id, root.command, profiled("work", otherId)) });
      const removed = await undoIn(earlier.where, id);
      const edited = placed("vendor-undo-edited", id, { text: (root) => entryText(id, root.command, [...profiled("work", otherId), "--verbose"]) });
      const kept = await undoIn(edited.where, id);
      expect({ removed: [stateOf(removed), field(removed, "receipt")], left: Object.keys(entriesIn(id, earlier.file)), kept, bytes: bytesOf(edited.file) === edited.before }).toEqual({
        removed: ["removed", undefined],
        left: ["other"],
        kept: { error: { _tag: "ClientRegistrationChanged" } },
        bytes: true,
      });
    });

    test.each(vendors)("%s: an entry of this installation with a value that a person added keeps every byte, and the answer has the step by hand", async (id) => {
      const { where, file } = placed("vendor-undo-extended", id);
      const undone: Array<unknown> = [];
      const kept: Array<boolean> = [];
      for (const connected of [true, false]) {
        const own = entryText(id, where.command, profiled("default", installationOf(where)), 'enabled_tools = ["ownmcp_status_show"]\n').replace('"env":{}', '"env":{"DEBUG":"1"}').replace('"disabled":false', '"env":{"DEBUG":"1"}');
        write(file, own);
        if (connected) await connectIn(where, id);
        undone.push(described(await undoIn(where, id)));
        kept.push(bytesOf(file) === own);
      }
      expect({ undone, kept, calls: callsOf(where) }).toEqual({ undone: [["client_managed", "shared_file", undefined], ["client_managed", "shared_file", undefined]], kept: [true, true], calls: [] });
    });

    test("codex-cli: an entry whose limits a person wrote keeps them at the undo, also when OwnMCP registered it with them", async () => {
      const { where, file } = placed("vendor-undo-limits", "codex-cli", { text: (root) => entryText("codex-cli", root.command, profiled("default", otherId), 'enabled_tools = ["ownmcp_status_show"]\n') });
      const connected = stateOf(await connectIn(where, "codex-cli"));
      const written = bytesOf(file);
      expect({ connected, undone: described(await undoIn(where, "codex-cli")), bytes: bytesOf(file) }).toEqual({ connected: "applied", undone: ["client_managed", "shared_file", undefined], bytes: written });
    });

    test.each(vendors)("%s: an entry that OwnMCP registered from another folder is removed", async (id) => {
      const { where, file } = placed("vendor-undo-moved", id);
      await connectIn({ ...where, command: path.join(where.root, "older", "ownmcp-stdio") }, id);
      expect({ undone: described(await undoIn(where, id)), left: ownIn(id, file) }).toEqual({ undone: ["removed", undefined, undefined], left: undefined });
    });

    test.each([
      ["above the own entry", (own: string) => `[mcp_servers.other]\ncommand = "x"\n# belongs to other\n\n${own}`, "client_managed"],
      ["below the own entry", (own: string) => `${own}\n# belongs to other\n[mcp_servers.other]\ncommand = "x"\n`, "removed"],
      ["above an entry with a longer name", (own: string) => `# belongs to ownmcp-dev\n[mcp_servers.ownmcp-dev]\ncommand = "x"\n\n${own}`, "removed"],
    ])("a Codex comment of another entry %s is still there after the undo", async (_, text, state) => {
      const { where, file } = placed("vendor-comment", "codex-cli", { text: (root) => text(`[mcp_servers.ownmcp]\ncommand = ${JSON.stringify(root.command)}\nargs = ${JSON.stringify(profiled("default", installationOf(root)))}\n`) });
      const undone = await undoIn(where, "codex-cli");
      expect({ state: stateOf(undone), comment: (bytesOf(file) ?? "").includes("# belongs to") }).toEqual({ state, comment: true });
    });
  });
});

describe("the receipt journal", () => {
  test("clients.sqlite, its WAL and its shared memory are private to the user, and its folder too", async () => {
    const where = rootIn("journal-modes");
    prepareDirectory(where, definition("claude-desktop"));
    const access = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const configurator = yield* configuratorIn(where);
          yield* Effect.result(configurator.connect({ client: definition("claude-desktop"), profile: "default" }));
          const present = journalFiles(journalIn(where.data)).filter((file) => fs.existsSync(file));
          return posix ? { folder: modeOf(where.data), files: present.map(modeOf) } : { folder: 0o700, files: present.map((file) => (othersIn(daclOf(file) ?? "(A;;FA;;;WD)", currentUserSid()).length === 0 ? 0o600 : 0)) };
        }),
      ),
    );
    expect(access).toEqual({ folder: 0o700, files: [0o600, 0o600, 0o600] });
  });

  test("a journal that another user gained access to is made private again on POSIX and stays closed with StoreRefused on Windows", async () => {
    const where = rootIn("journal-open");
    const file = journalIn(where.data);
    await Effect.runPromise(Effect.scoped(openJournal(file, osUserOf(system))));
    if (posix) fs.chmodSync(file, 0o644);
    else Bun.spawnSync(["icacls", file, "/grant", "Users:R"]);
    const reopened = await Effect.runPromise(Effect.scoped(Effect.result(Effect.as(openJournal(file, osUserOf(system)), "opened"))));
    expect({ reopened: reopened._tag === "Failure" ? reopened.failure : reopened.success, mode: posix ? modeOf(file) : 0o600 }).toEqual({ reopened: posix ? "opened" : { _tag: "StoreRefused" }, mode: 0o600 });
  });

  test("no receipt, outcome or claim holds a byte of a foreign entry", async () => {
    const where = rootIn("journal-foreign");
    const marker = "FOREIGN-VALUE-7f3a";
    const occupied = destinationIn(where, definition("grok-build"));
    write(occupied, JSON.stringify({ mcpServers: { ownmcp: { command: `/opt/${marker}` } } }));
    await connectIn(where, "grok-build");
    prepareDirectory(where, definition("claude-desktop"));
    await connectIn(where, "claude-desktop");
    const changed = destinationIn(where, definition("claude-desktop"));
    fs.writeFileSync(changed, (bytesOf(changed) ?? "").replace("--client-profile", marker));
    await connectIn(where, "claude-desktop");
    await undoIn(where, "claude-desktop");
    const stored = journalFiles(journalIn(where.data)).flatMap((file) => (fs.existsSync(file) ? [fs.readFileSync(file).toString("latin1")] : []));
    expect(stored.some((bytes) => bytes.includes(marker))).toBe(false);
  });
});

describe("prior and foreign entries across a fresh setup", () => {
  test("a fresh installation on the same roots keeps the prior registration, the foreign entries and the prior receipts, and shows the entry that replaces the prior one", async () => {
    const prior = rootIn("fresh-prior");
    const client = definition("claude-desktop");
    prepareDirectory(prior, client);
    const applied = await connectIn(prior, "claude-desktop");
    const foreignFile = destinationIn(prior, definition("grok-build"));
    const foreignText = JSON.stringify({ mcpServers: { theirs: { command: "/usr/bin/theirs" } } });
    write(foreignFile, foreignText);
    const priorBytes = bytesOf(destinationIn(prior, client));
    const fresh = { ...prior, data: path.join(prior.root, "fresh data") };
    fs.mkdirSync(fresh.data);
    const outcomes = [await connectIn(fresh, "claude-desktop"), await connectIn(fresh, "grok-build")];
    const receipt = await Effect.runPromise(Effect.scoped(Effect.flatMap(openJournal(journalIn(prior.data), osUserOf(system)), (journal) => journal.receipt(String(field(applied, "receipt"))))));
    expect({
      ids: installationOf(fresh) !== installationOf(prior),
      outcomes: outcomes.map((outcome) => ("error" in outcome ? outcome.error._tag : [stateOf(outcome), field(outcome, "reason")])),
      prior: bytesOf(destinationIn(prior, client)) === priorBytes,
      foreign: bytesOf(foreignFile),
      receipt: receipt?.state,
    }).toEqual({ ids: true, outcomes: [["client_managed", "replacement"], ["client_managed", "existing_file"]], prior: true, foreign: foreignText, receipt: "applied" });
  });
});

afterAll(async () => {
  const run = process.env["OWNMCP_EVIDENCE_RUN"];
  if (run === undefined) return;
  const evidence = await readEvidence();
  const observedOn = new Date().toISOString().slice(0, 10);
  const filesystem = filesystemOf(system, rootIn("evidence-filesystem").root);
  const rows: ReadonlyArray<EvidenceRow> = localClients.flatMap((client): ReadonlyArray<EvidenceRow> => {
    const recorded = results.get(client.id);
    if (recorded === undefined) return [];
    const detail = "e2e:connect-client fixture root, no released client";
    const outcome = (observation: Observation) => {
      const passed = recorded.get(observation);
      return passed === undefined ? {} : { [observation]: { outcome: passed ? ("passed" as const) : ("failed" as const), detail } };
    };
    return [
      {
        client: client.id,
        class: "synthetic",
        run,
        observedOn,
        system,
        filesystem,
        route: "localStdio",
        scope: "personal",
        settings: "fixture",
        observations: { ...outcome("configuration"), ...outcome("creation"), ...outcome("removal") },
        features: {},
      },
    ];
  });
  const next = { rows: [...evidence.rows, ...rows] };
  await Bun.write(evidenceFile, `${JSON.stringify(next, null, 2)}\n`);
  await writeClientsDocuments(next);
});
