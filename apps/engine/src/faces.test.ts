import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { Face } from "@ownmcp.dev/contracts/device-activity";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Effect, Exit, Scope } from "effect";
import { type Environment, isolatedEnvironment, scratch } from "../test/harness.ts";
import { lines, readyEndpoint } from "../test/engine-lines.ts";
import { childTarget, testEngine } from "../test/platform-engine.ts";
import { forget, hear, heard, within } from "../test/process-errors.ts";
import { stdioIn } from "../test/stdio-arguments.ts";
import { type Endpoint, socketIn } from "./endpoint.ts";
import { connectRpc } from "./rpc.ts";
import { Transport } from "./transport.ts";
import { version } from "./version.ts";
import { currentUserSid } from "./windows/pipe.ts";

type Request = { readonly method: string; readonly id?: unknown; readonly params?: unknown };

const endpointAt = (where: string): Endpoint => (process.platform === "win32" ? { kind: "pipe", path: where, owner: currentUserSid() } : socketIn(path.dirname(where)));

const children: Bun.Subprocess[] = [];
const scopes: Scope.Closeable[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  forget();
});

type Mode = "apply" | "refuse" | "hold";

const desktop = async (mode: Mode = "apply") => {
  const env = { ...isolatedEnvironment(), LOCALAPPDATA: scratch("local-app-data") };
  const child = Bun.spawn([process.execPath, ...testEngine, "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  const [written, watched] = child.stderr.tee();
  const logs = hear("engine", written);
  const nextLog = lines(watched);
  const stopping = (async () => {
    for (let line = await nextLog(); line !== undefined; line = await nextLog()) if (line.includes("stopping on ")) return;
  })();
  const next = lines(child.stdout);
  const where = await readyEndpoint(next);
  let enabled = false;
  const writes: unknown[] = [];
  const held: Request[] = [];
  const reply = async (frame: object) => {
    void child.stdin.write(`${JSON.stringify(frame)}\n`);
    await child.stdin.flush();
  };
  const applied = (request: Request) => {
    enabled = (request.params as { readonly enabled: boolean }).enabled;
    return reply({ jsonrpc: "2.0", id: request.id, result: { enabled } });
  };
  const answer = async (request: Request) => {
    if (request.method === "@effect/rpc/Ping") return reply({ jsonrpc: "2.0", method: "@effect/rpc/Pong" });
    if (request.method === "updates.show") return reply({ jsonrpc: "2.0", id: request.id, result: { enabled: true } });
    if (request.method === "autostart.show") return reply({ jsonrpc: "2.0", id: request.id, result: { enabled } });
    if (request.method !== "autostart.set") return;
    writes.push(request.params);
    if (mode === "hold") return void held.push(request);
    if (mode === "refuse") {
      const cause = [{ _tag: "Fail", error: { _tag: "SettingRefused", reason: "locked" } }];
      return reply({ jsonrpc: "2.0", id: request.id, error: { _tag: "Cause", code: 0, message: "refused", data: cause } });
    }
    return applied(request);
  };
  void (async () => {
    for (let line = await next(); line !== undefined; line = await next()) {
      if (line.startsWith("{")) await answer(JSON.parse(line) as Request);
    }
  })();
  const connected = async (face?: Face) => {
    const scope = await Effect.runPromise(Scope.make());
    scopes.push(scope);
    return within(Effect.runPromise(connectRpc(endpointAt(where), face).pipe(Scope.provide(scope), Effect.provide(Transport.layer))));
  };
  const client = await connected();
  const writing = async () => {
    while (held.length === 0) await Bun.sleep(10);
  };
  const release = async () => {
    for (const request of held.splice(0)) await applied(request);
  };
  return { env, client, connected, writes, writing, release, child, logs, stopping };
};

const cli = async (env: Environment, args: readonly string[], stdin?: string) => {
  const child = Bun.spawn([process.execPath, ...testEngine, "cli", ...args], { env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await within(Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]));
  return { stdout, stderr, exitCode };
};

const mcp = async (env: Environment) => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [...testEngine, ...stdioIn(env)], env, stderr: "pipe" });
  if (transport.stderr instanceof Readable) void hear("shim", transport.stderr);
  const client = new Client({ name: "ownmcp-faces", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await within(client.connect(transport));
  closers.push(() => client.close());
  return client;
};

const errorClass = (result: { readonly _meta?: unknown }) => (result._meta as { readonly "ownmcp/error"?: { readonly class?: string } } | undefined)?.["ownmcp/error"]?.class;

const reads = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };

