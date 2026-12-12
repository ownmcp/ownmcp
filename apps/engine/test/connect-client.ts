import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { type EvidenceRow, type LocalClient, localClients } from "@ownmcp/actions/clients";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { clientsDocumentFile, evidenceFile, readEvidence, renderClientsDocument } from "../../../packages/actions/clients-document.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Deferred, Effect, Fiber } from "effect";
import { ChildProcessSpawner } from "effect/process";
import type { Configurator, Point } from "../src/clients/configurator.ts";
import { journalFiles, openJournal } from "../src/clients/journal.ts";
import { buildOf, filesystemOf, journalIn, osUserOf, qualifiedBy } from "../src/clients/layer.ts";
import { system } from "../src/system.ts";
import { daclOf, othersIn } from "../src/windows/acl.ts";
import { currentUserSid } from "../src/windows/pipe.ts";
import {
  bytesOf,
  configuratorIn,
  connectIn,
  definition,
  destinationIn,
  installationOf,
  type Outcome,
  outcomeOf,
  prepareDirectory,
  reconcileIn,
  type Root,
  rootIn,
  undoIn,
} from "./configurator-fixture.ts";

const posix = system !== "win32";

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
  const args = ["stdio", "--client-profile", "default", "--installation", installationOf(where)];
  return client.id === "claude-code" ? { type: "stdio", command: where.command, args } : { command: where.command, args };
};

const decoded = (client: LocalClient, text: string): unknown => (client.format.format === "json" ? JSON.parse(text) : Bun.TOML.parse(text));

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

  const connected = { "claude-desktop": "applied", "claude-code": "applied", "grok-build": "applied", "codex-cli": "applied", "codex-desktop": "already_registered", "grok-terminal": "applied" };

  test("with CODEX_HOME and GROK_HOME unset, each program gets its complete private entry at the vendor default, and both Codex readers share one registration in one config.toml", async () => {
    const where = rootIn("formats-unset");
    const outcomes = await connectAll(where);
    const seen = { outcomes, places: placesIn(where), files: filesIn(where) };
    const wanted = { outcomes: connected, places: expectedPlaces(where, false), files: expectedFiles(where) };
    noted(
      localClients.map(({ id }) => id),
      ["configuration", "creation"],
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
    noted(shared, ["configuration", "creation"], JSON.stringify(seen) === JSON.stringify(wanted));
    expect(seen).toEqual(wanted);
  });
});

