import { afterAll, onTestFinished } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Effect } from "effect";
import { identitiesOf, windowsListing } from "../../../packages/browser/processes.ts";
import { removeOnceReleased } from "../../../packages/browser/test/removal.ts";
import { build, buildLaunchers, engineEntry, executable } from "../build.ts";
import { type System, system } from "../src/system.ts";
import { stdioIn } from "./stdio-arguments.ts";

export type Outcome = { readonly result: "pass" | "fail" | "open"; readonly observed: string };

export const pass = (observed: string): Outcome => ({ result: "pass", observed });
export const fail = (observed: string): Outcome => ({ result: "fail", observed });
export const open = (observed: string): Outcome => ({ result: "open", observed });
export const verdict = (passed: boolean, observed: string): Outcome => (passed ? pass(observed) : fail(observed));

const outcomes: (Outcome & { readonly row: string })[] = [];
const stops: (() => Promise<void>)[] = [];
const startedPids: number[] = [];

const described = (error: unknown) => (error instanceof Error ? (error.stack ?? error.message) : String(error));

export const row = async (name: string, check: () => Promise<Outcome>) => {
  const started = performance.now();
  const outcome = await check().catch((error: unknown): Outcome => fail(described(error)));
  outcomes.push({ row: name, ...outcome });
  console.log(`${outcome.result.toUpperCase()} ${name} (${Math.round(performance.now() - started)} ms): ${outcome.observed}`);
};

export const onFinish = (stop: () => Promise<void>) => {
  stops.push(stop);
};

export const script = async (body: () => Promise<void>) => {
  try {
    await body();
  } catch (error) {
    outcomes.push({ row: "the script", ...fail(described(error)) });
    console.log(`FAIL the script: ${described(error)}`);
  } finally {
    for (const stop of stops.splice(0).reverse()) {
      await stop().catch((error: unknown) => {
        outcomes.push({ row: "the teardown", ...fail(described(error)) });
        console.log(`FAIL the teardown: ${described(error)}`);
      });
    }
  }
  console.log(`teardown ended the processes ${JSON.stringify(startedPids)}`);
  const count = (result: Outcome["result"]) => outcomes.filter((outcome) => outcome.result === result).length;
  console.log(`rows: ${outcomes.length}, pass: ${count("pass")}, fail: ${count("fail")}, open: ${count("open")}`);
  for (const outcome of outcomes.filter((entry) => entry.result === "open")) console.log(`open on ${process.platform}: ${outcome.row}`);
  process.exit(count("fail") === 0 ? 0 : 1);
};

