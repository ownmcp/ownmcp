import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Effect, Exit, Scope } from "effect";
import { type Environment, isolatedEnvironment, scratch } from "../test/harness.ts";
import { type Endpoint, socketIn } from "./endpoint.ts";
import { connectRpc } from "./rpc.ts";
import { Transport } from "./transport.ts";
import { version } from "./version.ts";
import { currentUserSid } from "./windows/pipe.ts";

const entry = path.join(import.meta.dir, "main.ts");

type Request = { readonly method: string; readonly id?: unknown; readonly params?: unknown };

const within = <A>(promise: Promise<A>, ms = 30_000) => Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`No answer within ${ms} ms.`)))]);

const lines = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return async () => {
    for (;;) {
      const end = buffered.indexOf("\n");
      if (end !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return undefined;
      buffered += decoder.decode(value, { stream: true });
    }
  };
};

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
});

const desktop = async (refuse = false) => {
  const env = isolatedEnvironment();
  const child = Bun.spawn([process.execPath, entry, "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  children.push(child);
  const next = lines(child.stdout);
  const ready = await within(next());
  if (ready === undefined || !ready.startsWith("ready ")) throw new Error(`The engine announced ${ready}.`);
  let enabled = false;
  const writes: unknown[] = [];
  const reply = async (frame: object) => {
    void child.stdin.write(`${JSON.stringify(frame)}\n`);
    await child.stdin.flush();
  };
  const answer = async (request: Request) => {
    if (request.method === "@effect/rpc/Ping") return reply({ jsonrpc: "2.0", method: "@effect/rpc/Pong" });
    if (request.method === "autostart.show") return reply({ jsonrpc: "2.0", id: request.id, result: { enabled } });
    writes.push(request.params);
    if (refuse) {
      const cause = [{ _tag: "Fail", error: { _tag: "SettingRefused", reason: "locked" } }];
      return reply({ jsonrpc: "2.0", id: request.id, error: { _tag: "Cause", code: 0, message: "refused", data: cause } });
    }
    enabled = (request.params as { readonly enabled: boolean }).enabled;
    return reply({ jsonrpc: "2.0", id: request.id, result: { enabled } });
  };
  void (async () => {
    for (let line = await next(); line !== undefined; line = await next()) {
      if (line.startsWith("{")) await answer(JSON.parse(line) as Request);
    }
  })();
  const scope = await Effect.runPromise(Scope.make());
  scopes.push(scope);
  const client = await within(Effect.runPromise(connectRpc(endpointAt(ready.slice("ready ".length))).pipe(Scope.provide(scope), Effect.provide(Transport.layer))));
  return { env, client, writes };
};

const cli = async (env: Environment, args: readonly string[], stdin?: string) => {
  const child = Bun.spawn([process.execPath, entry, "cli", ...args], { env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await within(Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]));
  return { stdout, stderr, exitCode };
};

const mcp = async (env: Environment) => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, "stdio"], env, stderr: "pipe" });
  const client = new Client({ name: "ownmcp-faces", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await within(client.connect(transport));
  closers.push(() => client.close());
  return client;
};

const reads = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };

describe("one action on every face", () => {
  test("status show returns the same value through the RPC client, the command line and the MCP tool", async () => {
    const shell = await desktop();
    const viaRpc = await within(Effect.runPromise(shell.client["status show"]({})));
    const viaCli = await cli(shell.env, ["status", "show", "--json"]);
    const viaMcp = await within((await mcp(shell.env)).callTool({ name: "ownmcp_status_show", arguments: {} }));
    expect({ viaRpc, viaCli: JSON.parse(viaCli.stdout), exitCode: viaCli.exitCode, viaMcp: viaMcp.structuredContent }).toEqual({ viaRpc: { version }, viaCli: { version }, exitCode: 0, viaMcp: { version } });
  });

  test("settings set takes its input from flags, from a file and from standard input, and each write reaches the shell", async () => {
    const shell = await desktop();
    const file = path.join(scratch("faces"), "input.json");
    fs.writeFileSync(file, JSON.stringify({ autostart: false }));
    const outputs = [await cli(shell.env, ["settings", "set", "--autostart", "true", "--json"]), await cli(shell.env, ["settings", "set", "--input", file, "--json"]), await cli(shell.env, ["settings", "set", "--input", "-", "--json"], JSON.stringify({ autostart: true }))];
    const viaMcp = await within((await mcp(shell.env)).callTool({ name: "ownmcp_settings_set", arguments: { autostart: false } }));
    expect({ outputs: outputs.map(({ stdout, exitCode }) => [JSON.parse(stdout), exitCode]), viaMcp: viaMcp.structuredContent, writes: shell.writes }).toEqual({
      outputs: [
        [{ autostart: true }, 0],
        [{ autostart: false }, 0],
        [{ autostart: true }, 0],
      ],
      viaMcp: { autostart: false },
      writes: [{ enabled: true }, { enabled: false }, { enabled: true }, { enabled: false }],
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
    const viaMcp = await within((await mcp(shell.env)).callTool({ name: "ownmcp_settings_set", arguments: { autostart: "yes" } }));
    expect({
      viaCli: viaCli.map(({ exitCode, stderr }) => [exitCode, stderr.startsWith("InputInvalid (input_invalid)")]),
      viaRpc: viaRpc._tag,
      viaMcp: (viaMcp._meta as { readonly "ownmcp/error"?: { readonly class?: string } } | undefined)?.["ownmcp/error"]?.class,
      writes: shell.writes,
    }).toEqual({
      viaCli: [
        [1, true],
        [1, true],
        [1, true],
        [1, true],
      ],
      viaRpc: "InputInvalid",
      viaMcp: "InputInvalid",
      writes: [],
    });
  });

  test("a refusal of the shell returns the same catalog failure on the command line and the MCP tool", async () => {
    const shell = await desktop(true);
    const human = await cli(shell.env, ["settings", "set", "--autostart", "true"]);
    const machine = await cli(shell.env, ["settings", "set", "--autostart", "true", "--json"]);
    const viaMcp = await within((await mcp(shell.env)).callTool({ name: "ownmcp_settings_set", arguments: { autostart: true } }));
    expect({
      human: [human.exitCode, human.stderr.trim()],
      machine: [machine.exitCode, JSON.parse(machine.stdout)],
      viaMcp: [viaMcp.isError, (viaMcp._meta as { readonly "ownmcp/error"?: { readonly class?: string } } | undefined)?.["ownmcp/error"]?.class],
    }).toEqual({
      human: [1, "SettingRefused (setting_refused): The operating system refused a setting of the desktop app."],
      machine: [1, { error: { _tag: "SettingRefused", setting: "autostart", code: "setting_refused" } }],
      viaMcp: [true, "SettingRefused"],
    });
  });

  test("schema lists the actions, describes one with its effect class, and the MCP listing marks reads and writes", async () => {
    const shell = await desktop();
    const names = JSON.parse((await cli(shell.env, ["schema", "--json"])).stdout);
    const described = JSON.parse((await cli(shell.env, ["schema", "--action", "settings set", "--json"])).stdout);
    const listed = (await within((await mcp(shell.env)).listTools())).tools.map((tool) => [tool.name, tool.annotations]);
    expect({ names, described: [described.name, described.effect, described.input.required, described.input.additionalProperties], listed }).toEqual({
      names: { names: ["schema", "status show", "settings show", "settings set"] },
      described: ["settings set", "write", ["autostart"], false],
      listed: [
        ["ownmcp_schema", reads],
        ["ownmcp_status_show", reads],
        ["ownmcp_settings_show", reads],
        ["ownmcp_settings_set", { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }],
      ],
    });
  });
});