describe("the outcomes of a connect", () => {
  const foreign = (where: Root, client: LocalClient, entry: { readonly [name: string]: unknown }) =>
    client.format.format === "json" ? JSON.stringify({ mcpServers: { ownmcp: entry }, other: 1 }, null, 4) : `# kept\n[mcp_servers.ownmcp]\ncommand = ${JSON.stringify(entry["command"])}\nargs = ${JSON.stringify(entry["args"])}\n\n[other]\nx = 1\n`;

  type Case = { readonly name: string; readonly client: LocalClient["id"]; readonly before: (where: Root, client: LocalClient) => string | undefined; readonly expected: unknown; readonly qualified?: boolean; readonly only?: boolean };

  const cases: ReadonlyArray<Case> = [
    { name: "an equal full entry yields already_configured and no receipt", client: "claude-desktop", before: (where, client) => foreign(where, client, expectedEntry(where, client)), expected: "already_configured" },
    { name: "a different entry at the alias yields NameInUse", client: "grok-build", before: (where, client) => foreign(where, client, { command: "/usr/bin/other", args: ["serve"] }), expected: "NameInUse" },
    { name: "a different TOML table at the alias yields NameInUse", client: "codex-cli", before: (where, client) => foreign(where, client, { command: "/usr/bin/other", args: ["serve"] }), expected: "NameInUse" },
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
    const args = ["stdio", "--client-profile", "default", "--installation", installationOf(where)];
    expect(field(outcome, "step")).toEqual({
      kind: "add",
      key: "mcpServers.ownmcp",
      entry: `${JSON.stringify({ mcpServers: { ownmcp: { type: "stdio", command: where.command, args } } }, null, 2)}\n`,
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

describe("the build behind a vacant creation", () => {
  const spawner = Effect.runSync(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ChildProcessSpawner.ChildProcessSpawner;
      }),
      BunServices.layer,
    ),
  );

  const connectWith = async (label: string, build: string | undefined) => {
    const where = rootIn(label, moved);
    const vendor = path.join(where.root, "vendor bin");
    fs.mkdirSync(vendor);
    if (build !== undefined) fs.writeFileSync(path.join(vendor, "codex"), `#!/bin/sh\necho "codex-cli ${build}"\n`, { mode: 0o755 });
    const surroundings = { ...where.surroundings, loginPath: [vendor] };
    const destination = destinationIn(where, definition("codex-cli"));
    const rows: ReadonlyArray<EvidenceRow> = [
      { client: "codex-cli", class: "observed", observedOn: "2026-12-09", build: "0.172.0", system, filesystem: filesystemOf(system, path.dirname(destination)), observations: { creation: { outcome: "passed" } }, features: {} },
    ];
    const outcome = await connectIn({ ...where, surroundings }, "codex-cli", { qualifies: qualifiedBy(rows, system, buildOf(spawner, system, surroundings)) });
    return { state: stateOf(outcome), reason: field(outcome, "reason") ?? null, written: fs.existsSync(destination) };
  };

  test.skipIf(!posix)("the Codex CLI build 0.172.0 that its version command reports qualifies on the observed row of 0.172.0, while 0.173.0 and an unreadable build get the documented step and no file", async () => {
    const seen = { observed: await connectWith("build-observed", "0.172.0"), newer: await connectWith("build-newer", "0.173.0"), unreadable: await connectWith("build-unreadable", undefined) };
    const step = { state: "client_managed", reason: "no_qualified_operation", written: false };
    expect(seen).toEqual({ observed: { state: "applied", reason: null, written: true }, newer: step, unreadable: step });
  });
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
    const changed = (bytesOf(file) ?? "").replace("stdio", "--evil");
    fs.writeFileSync(file, changed);
    const retried = await connectIn(where, "grok-terminal");
    expect({ error: "error" in retried ? retried.error : undefined, bytes: bytesOf(file) }).toEqual({ error: { _tag: "ClientRegistrationChanged", receipt: String(field(first, "receipt")) }, bytes: changed });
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
      undo: ["client_managed", "shared_file", undefined],
    });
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
      entry: { mcp_servers: { ownmcp: { command: where.command, args: ["stdio", "--client-profile", "default", "--installation", id] } } },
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

const cutAt = async (where: Root, client: LocalClient["id"], kind: "connect" | "undo", point: Point) => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "configurator-cut.ts"), JSON.stringify({ root: where.root, moved: where.moved, client, kind, point })], { stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([child.stdout.text(), child.exited]);
  return { stdout, killed: child.signalCode === "SIGKILL" || (process.platform === "win32" && code !== 0) };
};

describe("process cuts on each side of each phase", () => {
  const connectCases: ReadonlyArray<readonly [Point, ReadonlyArray<string>]> = [
    ["connect:intent", ["unresolved absent", "applied"]],
    ["connect:staged", ["unresolved absent", "applied"]],
    ["connect:linked", ["already_registered"]],
    ["connect:published", ["already_registered"]],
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

  const undoCases: ReadonlyArray<readonly [Point, ReadonlyArray<string>]> = [
    ["undo:intent", ["unresolved own_fingerprint", "removed"]],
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
      again: ["removed", field(applied, "receipt")],
      survivor: recreated,
    });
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
    fs.writeFileSync(changed, (bytesOf(changed) ?? "").replace("stdio", marker));
    await connectIn(where, "claude-desktop");
    await undoIn(where, "claude-desktop");
    const stored = journalFiles(journalIn(where.data)).flatMap((file) => (fs.existsSync(file) ? [fs.readFileSync(file).toString("latin1")] : []));
    expect(stored.some((bytes) => bytes.includes(marker))).toBe(false);
  });
});

describe("prior and foreign entries across a fresh setup", () => {
  test("a fresh installation on the same roots keeps the prior registration, the foreign entries and the prior receipts, and reports the occupied name", async () => {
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
    }).toEqual({ ids: true, outcomes: ["NameInUse", ["client_managed", "existing_file"]], prior: true, foreign: foreignText, receipt: "applied" });
  });
});

afterAll(async () => {
  if (process.env["OWNMCP_RECORD_EVIDENCE"] !== "1") return;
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
        observedOn,
        system,
        filesystem,
        route: "localStdio",
        settings: "fixture",
        observations: { ...outcome("configuration"), ...outcome("creation"), ...outcome("removal") },
        features: {},
      },
    ];
  });
  const next = { rows: [...evidence.rows, ...rows] };
  await Bun.write(evidenceFile, `${JSON.stringify(next, null, 2)}\n`);
  await Bun.write(clientsDocumentFile, renderClientsDocument(next));
});