export const within = <A>(promise: Promise<A>, ms: number, what: string): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms.`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const whenDone = (remove: () => Promise<void>) => {
  for (const register of [onTestFinished, afterAll, onFinish])
    try {
      return register(remove);
    } catch {
      continue;
    }
};

const longestRootOfSockets = 24;

export const scratch = (label: string) => {
  const root = process.platform === "win32" || tmpdir().length <= longestRootOfSockets ? tmpdir() : "/tmp";
  const directory = fs.mkdtempSync(path.join(root, `ownmcp-${label}-`));
  whenDone(() => removeOnceReleased(directory));
  return directory;
};

export const engineName = executable("ownmcp-engine");

export const buildEngine = (directory: string, entry = engineEntry) => build(entry, path.join(directory, engineName));

export const buildInstalled = async (directory: string) => {
  const engine = await buildEngine(directory);
  const [command = "", stdio = "", host = ""] = await buildLaunchers(directory);
  return { engine, command, stdio, host };
};

export type Environment = Record<string, string>;

export const inherited = (): Environment => Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined || key === "XDG_DATA_HOME" ? [] : [[key, value]])));

export const isolatedEnvironment = (): Environment => {
  const home = scratch("home");
  fs.chmodSync(home, 0o755);
  return { ...inherited(), HOME: home };
};

export const run = async (command: readonly string[], options: { readonly env?: Environment; readonly cwd?: string; readonly stdin?: string; readonly closesInputAfter?: string; readonly timeoutMs?: number } = {}) => {
  const started = performance.now();
  const child = Bun.spawn([...command], { env: options.env ?? inherited(), ...(options.cwd === undefined ? {} : { cwd: options.cwd }), stdin: options.stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (options.stdin !== undefined && child.stdin !== undefined) {
    void child.stdin.write(options.stdin);
    if (options.closesInputAfter === undefined) void child.stdin.end();
    else void child.stdin.flush();
  }
  const limit = new AbortController();
  const textOf = async (stream: ReadableStream<Uint8Array>, seen: (text: string) => void = () => undefined) => {
    const decoder = new TextDecoder();
    let text = "";
    const taken = new WritableStream<Uint8Array>({
      write: (part) => {
        text += decoder.decode(part, { stream: true });
        seen(text);
      },
    });
    await stream.pipeTo(taken, { signal: limit.signal }).catch((error: unknown) => {
      if (!limit.signal.aborted) throw error;
    });
    return text + decoder.decode();
  };
  const closesInput = (text: string) => {
    if (options.closesInputAfter !== undefined && text.includes(options.closesInputAfter)) void child.stdin?.end();
  };
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    void child.exited.then(() => Bun.sleep(1_000)).then(() => limit.abort());
  }, options.timeoutMs ?? 30_000);
  const [stdout, stderr, exitCode] = await Promise.all([textOf(child.stdout, closesInput), textOf(child.stderr), child.exited]).finally(() => clearTimeout(timer));
  return { stdout, stderr, exitCode, ms: Math.round(performance.now() - started) };
};

const tcpListeners: { readonly [S in System]: (pid: number) => Promise<string[]> } = {
  darwin: async (pid) => (await run(["lsof", "-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"])).stdout.split("\n").filter((line) => line.startsWith("n")),
  linux: async (pid) => (await run(["ss", "-Hltnp"])).stdout.split("\n").filter((line) => line.includes(`pid=${pid},`)),
  win32: async (pid) => {
    const netstat = await run(["netstat.exe", "-ano"]);
    if (netstat.exitCode !== 0) throw new Error(`netstat exited with ${netstat.exitCode}: ${netstat.stderr}`);
    return netstat.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(([protocol, , , state, owner]) => protocol === "TCP" && state === "LISTENING" && owner === String(pid))
      .map((fields) => fields.join(" "));
  },
};

export const listenersOf = (pid: number) => tcpListeners[system](pid);

export const engineEndpoint = async (env: Environment) => {
  const resolved = await run([process.execPath, path.join(import.meta.dir, "endpoint-path.ts")], { env });
  if (resolved.exitCode !== 0) throw new Error(`The endpoint lookup failed: ${resolved.stderr}`);
  return resolved.stdout.trim();
};

export const answering = async (engine: string, env: Environment) => (await run([engine, "doctor"], { env, timeoutMs: 10_000 })).exitCode === 0;

export const until = async (condition: () => Promise<boolean>, ms: number, what: string | (() => string)) => {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(50)) if (await condition()) return;
  throw new Error(`${typeof what === "string" ? what : what()} did not happen within ${ms} ms.`);
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const startOf = async (pid: number) => (system === "win32" ? windowsListing().find((entry) => entry.pid === pid)?.created : (await Effect.runPromise(identitiesOf(system, [pid]))).get(pid));

const starts = new Map<number, ReturnType<typeof startOf>>();

export const stopPid = async (pid: number, started = starts.get(pid), limit = 5_000) => {
  const runs = async () => alive(pid) && (started === undefined || (await startOf(pid)) === (await started));
  const signal = async (name: "SIGTERM" | "SIGKILL") => {
    if (!(await runs())) return;
    try {
      process.kill(pid, name);
    } catch {
      return;
    }
  };
  const ended = (after: string) => until(async () => !(await runs()), limit, `The exit of process ${pid}${after}`);
  await signal("SIGTERM");
  await ended("").catch(async () => {
    await signal("SIGKILL");
    await ended(" after SIGKILL");
  });
};

export const tracked = (pid: number) => {
  startedPids.push(pid);
  starts.set(
    pid,
    startOf(pid).catch(() => {
      starts.delete(pid);
      return undefined;
    }),
  );
  onFinish(() => stopPid(pid));
  return pid;
};

export const startDaemon = async (engine: string, env: Environment, cwd?: string) => {
  const child = Bun.spawn([engine, "daemon"], { env, ...(cwd === undefined ? {} : { cwd }), stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  tracked(child.pid);
  const listening = Promise.withResolvers<void>();
  let stopping = false;
  const untilEnd = async () => {
    let log = "";
    for await (const part of child.stderr.pipeThrough(new TextDecoderStream())) {
      log += part;
      if (log.includes("listening on ")) listening.resolve();
    }
    const exitCode = await child.exited;
    const ending = `The spawned daemon ended with exit ${exitCode}. Its log: ${log}`;
    if (!stopping) console.log(ending);
    listening.reject(new Error(ending));
    return { exitCode, log };
  };
  const ended = untilEnd();
  await within(listening.promise, 10_000, "The spawned daemon's listening line");
  const stop = () => {
    stopping = true;
    return stopPid(child.pid);
  };
  return { pid: child.pid, ended, stop };
};

export type Listing = {
  readonly tools: readonly { readonly name: string; readonly annotations?: object | undefined; readonly inputSchema?: { readonly required?: readonly string[] | undefined } | undefined; readonly _meta?: object | undefined }[];
};
export type CallResult = { readonly [key: string]: unknown; readonly isError?: boolean | undefined; readonly structuredContent?: unknown };
export type Message = { readonly [key: string]: unknown };

export type Connected = {
  readonly listTools: () => Promise<Listing>;
  readonly callTool: (name: string, input: Message) => Promise<CallResult>;
  readonly readResource: (uri: string) => Promise<{ readonly contents: readonly object[] }>;
  readonly watchTools: () => Promise<void>;
  readonly arrival: (method: string) => Promise<Message>;
  readonly departure: (method: string) => Promise<Message>;
  readonly inject: (message: Message) => Promise<void>;
  readonly sent: () => number;
  readonly close: () => Promise<void>;
};

export type Launch = { readonly command: string; readonly args?: readonly string[]; readonly env: Environment; readonly cwd?: string; readonly stderr?: (text: string) => void };

type Tappable = {
  send(message: unknown, options?: unknown): Promise<void>;
  start(): Promise<void>;
  onmessage?(message: unknown, extra?: unknown): void;
  readonly stderr: unknown;
};

export const isMessage = (value: unknown): value is Message => typeof value === "object" && value !== null;

const hasOn = (value: unknown): value is { readonly on: (event: "data", listener: (chunk: Uint8Array) => void) => void } =>
  typeof value === "object" && value !== null && "on" in value && typeof value.on === "function";

type Waiter = { readonly method: string; readonly resolve: (message: Message) => void };

const settle = (waiting: Waiter[], message: unknown) => {
  if (!isMessage(message)) return;
  for (const waiter of waiting.filter((candidate) => candidate.method === message.method)) {
    waiting.splice(waiting.indexOf(waiter), 1);
    waiter.resolve(message);
  }
};

const tapped = (transport: Tappable, launch: Launch) => {
  const waiting: Waiter[] = [];
  const leaving: Waiter[] = [];
  let sent = 0;
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    sent += 1;
    settle(leaving, message);
    return send(message, options);
  };
  const start = transport.start.bind(transport);
  transport.start = () => {
    const handler = transport.onmessage?.bind(transport);
    transport.onmessage = (message, extra) => {
      settle(waiting, message);
      handler?.(message, extra);
    };
    return start();
  };
  if (hasOn(transport.stderr)) transport.stderr.on("data", (chunk) => launch.stderr?.(new TextDecoder().decode(chunk)));
  return {
    arrival: (method: string) => new Promise<Message>((resolve) => waiting.push({ method, resolve })),
    departure: (method: string) => new Promise<Message>((resolve) => leaving.push({ method, resolve })),
    inject: (message: Message) => send(message),
    sent: () => sent,
  };
};

export type Era = { readonly name: string; readonly connect: (launch: Launch) => Promise<Connected> };

const clientInfo = { name: "ownmcp-e2e", version: "1.0.0" };

const parameters = (launch: Launch) => ({ command: launch.command, args: [...(launch.args ?? stdioIn(launch.env))], env: launch.env, stderr: "pipe" as const, ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }) });

export const july: Era = {
  name: "@modelcontextprotocol/client 2.4.0 pinned to 2026-07-28",
  connect: async (launch) => {
    const transport = new StdioClientTransport(parameters(launch));
    const wire = tapped(transport, launch);
    const client = new Client(clientInfo, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(transport);
    return {
      listTools: () => client.listTools(),
      callTool: (tool, input) => client.callTool({ name: tool, arguments: input }),
      readResource: (uri) => client.readResource({ uri }),
      watchTools: async () => {
        await client.listen({ toolsListChanged: true });
      },
      arrival: wire.arrival,
      departure: wire.departure,
      inject: wire.inject,
      sent: wire.sent,
      close: () => client.close(),
    };
  },
};

const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": clientInfo,
  "io.modelcontextprotocol/clientCapabilities": {},
};

export const requestLines = (...requests: readonly (readonly [method: string, params?: Message])[]) =>
  requests.map(([method, params = {}], index) => `${JSON.stringify({ jsonrpc: "2.0", id: index + 1, method, params: { ...params, _meta: requestMeta } })}\n`).join("");

export const names = (listing: Listing) => listing.tools.map((tool) => tool.name).sort();
