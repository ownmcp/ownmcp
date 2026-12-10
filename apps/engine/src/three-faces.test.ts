import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { controlProperties } from "@ownmcp/contracts/controls";
import { writeControls } from "@ownmcp/core/describe";
import { DateTime, Effect } from "effect";
import { type Environment, isolatedEnvironment, scratch } from "../test/harness.ts";
import { notes } from "../test/notes.ts";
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
  let seen = 0;
  const handled = () => {
    const all = fs.readFileSync(log, "utf8").split("\n").filter((entry) => entry !== "");
    const fresh = all.slice(seen);
    seen = all.length;
    return fresh;
  };
  for (let line = await within(next()); line !== undefined; line = await within(next())) {
    const where = /message="listening on (.+)"$/.exec(line)?.[1];
    if (where !== undefined) return { env, target: endpointAt(where), handled };
  }
  throw new Error("The synthetic engine ended before it listened.");
};

type Sent = { readonly tag: unknown; readonly payload: unknown };

const rpc = async (target: Endpoint, name: string, input: unknown) => {
  const requests: Sent[] = [];
  const decoder = new TextDecoder();
  const result = await within(
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const duplex = yield* Effect.acquireRelease(dial(target), (opened) => Effect.sync(opened.destroy));
          const counted = {
            ...duplex,
            write: (chunk: Uint8Array) => {
              for (const line of decoder.decode(chunk).split("\n")) {
                const frame: unknown = line.startsWith("{") ? JSON.parse(line) : undefined;
                if (typeof frame === "object" && frame !== null && "_tag" in frame && frame._tag === "Request") requests.push({ tag: "tag" in frame ? frame.tag : undefined, payload: "payload" in frame ? frame.payload : undefined });
              }
              return duplex.write(chunk);
            },
          };
          const call = yield* callerOver(counted, notes);
          return yield* Effect.result(call(name, input));
        }),
      ).pipe(Effect.provide(Transport.layer)),
    ),
  );
  return { result: result._tag === "Success" ? { value: result.success } : { failure: result.failure }, requests };
};

const refusedOver = async (target: Endpoint, name: string, input: unknown) => {
  const { result, requests } = await rpc(target, name, input);
  return { failure: "failure" in result ? result.failure._tag : undefined, paths: "failure" in result && "paths" in result.failure ? result.failure.paths : undefined, requests };
};

