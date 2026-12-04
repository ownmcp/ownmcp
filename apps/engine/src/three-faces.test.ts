import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { DateTime, Effect, Schema } from "effect";
import { type Environment, isolatedEnvironment, scratch } from "../test/harness.ts";
import { notes, notesAdd, notesCount } from "../test/notes.ts";
import { type Endpoint, socketIn } from "./endpoint.ts";
import { callerOver } from "./rpc.ts";
import { dial, Transport } from "./transport.ts";
import { currentUserSid } from "./windows/pipe.ts";

const fixture = path.join(import.meta.dir, "../test/synthetic-engine.ts");

const within = <A>(promise: Promise<A>, ms = 30_000) => Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`No answer within ${ms} ms.`)))]);

const endpointAt = (where: string): Endpoint => (process.platform === "win32" ? { kind: "pipe", path: where, owner: currentUserSid() } : socketIn(path.dirname(where)));

const children: Bun.Subprocess[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});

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

const engine = async () => {
  const log = path.join(scratch("three-faces"), "dispatches.log");
  fs.writeFileSync(log, "");
  const env: Environment = { ...isolatedEnvironment(), OWNMCP_SYNTHETIC_LOG: log };
  const child = Bun.spawn([process.execPath, fixture, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  children.push(child);
  const next = lines(child.stderr);
  for (let line = await within(next()); line !== undefined; line = await within(next())) {
    const where = /message="listening on (.+)"$/.exec(line)?.[1];
    if (where !== undefined) return { env, target: endpointAt(where), dispatched: () => fs.readFileSync(log, "utf8").split("\n").filter((entry) => entry !== "") };
  }
  throw new Error("The synthetic engine ended before it listened.");
};

const rpc = (target: Endpoint, name: string, input: unknown) =>
  within(
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const duplex = yield* Effect.acquireRelease(dial(target), (opened) => Effect.sync(opened.destroy));
          const call = yield* callerOver(duplex, notes);
          return yield* Effect.result(call(name, input));
        }),
      ).pipe(Effect.provide(Transport.layer)),
    ),
  );