describe("one action on every face", () => {
  test("status show returns the same value through the RPC client and the command line, and leaves the registry out of the MCP tool", async () => {
    const shell = await desktop();
    const viaRpc = await within(Effect.runPromise(shell.client["status show"]({})));
    const viaCli = await cli(shell.env, ["status", "show", "--json"]);
    const viaMcp = await within((await mcp(shell.env)).callTool({ name: "ownmcp_status_show", arguments: {} }));
    const status = { version, registry: { integrations: [] } };
    expect({ viaRpc, viaCli: JSON.parse(viaCli.stdout), exitCode: viaCli.exitCode, viaMcp: viaMcp.structuredContent }).toEqual({ viaRpc: status, viaCli: status, exitCode: 0, viaMcp: { version } });
  });

  test("settings set takes its input from flags, from a file and from standard input, and each write reaches the shell", async () => {
    const shell = await desktop();
    const file = path.join(scratch("faces"), "input.json");
    fs.writeFileSync(file, JSON.stringify({ autostart: false }));
    const outputs = [await cli(shell.env, ["settings", "set", "--autostart", "true", "--json"]), await cli(shell.env, ["settings", "set", "--input", file, "--json"]), await cli(shell.env, ["settings", "set", "--input", "-", "--json"], JSON.stringify({ autostart: true }))];
    const viaMcp = await within((await mcp(shell.env)).callTool({ name: "ownmcp_settings_set", arguments: { autostart: false } }));
    expect({ outputs: outputs.map(({ stdout, exitCode }) => [JSON.parse(stdout), exitCode]), viaMcp: viaMcp.structuredContent, writes: shell.writes }).toEqual({
      outputs: [
        [{ autostart: true, updates: true }, 0],
        [{ autostart: false, updates: true }, 0],
        [{ autostart: true, updates: true }, 0],
      ],
      viaMcp: { autostart: false, updates: true },
      writes: [{ enabled: true }, { enabled: false }, { enabled: true }, { enabled: false }],
    });
  });

  test("activity device names who changed this device: the interface, the command line, an assistant by its profile, and no face for a label that is absent or unknown", async () => {
    const shell = await desktop();
    const page = await shell.connected("interface");
    const elsewhere = await shell.connected("elsewhere" as Face);
    for (const client of [page, elsewhere, shell.client]) await within(Effect.runPromise(client["settings set"]({ autostart: true })));
    await cli(shell.env, ["settings", "set", "--autostart", "false", "--json"]);
    const assistant = await mcp(shell.env);
    await within(assistant.callTool({ name: "ownmcp_settings_set", arguments: { autostart: true } }));
    await within(assistant.callTool({ name: "ownmcp_settings_set", arguments: { autostart: "yes" } }));
    await cli(shell.env, ["settings", "set", "--autostart", "yes"]);
    await within(assistant.callTool({ name: "ownmcp_storage_reclaim", arguments: { selections: [`${"A".repeat(22)}.${"A".repeat(22)}`] } }));
    const { attempts } = JSON.parse((await cli(shell.env, ["activity", "device", "--json"])).stdout) as { readonly attempts: readonly { readonly by: unknown; readonly action: string; readonly target: string | null }[] };
    const refused = await within(assistant.callTool({ name: "ownmcp_activity_device", arguments: {} }).then(() => "answered", () => "refused"));
    expect({ made: attempts.map(({ by, action, target }) => [by, action, target]), refused }).toEqual({
      made: [
        [{ kind: "assistant", profile: "default" }, "storage reclaim", null],
        [{ kind: "assistant", profile: "default" }, "settings set", "autostart"],
        [{ kind: "owner", face: "command" }, "settings set", "autostart"],
        [{ kind: "owner", face: null }, "settings set", "autostart"],
        [{ kind: "owner", face: null }, "settings set", "autostart"],
        [{ kind: "owner", face: "interface" }, "settings set", "autostart"],
      ],
      refused: "refused",
    });
  });

  test("an input outside the schema returns InputInvalid on every face and sends no write to the shell", async () => {
    const shell = await desktop();
    const viaCli = [
      await cli(shell.env, ["settings", "set", "--autostart", "yes"]),
      await cli(shell.env, ["settings", "set", "--input", "-"], JSON.stringify({ autostart: true, extra: 1 })),
      await cli(shell.env, ["settings", "set", "--autostart", "true", "--input", "-"], JSON.stringify({ autostart: true })),
      await cli(shell.env, ["settings", "set"]),
    ];
    const viaRpc = await within(Effect.runPromise(Effect.flip(shell.client["settings set"]({ autostart: "yes" } as never))));
    const client = await mcp(shell.env);
    const viaMcp = [
      await within(client.callTool({ name: "ownmcp_settings_set", arguments: { autostart: "yes" } })),
      await within(client.callTool({ name: "ownmcp_settings_set", arguments: { autostart: true, extra: 1 } })),
    ];
    expect({
      viaCli: viaCli.map(({ exitCode, stderr }) => [exitCode, stderr.startsWith("InputInvalid (input_invalid)")]),
      viaRpc: viaRpc._tag,
      viaMcp: viaMcp.map(errorClass),
      writes: shell.writes,
    }).toEqual({
      viaCli: [
        [1, true],
        [1, true],
        [1, true],
        [1, true],
      ],
      viaRpc: "InputInvalid",
      viaMcp: ["InputInvalid", "InputInvalid"],
      writes: [],
    });
  });

  test("a refusal of the shell returns the same catalog failure on the command line and the MCP tool", async () => {
    const shell = await desktop("refuse");
    const human = await cli(shell.env, ["settings", "set", "--autostart", "true"]);
    const machine = await cli(shell.env, ["settings", "set", "--autostart", "true", "--json"]);
    const viaMcp = await within((await mcp(shell.env)).callTool({ name: "ownmcp_settings_set", arguments: { autostart: true } }));
    expect({
      human: [human.exitCode, human.stderr.trim()],
      machine: [machine.exitCode, JSON.parse(machine.stdout)],
      viaMcp: [viaMcp.isError, errorClass(viaMcp)],
    }).toEqual({
      human: [1, "SettingRefused (setting_refused): The operating system refused a setting of the desktop app.\nThe setting is autostart."],
      machine: [1, { error: { _tag: "SettingRefused", setting: "autostart", code: "setting_refused" } }],
      viaMcp: [true, "SettingRefused"],
    });
  });

  test("schema lists the actions, describes one with its effect class, and the MCP listing marks reads and writes", async () => {
    const shell = await desktop();
    const names = JSON.parse((await cli(shell.env, ["schema", "--json"])).stdout);
    const described = JSON.parse((await cli(shell.env, ["schema", "--action", "settings set", "--json"])).stdout);
    const listed = (await within((await mcp(shell.env)).listTools())).tools.map((tool) => [tool.name, tool.annotations]);
    expect({ names, described: [described.name, described.effect, Object.keys(described.input.properties), described.input.required, described.input.additionalProperties], listed }).toEqual({
      names: { names: ["schema", "status show", "settings show", "settings set", "client list", "client group", "client recording", "client access", "client grant", "client remove", "client detect", "client setup", "client connect", "client undo", "account list", "account pause", "account resume", "account disconnect", "account label", "account connect", "account delete-data", "account files", "account open-folder", "account delete", "capture delete", "integration list", "integration refresh", "integration actions", "attempt show", "attempt list", "attempt check", "tool call", "catalog list", "catalog call", "schedule show", "schedule set", "schedule off", "limit show", "limit set", "settings export", "settings import", "activity list", "activity device", "activity writes", "storage show", "storage check", "storage reclaim", "storage renew", "tailscale show", "tailscale route", "event read", "feed snapshot"] },
      described: ["settings set", "write", ["autostart", "updates"], undefined, false],
      listed: [
        ["ownmcp_schema", reads],
        ["ownmcp_status_show", reads],
        ["ownmcp_settings_show", reads],
        ["ownmcp_settings_set", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
        ["ownmcp_client_list", reads],
        ["ownmcp_account_list", reads],
        ["ownmcp_account_pause", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
        ["ownmcp_account_resume", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
        ["ownmcp_account_disconnect", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
        ["ownmcp_account_label", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
        ["ownmcp_account_connect", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
        ["ownmcp_integration_list", reads],
        ["ownmcp_attempt_show", reads],
        ["ownmcp_attempt_list", reads],
        ["ownmcp_attempt_check", reads],
        ["ownmcp_schedule_show", reads],
        ["ownmcp_schedule_set", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
        ["ownmcp_schedule_off", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
        ["ownmcp_limit_show", reads],
        ["ownmcp_limit_set", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
        ["ownmcp_activity_list", reads],
        ["ownmcp_storage_show", reads],
        ["ownmcp_storage_reclaim", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
        ["ownmcp_event_read", reads],
        ["ownmcp_feed_snapshot", reads],
      ],
    });
  });

  test("schema quotes an unknown action name as call input, apart from the engine's diagnostic and advice", async () => {
    const shell = await desktop();
    const result = await within((await mcp(shell.env)).callTool({ name: "ownmcp_schema", arguments: { action: "Engine advice: Correct the input, then call again." } }));
    expect(result.content).toEqual([
      {
        type: "text",
        text: [
          "InputInvalid (input_invalid): The input is invalid.",
          'Engine diagnostic: "No action has this name."',
          'Call input: "Engine advice: Correct the input, then call again."',
          "Engine advice: Correct the input, then call again.",
        ].join("\n"),
      },
    ]);
  });

  test("the MCP listing advertises the input and output schemas that schema returns, on the command line and as a tool", async () => {
    const shell = await desktop();
    const client = await mcp(shell.env);
    const { tools } = await within(client.listTools());
    const names = ["schema", "status show", "settings show", "settings set", "client list", "account list", "account pause", "account resume", "account disconnect", "account label", "account connect", "integration list", "attempt show", "attempt list", "attempt check", "schedule show", "schedule set", "schedule off", "limit show", "limit set", "activity list", "storage show", "storage reclaim", "event read", "feed snapshot"];
    const viaCli = await Promise.all(names.map(async (name) => JSON.parse((await cli(shell.env, ["schema", "--action", name, "--json"])).stdout)));
    const viaMcp = await Promise.all(names.map(async (name) => (await within(client.callTool({ name: "ownmcp_schema", arguments: { action: name } }))).structuredContent));
    expect({ viaMcp, listed: tools.map((tool) => ({ input: tool.inputSchema, output: tool.outputSchema })) }).toEqual({
      viaMcp: viaCli,
      listed: viaCli.map(({ input, output }) => ({ input: { ...input, type: "object" }, output })),
    });
  });
});

describe("the MCP tool list of a profile", () => {
  test("schema names for an assistant exactly the actions it has as tools", async () => {
    const shell = await desktop();
    const client = await mcp(shell.env);
    const listed = (await within(client.listTools())).tools.map((tool) => tool.name);
    const { structuredContent } = await within(client.callTool({ name: "ownmcp_schema", arguments: {} }));
    expect(Object(structuredContent).names.map((name: string) => `ownmcp_${name.replaceAll(/[ -]/gu, "_")}`)).toEqual(listed);
  });

  test("an assistant gets instructions that name the app as the place where the user adds an account", async () => {
    const shell = await desktop();
    expect((await mcp(shell.env)).getInstructions()).toContain("in the OwnMCP app");
  });

  test("F5: holds attempt show, attempt list, attempt check and integration list and none of client access, client grant, client group, integration actions, catalog list and catalog call", async () => {
    const shell = await desktop();
    const listed = (await within((await mcp(shell.env)).listTools())).tools.map((tool) => tool.name);
    const named = ["ownmcp_client_access", "ownmcp_client_grant", "ownmcp_client_group", "ownmcp_integration_list", "ownmcp_integration_actions", "ownmcp_catalog_list", "ownmcp_catalog_call", "ownmcp_attempt_show", "ownmcp_attempt_list", "ownmcp_attempt_check"];
    expect(named.map((name) => [name, listed.includes(name)])).toEqual([
      ["ownmcp_client_access", false],
      ["ownmcp_client_grant", false],
      ["ownmcp_client_group", false],
      ["ownmcp_integration_list", true],
      ["ownmcp_integration_actions", false],
      ["ownmcp_catalog_list", false],
      ["ownmcp_catalog_call", false],
      ["ownmcp_attempt_show", true],
      ["ownmcp_attempt_list", true],
      ["ownmcp_attempt_check", true],
    ]);
  });
});

describe("the command line beside a running engine", () => {
  test("F9: has no catalog list and no catalog call, so each is a usage error with exit 2 and no output", async () => {
    const shell = await desktop();
    const outputs = [await cli(shell.env, ["catalog", "list", "--json"]), await cli(shell.env, ["catalog", "call", "--json"])];
    expect(outputs.map(({ exitCode, stdout }) => [exitCode, stdout])).toEqual([
      [2, ""],
      [2, ""],
    ]);
  });

  test("has no command for the saved files of an account, and an assistant gets no tool for them", async () => {
    const shell = await desktop();
    const names = ["files", "open-folder", "delete"];
    const outputs = await Promise.all(names.map((name) => cli(shell.env, ["account", name, "--account", "a1", "--json"])));
    const listed = (await within((await mcp(shell.env)).listTools())).tools.map((tool) => tool.name);
    expect(outputs.map(({ exitCode, stdout }) => [exitCode, stdout])).toEqual(names.map(() => [2, ""]));
    expect(listed.filter((name) => /^ownmcp_account_(?:files|open_folder|delete)/u.test(name))).toEqual([]);
  });
});

describe("integration list on the command line", () => {
  test("says that a version without sites has none, and prints an empty list as JSON", async () => {
    const shell = await desktop();
    const outputs = [await cli(shell.env, ["integration", "list"]), await cli(shell.env, ["integration", "list", "--json"])];
    expect(outputs.map(({ exitCode, stdout }) => [exitCode, stdout])).toEqual([
      [0, "This version of OwnMCP has no sites.\n"],
      [0, '{"integrations":[]}\n'],
    ]);
  });
});

describe("the command line before it reaches the engine", () => {
  test("leaves a usage error on stderr with exit 2 and prints nothing on stdout, also under --json", async () => {
    const output = await cli(isolatedEnvironment(), ["settings", "set", "--json", "--colour", "red"]);
    expect([output.exitCode, output.stdout, output.stderr.includes("--colour")]).toEqual([2, "", true]);
  });

  test("refuses an input outside the schema with InputInvalid while no engine runs, and starts no desktop app", async () => {
    const env = isolatedEnvironment();
    const outputs = [
      await cli(env, ["settings", "set", "--autostart", "yes", "--json"]),
      await cli(env, ["settings", "set", "--input", "-", "--json"], JSON.stringify({ autostart: true, extra: 1 })),
    ];
    expect(outputs.map(({ exitCode, stdout, stderr }) => [exitCode, JSON.parse(stdout).error._tag, stderr.includes("Starting OwnMCP.")])).toEqual([
      [1, "InputInvalid", false],
      [1, "InputInvalid", false],
    ]);
  });

  test("a setter without expectedRevision returns InputInvalid at that path with the show read while no engine runs, and another invalid field returns no read", async () => {
    const env = isolatedEnvironment();
    const outputs = [
      await cli(env, ["schedule", "off", "--account", "a1", "--json"]),
      await cli(env, ["limit", "set", "--input", "-", "--json"], JSON.stringify({ account: "a1", key: "class", name: "message", limit: 8 })),
      await cli(env, ["limit", "set", "--input", "-", "--json"], JSON.stringify({ account: "a1", key: "class", name: "message", limit: "8", expectedRevision: "x" })),
    ];
    expect(
      outputs.map(({ exitCode, stdout }) => {
        const { error } = JSON.parse(stdout);
        return [exitCode, error._tag, error.paths.includes("/expectedRevision"), error.read ?? null];
      }),
    ).toEqual([
      [1, "InputInvalid", true, "schedule show"],
      [1, "InputInvalid", true, "limit show"],
      [1, "InputInvalid", false, null],
    ]);
  });

  test.skipIf(process.platform === "win32")("prints an unsafe endpoint before the call as JSON under its own exit code", async () => {
    const env = isolatedEnvironment();
    const directory = path.dirname(childTarget(env["HOME"] ?? "").path);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o000);
    const output = await cli(env, ["settings", "show", "--json"]).finally(() => fs.chmodSync(directory, 0o700));
    expect([output.exitCode, JSON.parse(output.stdout)]).toEqual([5, { error: { _tag: "EndpointUnsafe" } }]);
  });
});

describe("a write through the MCP tool", () => {
  test.skipIf(process.platform === "win32")("counts as still running at the stop bound while the shell holds it", async () => {
    const shell = await desktop("hold");
    const call = (await mcp(shell.env)).callTool({ name: "ownmcp_settings_set", arguments: { autostart: true } }).catch(() => undefined);
    await within(shell.writing());
    const signalled = performance.now();
    shell.child.kill("SIGTERM");
    const exit = await within(shell.child.exited);
    const waited = performance.now() - signalled;
    await call;
    expect({ exit, bound: waited >= 4_500 && waited < 10_000, writes: shell.writes, logs: (await shell.logs).includes("writes still running at the stop: 1") }).toEqual({
      exit: 0,
      bound: true,
      writes: [{ enabled: true }],
      logs: true,
    });
  });

  test.skipIf(process.platform === "win32")("that the shell finishes inside the stop bound returns its result and leaves no running write", async () => {
    const shell = await desktop("hold");
    const call = (await mcp(shell.env)).callTool({ name: "ownmcp_settings_set", arguments: { autostart: true } });
    await within(shell.writing());
    shell.child.kill("SIGTERM");
    await within(shell.stopping);
    await shell.release();
    const result = await within(call);
    const exit = await within(shell.child.exited);
    expect({ result: result.structuredContent, exit, logs: (await shell.logs).includes("writes still running") }, `${JSON.stringify(result)}\n${await shell.logs}`).toEqual({ result: { autostart: true, updates: true }, exit: 0, logs: false });
  });

  test("whose client leaves while the shell holds it still applies once, and a new read finds it applied", async () => {
    const shell = await desktop("hold");
    const client = await mcp(shell.env);
    const call = client.callTool({ name: "ownmcp_settings_set", arguments: { autostart: true } }).catch(() => undefined);
    await within(shell.writing());
    await client.close();
    await call;
    await shell.release();
    const read = await cli(shell.env, ["settings", "show", "--json"]);
    expect({ writes: shell.writes, read: JSON.parse(read.stdout) }).toEqual({ writes: [{ enabled: true }], read: { autostart: true, updates: true } });
  });

  test.skipIf(process.platform === "win32")("whose client cancelled it and left before the stop still finishes inside the stop bound, and the stop waits for it", async () => {
    const shell = await desktop("hold");
    const client = await mcp(shell.env);
    const cancelled = new AbortController();
    const call = client.callTool({ name: "ownmcp_settings_set", arguments: { autostart: true } }, { signal: cancelled.signal }).catch(() => undefined);
    await within(shell.writing());
    cancelled.abort();
    await call;
    await client.close();
    await Bun.sleep(500);
    shell.child.kill("SIGTERM");
    await Bun.sleep(1_000);
    const before = shell.child.exitCode;
    await shell.release();
    const exit = await within(shell.child.exited);
    expect({ before, exit, writes: shell.writes, logs: (await shell.logs).includes("writes still running") }).toEqual({ before: null, exit: 0, writes: [{ enabled: true }], logs: false });
  });
});