const cli = async (env: Environment, args: readonly string[], stdin?: string) => {
  const child = Bun.spawn([process.execPath, fixture, "cli", ...args], { env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await within(Promise.all([new Response(child.stdout).text(), child.exited]));
  return { exitCode, output: stdout.trim() === "" ? undefined : JSON.parse(stdout) };
};

const help = async (env: Environment, verb: string) => {
  const child = Bun.spawn([process.execPath, fixture, "cli", "notes", verb, "--help"], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await within(Promise.all([new Response(child.stdout).text(), child.exited]));
  const flags = stdout.slice(stdout.indexOf("FLAGS"), stdout.indexOf("GLOBAL FLAGS")).match(/--[a-z0-9-]+/gu);
  return { exitCode, flags };
};

type McpTransport = Parameters<Client["connect"]>[0];

const rewriting = (env: Environment, rewrite: (line: string) => string): McpTransport => {
  const child = Bun.spawn([process.execPath, fixture, "stdio"], { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const transport: McpTransport = {
    start: async () => {
      void (async () => {
        let pending = "";
        for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
          const lines = (pending + chunk).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) if (line !== "") transport.onmessage?.(JSON.parse(line));
        }
      })();
    },
    send: async (message) => {
      child.stdin.write(rewrite(`${JSON.stringify(message)}\n`));
      await child.stdin.flush();
    },
    close: async () => {
      child.kill();
      await child.exited;
      transport.onclose?.();
    },
  };
  return transport;
};

const mcp = async (env: Environment, transport: McpTransport = new StdioClientTransport({ command: process.execPath, args: [fixture, "stdio"], env, stderr: "pipe" })) => {
  const client = new Client({ name: "ownmcp-three-faces", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await within(client.connect(transport));
  closers.push(() => client.close());
  return client;
};

type ToolResult = { readonly structuredContent?: unknown; readonly content?: unknown; readonly isError?: unknown; readonly _meta?: unknown };

const succeeded = (result: ToolResult) => {
  const [first] = Array.isArray(result.content) ? result.content : [];
  const text: unknown = typeof first === "object" && first !== null && "text" in first ? first.text : undefined;
  return { structured: result.structuredContent, text: typeof text === "string" ? JSON.parse(text) : text };
};

const failed = (result: ToolResult) => ({ isError: result.isError, error: (result._meta as { readonly "ownmcp/error"?: unknown } | undefined)?.["ownmcp/error"] });

const at = "2026-12-05T10:00:00.000Z";

const reads = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const writes = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

const note = {
  text: { type: "string" },
  at: { type: "string" },
  pinned: { type: "boolean" },
  details: { anyOf: [{ type: "object", properties: { source: { type: "string" } }, required: ["source"], additionalProperties: false }, { type: "null" }] },
  labels: { type: "object", additionalProperties: { type: "string" } },
};

describe("one declared read and write on every face", () => {
  test("each face shows the actions with their own names, flags, schemas, descriptions and effect classes", async () => {
    const { env, target, handled } = await engine();
    const viaRpc = await rpc(target, "notes count", {});
    const viaCli = [await help(env, "count"), await help(env, "add")];
    const { tools } = await within((await mcp(env)).listTools());
    expect({ viaRpc: viaRpc.requests, viaCli, viaMcp: tools, handled: handled() }).toEqual({
      viaRpc: [{ tag: "notes count", payload: {} }],
      viaCli: [
        { exitCode: 0, flags: ["--json", "--input", "--archived"] },
        { exitCode: 0, flags: ["--json", "--input", "--intent-id", "--text", "--at", "--pinned"] },
      ],
      viaMcp: [
        {
          name: "ownmcp_notes_count",
          description: "Counts the notes, only the archived ones when asked.",
          inputSchema: { type: "object", properties: { archived: { type: "boolean" } }, additionalProperties: false },
          outputSchema: { type: "object", properties: { count: { type: "string" }, archived: { type: "boolean" } }, required: ["count"], additionalProperties: false },
          annotations: reads,
        },
        {
          name: "ownmcp_notes_add",
          description: `Adds a note for a time and returns it with its number.\n\n${writeControls}`,
          inputSchema: { type: "object", properties: { ...note, ...controlProperties }, required: ["text", "at"], additionalProperties: false },
          outputSchema: { type: "object", properties: { number: { type: "string" }, ...note }, required: ["number", "text", "at"], additionalProperties: false },
          annotations: writes,
        },
      ],
      handled: ["notes count {}"],
    });
  });

  test("the read keeps an optional flag absent or present on every face, with one dispatch per call", async () => {
    const { env, target, handled } = await engine();
    const client = await mcp(env);
    const calls = [
      ["rpc, omitted", await rpc(target, "notes count", {}), handled()],
      ["rpc, given", await rpc(target, "notes count", { archived: true }), handled()],
      ["cli, omitted", await cli(env, ["notes", "count", "--json"]), handled()],
      ["cli, given", await cli(env, ["notes", "count", "--archived", "false", "--json"]), handled()],
      ["mcp, omitted", succeeded(await within(client.callTool({ name: "ownmcp_notes_count", arguments: {} }))), handled()],
      ["mcp, given", succeeded(await within(client.callTool({ name: "ownmcp_notes_count", arguments: { archived: true } }))), handled()],
    ];
    expect(calls).toEqual([
      ["rpc, omitted", { result: { value: { count: 3 } }, requests: [{ tag: "notes count", payload: {} }] }, ["notes count {}"]],
      ["rpc, given", { result: { value: { count: 1, archived: true } }, requests: [{ tag: "notes count", payload: { archived: true } }] }, ['notes count {"archived":true}']],
      ["cli, omitted", { exitCode: 0, output: { count: "3" } }, ["notes count {}"]],
      ["cli, given", { exitCode: 0, output: { count: "3", archived: false } }, ['notes count {"archived":false}']],
      ["mcp, omitted", { structured: { count: "3" }, text: { count: "3" } }, ["notes count {}"]],
      ["mcp, given", { structured: { count: "1", archived: true }, text: { count: "1", archived: true } }, ['notes count {"archived":true}']],
    ]);
  });

  test("the write takes an intent id on the command line and on the MCP tool and hands its handler the content alone", async () => {
    const { env, handled } = await engine();
    const client = await mcp(env);
    const calls = [
      ["cli", await cli(env, ["notes", "add", "--text", "i", "--at", at, "--intent-id", "intent-1", "--json"]), handled()],
      ["mcp", succeeded(await within(client.callTool({ name: "ownmcp_notes_add", arguments: { text: "i", at, intentId: "intent-1" } }))), handled()],
    ];
    expect(calls).toEqual([
      ["cli", { exitCode: 0, output: { number: "1", text: "i", at } }, [`notes add {"text":"i","at":"${at}"}`, "write i"]],
      ["mcp", { structured: { number: "2", text: "i", at }, text: { number: "2", text: "i", at } }, [`notes add {"text":"i","at":"${at}"}`, "write i"]],
    ]);
  });

  test("the write takes the same input through the RPC client, flags, a file, standard input and the MCP tool, and writes once per call", async () => {
    const { env, target, handled } = await engine();
    const client = await mcp(env);
    const file = path.join(scratch("three-faces"), "input.json");
    fs.writeFileSync(file, JSON.stringify({ text: "c", at, details: { source: "file" } }));
    const calls = [
      ["rpc, null", await rpc(target, "notes add", { text: "a", at: DateTime.makeUnsafe(at), pinned: true, details: null, labels: { team: "x", "007": "" } }), handled()],
      ["rpc, omitted", await rpc(target, "notes add", { text: "007", at: DateTime.makeUnsafe(at) }), handled()],
      ["cli flags", await cli(env, ["notes", "add", "--text", "b", "--at", at, "--pinned", "false", "--json"]), handled()],
      ["cli file", await cli(env, ["notes", "add", "--input", file, "--json"]), handled()],
      ["cli stdin, null", await cli(env, ["notes", "add", "--input", "-", "--json"], JSON.stringify({ text: "", at, details: null, labels: { any: "y" } })), handled()],
      ["cli stdin, omitted", await cli(env, ["notes", "add", "--input", "-", "--json"], JSON.stringify({ text: "007", at })), handled()],
      ["mcp, null", succeeded(await within(client.callTool({ name: "ownmcp_notes_add", arguments: { text: "e", at, details: null, labels: { team: "z" } } }))), handled()],
      ["mcp, omitted", succeeded(await within(client.callTool({ name: "ownmcp_notes_add", arguments: { text: "007", at } }))), handled()],
    ];
    const omitted = (number: string) => ({ number, text: "007", at });
    expect(calls).toEqual([
      [
        "rpc, null",
        {
          result: { value: { number: 1, text: "a", at: DateTime.makeUnsafe(at), pinned: true, details: null, labels: { team: "x", "007": "" } } },
          requests: [{ tag: "notes add", payload: { text: "a", at, pinned: true, details: null, labels: { team: "x", "007": "" } } }],
        },
        [`notes add {"text":"a","at":"${at}","pinned":true,"details":null,"labels":{"team":"x","007":""}}`, "write a"],
      ],
      ["rpc, omitted", { result: { value: { number: 2, text: "007", at: DateTime.makeUnsafe(at) } }, requests: [{ tag: "notes add", payload: { text: "007", at } }] }, [`notes add {"text":"007","at":"${at}"}`, "write 007"]],
      ["cli flags", { exitCode: 0, output: { number: "3", text: "b", at, pinned: false } }, [`notes add {"text":"b","at":"${at}","pinned":false}`, "write b"]],
      ["cli file", { exitCode: 0, output: { number: "4", text: "c", at, details: { source: "file" } } }, [`notes add {"text":"c","at":"${at}","details":{"source":"file"}}`, "write c"]],
      ["cli stdin, null", { exitCode: 0, output: { number: "5", text: "", at, details: null, labels: { any: "y" } } }, [`notes add {"text":"","at":"${at}","details":null,"labels":{"any":"y"}}`, "write "]],
      ["cli stdin, omitted", { exitCode: 0, output: omitted("6") }, [`notes add {"text":"007","at":"${at}"}`, "write 007"]],
      [
        "mcp, null",
        { structured: { number: "7", text: "e", at, details: null, labels: { team: "z" } }, text: { number: "7", text: "e", at, details: null, labels: { team: "z" } } },
        [`notes add {"text":"e","at":"${at}","details":null,"labels":{"team":"z"}}`, "write e"],
      ],
      ["mcp, omitted", { structured: omitted("8"), text: omitted("8") }, [`notes add {"text":"007","at":"${at}"}`, "write 007"]],
    ]);
  });

  test("an input with a duplicate key runs with the same decoded value through standard input and the MCP tool", async () => {
    const { env, handled } = await engine();
    let rewritten = 0;
    const twice = (line: string) => {
      const doubled = line.replace('"text":"second"', '"text":"first","text":"second"');
      if (doubled !== line) rewritten += 1;
      return doubled;
    };
    const client = await mcp(env, rewriting(env, twice));
    const calls = [
      ["cli stdin", await cli(env, ["notes", "add", "--input", "-", "--json"], twice(JSON.stringify({ text: "second", at }))), handled()],
      ["mcp", succeeded(await within(client.callTool({ name: "ownmcp_notes_add", arguments: { text: "second", at } }))), handled()],
    ];
    expect({ rewritten, calls }).toEqual({
      rewritten: 2,
      calls: [
        ["cli stdin", { exitCode: 0, output: { number: "1", text: "second", at } }, [`notes add {"text":"second","at":"${at}"}`, "write second"]],
        ["mcp", { structured: { number: "2", text: "second", at }, text: { number: "2", text: "second", at } }, [`notes add {"text":"second","at":"${at}"}`, "write second"]],
      ],
    });
  });

  test("an input outside the schema, a write through the read tool included, returns InputInvalid, sends no RPC request and reaches no handler", async () => {
    const { env, target, handled } = await engine();
    const client = await mcp(env);
    const invalid = (paths: readonly string[]) => ({ class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" }, details: { paths } });
    const cliInvalid = (paths: readonly string[]) => ({ exitCode: 1, output: { error: expect.objectContaining({ _tag: "InputInvalid", code: "input_invalid", paths }) } });
    const calls = [
      ["rpc, a date outside the schema", await refusedOver(target, "notes add", { text: "a", at: "tomorrow" }), handled()],
      ["rpc, an extra key", await refusedOver(target, "notes add", { text: "a", at: DateTime.makeUnsafe(at), extra: 1 }), handled()],
      ["rpc, a write through the read", await refusedOver(target, "notes count", { text: "a", at: DateTime.makeUnsafe(at) }), handled()],
      ["cli, a date outside the schema", await cli(env, ["notes", "add", "--text", "a", "--at", "tomorrow", "--json"]), handled()],
      ["cli, a nested extra", await cli(env, ["notes", "add", "--input", "-", "--json"], JSON.stringify({ text: "a", at, details: { source: "x", extra: 1 } })), handled()],
      ["mcp, a date outside the schema", failed(await within(client.callTool({ name: "ownmcp_notes_add", arguments: { text: "a", at: "tomorrow" } }))), handled()],
      ["mcp, a nested extra", failed(await within(client.callTool({ name: "ownmcp_notes_add", arguments: { text: "a", at, details: { source: "x", extra: 1 } } }))), handled()],
      ["mcp, a write through the read", failed(await within(client.callTool({ name: "ownmcp_notes_count", arguments: { text: "a", at } }))), handled()],
    ];
    expect(calls).toEqual([
      ["rpc, a date outside the schema", { failure: "InputInvalid", paths: ["/at"], requests: [] }, []],
      ["rpc, an extra key", { failure: "InputInvalid", paths: ["/extra"], requests: [] }, []],
      ["rpc, a write through the read", { failure: "InputInvalid", paths: ["/text"], requests: [] }, []],
      ["cli, a date outside the schema", cliInvalid(["/at"]), []],
      ["cli, a nested extra", cliInvalid(["/details/extra"]), []],
      ["mcp, a date outside the schema", { isError: true, error: invalid(["/at"]) }, []],
      ["mcp, a nested extra", { isError: true, error: invalid(["/details/extra"]) }, []],
      ["mcp, a write through the read", { isError: true, error: invalid(["/text"]) }, []],
    ]);
  });

  test("a refused write returns the same catalog failure on every face and writes nothing", async () => {
    const { env, target, handled } = await engine();
    const client = await mcp(env);
    const refusal = `notes add {"text":"refused","at":"${at}"}`;
    const calls = [
      ["rpc", await rpc(target, "notes add", { text: "refused", at: DateTime.makeUnsafe(at) }), handled()],
      ["cli", await cli(env, ["notes", "add", "--text", "refused", "--at", at, "--json"]), handled()],
      ["mcp", failed(await within(client.callTool({ name: "ownmcp_notes_add", arguments: { text: "refused", at } }))), handled()],
    ];
    expect(calls).toEqual([
      ["rpc", { result: { failure: { _tag: "SettingRefused", setting: "autostart" } }, requests: [{ tag: "notes add", payload: { text: "refused", at } }] }, [refusal]],
      ["cli", { exitCode: 1, output: { error: { _tag: "SettingRefused", setting: "autostart", code: "setting_refused" } } }, [refusal]],
      ["mcp", { isError: true, error: { class: "SettingRefused", code: "setting_refused", nextAction: { kind: "ask_the_user" } } }, [refusal]],
    ]);
  });

  test("a write whose success is outside its schema fails on every face after one write and is not sent again", async () => {
    const { env, target, handled } = await engine();
    const client = await mcp(env);
    const broken = [`notes add {"text":"broken","at":"${at}"}`, "write broken"];
    const calls = [
      ["rpc", await rpc(target, "notes add", { text: "broken", at: DateTime.makeUnsafe(at) }), handled()],
      ["cli", await cli(env, ["notes", "add", "--text", "broken", "--at", at, "--json"]), handled()],
      ["mcp", await within(client.callTool({ name: "ownmcp_notes_add", arguments: { text: "broken", at } }).then(() => "a result", (error: unknown) => String(error))), handled()],
    ];
    expect(calls).toEqual([
      ["rpc", { result: { failure: { _tag: "OutcomeUnknown" } }, requests: [{ tag: "notes add", payload: { text: "broken", at } }] }, broken],
      ["cli", { exitCode: 1, output: { error: { _tag: "OutcomeUnknown", code: "outcome_unknown" } } }, broken],
      ["mcp", "ProtocolError: Internal error", broken],
    ]);
  });
});
