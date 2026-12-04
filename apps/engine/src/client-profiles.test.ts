import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { preface } from "@ownmcp/protocol/interface";
import { Effect } from "effect";
import { type Environment, isolatedEnvironment, scratch } from "../test/harness.ts";
import { type Endpoint, socketIn } from "./endpoint.ts";
import { dial, Transport } from "./transport.ts";
import { currentUserSid } from "./windows/pipe.ts";

const entry = path.join(import.meta.dir, "main.ts");

const within = <A>(promise: Promise<A>, ms = 30_000) => Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`No answer within ${ms} ms.`)))]);

const children: Bun.Subprocess[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});

const endpointAt = (where: string): Endpoint => (process.platform === "win32" ? { kind: "pipe", path: where, owner: currentUserSid() } : socketIn(path.dirname(where)));

const environment = (): Environment => ({ ...isolatedEnvironment(), LOCALAPPDATA: scratch("local-app-data") });

const daemon = async (env: Environment) => {
  const child = Bun.spawn([process.execPath, entry, "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let held = "";
  const next = async () => {
    for (;;) {
      const end = held.indexOf("\n");
      if (end !== -1) {
        const line = held.slice(0, end);
        held = held.slice(end + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return undefined;
      held += value;
    }
  };
  const ready = await within(next());
  if (ready === undefined || !ready.startsWith("ready ")) throw new Error(`The engine announced ${ready}.`);
  void (async () => {
    for (let line = await next(); line !== undefined; line = await next()) {
      if (line.includes('"@effect/rpc/Ping"')) {
        void child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "@effect/rpc/Pong" })}\n`);
        await child.stdin.flush();
      }
    }
  })();
  return {
    target: endpointAt(ready.slice("ready ".length)),
    stop: async () => {
      child.kill("SIGTERM");
      await child.exited;
    },
  };
};

const answerTo = async (target: Endpoint, profile: string, request: object) => {
  const duplex = await within(Effect.runPromise(dial(target).pipe(Effect.provide(Transport.layer))));
  closers.push(async () => duplex.destroy());
  await duplex.write(preface("mcp", profile));
  await duplex.write(new TextEncoder().encode(`${JSON.stringify(request)}\n`));
  const reader = duplex.readable.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await within(reader.read());
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text.slice(0, text.indexOf("\n")));
};

const cli = async (env: Environment, args: readonly string[]) => {
  const child = Bun.spawn([process.execPath, entry, "cli", ...args, "--json"], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await within(Promise.all([new Response(child.stdout).text(), child.exited]));
  return { exitCode, output: stdout.trim() === "" ? undefined : JSON.parse(stdout) };
};

const mcp = async (env: Environment, name: string, profile: readonly string[] = []) => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, "stdio", ...profile], env, stderr: "pipe" });
  const client = new Client({ name, version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  closers.push(() => client.close());
  await within(client.connect(transport));
  return client;
};

const listed = async (client: Client) => (await within(client.listTools())).tools.map((tool) => tool.name).sort();

const eventually = async <A>(read: () => Promise<A>, wanted: A) => {
  const deadline = Date.now() + 10_000;
  let seen = await read();
  while (JSON.stringify(seen) !== JSON.stringify(wanted) && Date.now() < deadline) {
    await Bun.sleep(50);
    seen = await read();
  }
  return seen;
};

const desktopControl = ["ownmcp_client_list", "ownmcp_schema", "ownmcp_settings_set", "ownmcp_settings_show", "ownmcp_status_show"];

describe("client profiles", () => {
  test("a profile with desktop control off lists no desktop-control tool, refuses a call of one, keeps the command line working and keeps the switch across a restart", async () => {
    const env = environment();
    const { stop } = await daemon(env);
    const client = await mcp(env, "first-assistant", ["--client-profile", "default"]);
    const before = await listed(client);
    const off = await cli(env, ["client", "group", "--id", "default", "--desktopControl", "false"]);
    const after = await eventually(() => listed(client), []);
    const call = await within(client.callTool({ name: "ownmcp_status_show", arguments: {} }).then(() => "answered", (error: unknown) => String(error)));
    const status = await cli(env, ["status", "show"]);
    await stop();
    await daemon(env);
    const restarted = await listed(await mcp(env, "second-assistant"));
    expect({ before, off, after, call, status: status.exitCode, restarted }).toEqual({
      before: desktopControl,
      off: { exitCode: 0, output: expect.objectContaining({ id: "default", desktopControl: false }) },
      after: [],
      call: expect.stringContaining("ownmcp_status_show"),
      status: 0,
      restarted: [],
    });
  });

  test("no MCP client can change the switch of a profile", async () => {
    const env = environment();
    await daemon(env);
    const client = await mcp(env, "switching-assistant");
    const call = await within(client.callTool({ name: "ownmcp_client_group", arguments: { id: "default", desktopControl: false } }).then((result) => JSON.stringify(result), (error: unknown) => String(error)));
    expect({ listed: (await listed(client)).includes("ownmcp_client_group"), call: call.includes("ownmcp_client_group"), profiles: (await cli(env, ["client", "list"])).output.profiles.map(({ desktopControl }: { readonly desktopControl: boolean }) => desktopControl) }).toEqual({ listed: false, call: true, profiles: [true] });
  });

  test("an unknown profile ends the shim before the session and gets no tool on a raw connection, and a profile outside the grammar fails before the connection", async () => {
    const env = environment();
    const { target } = await daemon(env);
    const run = async (profile: string) => {
      const shim = Bun.spawn([process.execPath, entry, "stdio", "--client-profile", profile], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      children.push(shim);
      const [written, stderr, exitCode] = await within(Promise.all([new Response(shim.stdout).text(), new Response(shim.stderr).text(), shim.exited]));
      return { written, refusal: stderr.includes("No client profile is named nobody on this device."), exitCode };
    };
    const raw = await answerTo(target, "nobody", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect({ unknown: await run("nobody"), grammar: await run("Claude"), raw, profiles: (await cli(env, ["client", "list"])).output }).toEqual({
      unknown: { written: "", refusal: true, exitCode: 8 },
      grammar: { written: "", refusal: false, exitCode: 2 },
      raw: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "No client profile is named nobody on this device." } },
      profiles: { profiles: [{ id: "default", desktopControl: true }] },
    });
  });

  test("the name a client reports labels its profile with the time of use, and switching the group back on lists the tools again", async () => {
    const env = environment();
    await daemon(env);
    const client = await mcp(env, "labelled-assistant");
    await listed(client);
    const listing = await cli(env, ["client", "list"]);
    await cli(env, ["client", "group", "--id", "default", "--desktopControl", "false"]);
    await eventually(() => listed(client), []);
    await cli(env, ["client", "group", "--id", "default", "--desktopControl", "true"]);
    const again = await eventually(() => listed(client), desktopControl);
    const [profile] = listing.output.profiles;
    expect({ label: profile.label, used: typeof profile.usedAt, again }).toEqual({ label: "labelled-assistant", used: "string", again: desktopControl });
  });
});