const cli = async (env: Environment, args: readonly string[], stdin?: string) => {
  const child = Bun.spawn([process.execPath, fixture, "cli", ...args], { env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await within(Promise.all([new Response(child.stdout).text(), child.exited]));
  return { exitCode, output: stdout.trim() === "" ? undefined : JSON.parse(stdout) };
};

const mcp = async (env: Environment) => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [fixture, "stdio"], env, stderr: "pipe" });
  const client = new Client({ name: "ownmcp-three-faces", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await within(client.connect(transport));
  closers.push(() => client.close());
  return client;
};

const errorClass = (result: { readonly _meta?: unknown }) => (result._meta as { readonly "ownmcp/error"?: { readonly class?: string } } | undefined)?.["ownmcp/error"]?.class;

const at = "2026-12-05T10:00:00.000Z";

const encodeAdded = Schema.encodeUnknownSync(Schema.toCodecJson(notesAdd.successSchema));

const encodeCounted = Schema.encodeUnknownSync(Schema.toCodecJson(notesCount.successSchema));

describe("one declared read and write on every face", () => {
  test("the RPC client, the command line and the MCP tool name the same actions with their own schema and effect class", async () => {
    const { env } = await engine();
    const help = await Promise.all(["count", "add"].map(async (verb) => {
      const child = Bun.spawn([process.execPath, fixture, "cli", "notes", verb, "--help"], { env, stdout: "pipe", stderr: "pipe" });
      return (await within(Promise.all([new Response(child.stdout).text(), child.exited])))[0];
    }));
    const { tools } = await within((await mcp(env)).listTools());
    expect({
      viaRpc: [...notes.requests.keys()],
      viaCli: help.map((text) => ["--archived", "--text", "--at", "--pinned"].filter((flag) => text.includes(flag))),
      viaMcp: tools.map((tool) => ({ name: tool.name, annotations: tool.annotations, required: tool.inputSchema.required, properties: Object.keys(tool.inputSchema.properties ?? {}), output: Object.keys(tool.outputSchema?.properties ?? {}) })),
    }).toEqual({
      viaRpc: ["notes count", "notes add"],
      viaCli: [["--archived"], ["--text", "--at", "--pinned"]],
      viaMcp: [
        { name: "ownmcp_notes_count", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }, required: undefined, properties: ["archived"], output: ["count", "archived"] },
        { name: "ownmcp_notes_add", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, required: ["text", "at"], properties: ["text", "at", "pinned"], output: ["number", "at", "pinned"] },
      ],
    });
  });

  test("the read returns the same encoded value on every face, with its optional flag given or left out, and one dispatch per call", async () => {
    const { env, target, dispatched } = await engine();
    const viaRpc = await rpc(target, "notes count", { archived: true });
    const viaCli = [await cli(env, ["notes", "count", "--archived", "true", "--json"]), await cli(env, ["notes", "count", "--json"])];
    const viaMcp = await within((await mcp(env)).callTool({ name: "ownmcp_notes_count", arguments: { archived: true } }));
    expect({
      viaRpc: viaRpc._tag === "Success" ? encodeCounted(viaRpc.success) : viaRpc,
      viaCli,
      viaMcp: viaMcp.structuredContent,
      dispatched: dispatched(),
    }).toEqual({
      viaRpc: { count: "1", archived: true },
      viaCli: [
        { exitCode: 0, output: { count: "1", archived: true } },
        { exitCode: 0, output: { count: "3", archived: false } },
      ],
      viaMcp: { count: "1", archived: true },
      dispatched: ["dispatch notes count", "dispatch notes count", "dispatch notes count", "dispatch notes count"],
    });
  });

  test("the write takes its input through the RPC client, flags, a file, standard input and the MCP tool, and each call writes once", async () => {
    const { env, target, dispatched } = await engine();
    const file = path.join(scratch("three-faces"), "input.json");
    fs.writeFileSync(file, JSON.stringify({ text: "c", at }));
    const viaRpc = await rpc(target, "notes add", { text: "a", at: DateTime.makeUnsafe(at), pinned: true });
    const viaCli = [
      await cli(env, ["notes", "add", "--text", "b", "--at", at, "--json"]),
      await cli(env, ["notes", "add", "--input", file, "--json"]),
      await cli(env, ["notes", "add", "--input", "-", "--json"], JSON.stringify({ text: "d", at, pinned: true })),
    ];
    const viaMcp = await within((await mcp(env)).callTool({ name: "ownmcp_notes_add", arguments: { text: "e", at } }));
    expect({
      viaRpc: viaRpc._tag === "Success" ? encodeAdded(viaRpc.success) : viaRpc,
      viaCli,
      viaMcp: viaMcp.structuredContent,
      dispatched: dispatched().filter((line) => line === "write notes add").length,
    }).toEqual({
      viaRpc: { number: "1", at, pinned: true },
      viaCli: [
        { exitCode: 0, output: { number: "2", at, pinned: false } },
        { exitCode: 0, output: { number: "3", at, pinned: false } },
        { exitCode: 0, output: { number: "4", at, pinned: true } },
      ],
      viaMcp: { number: "5", at, pinned: false },
      dispatched: 5,
    });
  });

  test("an input outside the schema returns InputInvalid on every face and reaches no handler", async () => {
    const { env, target, dispatched } = await engine();
    const viaRpc = await rpc(target, "notes add", { text: "a", at: "tomorrow" });
    const viaCli = [await cli(env, ["notes", "add", "--text", "a", "--at", "tomorrow", "--json"]), await cli(env, ["notes", "add", "--input", "-", "--json"], JSON.stringify({ text: "a", at, extra: 1 }))];
    const client = await mcp(env);
    const viaMcp = [
      await within(client.callTool({ name: "ownmcp_notes_add", arguments: { text: "a", at: "tomorrow" } })),
      await within(client.callTool({ name: "ownmcp_notes_count", arguments: { archived: "yes" } })),
    ];
    expect({
      viaRpc: viaRpc._tag === "Failure" ? viaRpc.failure._tag : viaRpc,
      viaCli: viaCli.map(({ exitCode, output }) => [exitCode, output.error._tag]),
      viaMcp: viaMcp.map(errorClass),
      dispatched: dispatched(),
    }).toEqual({
      viaRpc: "InputInvalid",
      viaCli: [
        [1, "InputInvalid"],
        [1, "InputInvalid"],
      ],
      viaMcp: ["InputInvalid", "InputInvalid"],
      dispatched: [],
    });
  });

  test("a refused write returns the same catalog failure on every face and writes nothing", async () => {
    const { env, target, dispatched } = await engine();
    const viaRpc = await rpc(target, "notes add", { text: "refused", at: DateTime.makeUnsafe(at) });
    const viaCli = await cli(env, ["notes", "add", "--text", "refused", "--at", at, "--json"]);
    const viaMcp = await within((await mcp(env)).callTool({ name: "ownmcp_notes_add", arguments: { text: "refused", at } }));
    expect({
      viaRpc: viaRpc._tag === "Failure" ? viaRpc.failure : viaRpc,
      viaCli,
      viaMcp: [viaMcp.isError, errorClass(viaMcp)],
      dispatched: dispatched(),
    }).toEqual({
      viaRpc: { _tag: "SettingRefused", setting: "autostart" },
      viaCli: { exitCode: 1, output: { error: { _tag: "SettingRefused", setting: "autostart", code: "setting_refused" } } },
      viaMcp: [true, "SettingRefused"],
      dispatched: ["dispatch notes add", "dispatch notes add", "dispatch notes add"],
    });
  });
});
