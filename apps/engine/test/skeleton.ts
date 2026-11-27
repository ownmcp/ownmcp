import fs from "node:fs";
import path from "node:path";
import { build } from "../build.ts";
import { desktopApp } from "../src/launch.ts";
import { version } from "../src/version.ts";
import {
  answering,
  buildEngine,
  engineEndpoint,
  type Environment,
  type Era,
  isolatedEnvironment,
  negotiatingJulyEra,
  onFinish,
  open,
  run,
  row,
  scratch,
  script,
  sessionEra,
  startDaemon,
  stopPid,
  tracked,
  until,
  verdict,
  within,
} from "./harness.ts";

await script(async () => {
  const work = scratch("skeleton");
  const engine = await buildEngine(work);
  const bundle = path.join(work, process.platform === "darwin" ? path.join("OwnMCP.app", "Contents", "MacOS") : "bundle");
  fs.mkdirSync(bundle, { recursive: true });
  const bundledEngine = path.join(bundle, path.basename(engine));
  fs.copyFileSync(engine, bundledEngine);
  const shell = desktopApp(bundledEngine);
  await build(path.join(import.meta.dir, "stand-in-shell.ts"), shell);
  const records = path.join(bundle, "started");

  const stopStartedDaemons = async (env: Environment) => {
    const pids: number[] = [];
    await until(
      async () => {
        for (const record of fs.existsSync(records) ? fs.readdirSync(records) : []) {
          pids.push(tracked(Number(record)));
          fs.rmSync(path.join(records, record));
        }
        for (const pid of pids) await stopPid(pid);
        return !(await answering(bundledEngine, env));
      },
      10_000,
      "The stop of every daemon the stand-in shell started",
    );
  };

  const status = async (era: Era, command: string, env: Environment) => {
    const client = await era.connect({ command, env });
    try {
      const listed = (await client.listTools()).tools.find((tool) => tool.name === "ownmcp_status");
      const result = await client.callTool("ownmcp_status", {});
      return { annotations: listed?.annotations, structuredContent: result.structuredContent };
    } finally {
      await client.close();
    }
  };

  const expected = JSON.stringify({ annotations: { readOnlyHint: true }, structuredContent: { version } });

  for (const era of [sessionEra, negotiatingJulyEra]) {
    await row(`${era.name} lists ownmcp_status and receives the engine version from a running daemon`, async () => {
      const env = isolatedEnvironment();
      const daemon = await startDaemon(engine, env);
      const seen = JSON.stringify(await within(status(era, engine, env), 10_000, "The status call"));
      await daemon.stop();
      return verdict(seen === expected, seen);
    });

    await row(`${era.name} receives the engine version within 10 s while no daemon runs and the stand-in shell starts one`, async () => {
      const env = isolatedEnvironment();
      onFinish(() => stopStartedDaemons(env));
      const started = performance.now();
      const seen = JSON.stringify(await within(status(era, bundledEngine, env), 10_000, "The status call"));
      const ms = Math.round(performance.now() - started);
      await stopStartedDaemons(env);
      return verdict(seen === expected, `${seen} after ${ms} ms`);
    });
  }

  await row("a client that writes initialize, the initialized notification and one tools/call, then ends its input, reads the call's result", async () => {
    const env = isolatedEnvironment();
    const daemon = await startDaemon(engine, env);
    const frames = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ownmcp-e2e", version: "1.0.0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ownmcp_status", arguments: {} } },
    ];
    const shim = await run([engine, "stdio"], { env, stdin: frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""), timeoutMs: 10_000 });
    await daemon.stop();
    const answer = shim.stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line))
      .find((message) => typeof message === "object" && message !== null && "id" in message && message.id === 2);
    return verdict(
      shim.exitCode === 0 && JSON.stringify(answer).includes(JSON.stringify({ structuredContent: { version } }).slice(1, -1)),
      `exit ${shim.exitCode} after ${shim.ms} ms, answer ${JSON.stringify(answer)}`,
    );
  });

  const daemonProcess = (env: Environment) => {
    const child = Bun.spawn([engine, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    tracked(child.pid);
    const listening = (async () => {
      const decoder = new TextDecoder();
      let text = "";
      for await (const chunk of child.stderr) {
        text += decoder.decode(chunk, { stream: true });
        if (text.includes("listening on")) return true;
      }
      return false;
    })();
    return { child, listening };
  };

  const inodeOf = async (env: Environment) => (process.platform === "win32" ? undefined : fs.lstatSync(await engineEndpoint(engine, env), { throwIfNoEntry: false })?.ino);

  const firstListening = (pair: readonly ReturnType<typeof daemonProcess>[]) =>
    new Promise<ReturnType<typeof daemonProcess> | undefined>((resolve) => {
      let pending = pair.length;
      for (const daemon of pair) {
        void daemon.listening.then((listened) => {
          pending -= 1;
          if (listened) resolve(daemon);
          else if (pending === 0) resolve(undefined);
        });
      }
    });

  const staleEngine = async (env: Environment) => {
    const { child, listening } = daemonProcess(env);
    if (!(await within(listening, 10_000, "The stale engine's start"))) throw new Error("The stale engine did not listen.");
    child.kill("SIGKILL");
    await child.exited;
  };

  const attempts = 10;
  await row(`two daemons started at the same moment on one endpoint with the socket of a killed engine: one listens, one exits 4 and leaves the socket, ${attempts} times`, async () => {
    const seen: string[] = [];
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const env = isolatedEnvironment();
      if (process.platform !== "win32") await staleEngine(env);
      const pair = [daemonProcess(env), daemonProcess(env)];
      const first = await within(firstListening(pair), 10_000, "The first daemon's start");
      const heldInode = await inodeOf(env);
      const other = pair.find((daemon) => daemon !== first);
      const otherExit = other === undefined ? undefined : await within(other.child.exited, 5_000, "The exit of the second daemon");
      const answered = await answering(engine, env);
      const sameInode = (await inodeOf(env)) === heldInode;
      for (const daemon of pair) await stopPid(daemon.child.pid);
      seen.push(`${first === undefined ? "none listened" : "one listened"}, other exit ${otherExit}, answering ${answered}, same socket ${sameInode}`);
    }
    const expectedAttempt = "one listened, other exit 4, answering true, same socket true";
    const counted = [...new Set(seen)].map((attempt) => `${seen.filter((entry) => entry === attempt).length} times ${attempt}`);
    return verdict(
      seen.every((attempt) => attempt === expectedAttempt),
      counted.join("; "),
    );
  });

  await row("the stdio shim exits non-zero within 11 s with DesktopAppNotRunning on stderr while the stand-in shell is renamed", async () => {
    const renamed = `${shell}.renamed`;
    fs.renameSync(shell, renamed);
    try {
      const env = isolatedEnvironment();
      const shim = await run([bundledEngine, "stdio"], { env, stdin: "", timeoutMs: 15_000 });
      const stderr = shim.stderr.trim();
      const client = await within(
        sessionEra.connect({ command: bundledEngine, env }).then(
          (connected) => connected.close().then(() => "connected"),
          (error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
        11_000,
        "The client's connection attempt",
      );
      return verdict(
        shim.exitCode !== 0 && shim.ms < 11_000 && stderr.includes("DesktopAppNotRunning") && client.startsWith("failed"),
        `exit ${shim.exitCode} after ${shim.ms} ms, stderr "${stderr}", client ${client}`,
      );
    } finally {
      fs.renameSync(renamed, shell);
    }
  });

  await row("the stdio shim starts the installed desktop app", async () => open("the desktop app is not built yet, and a stand-in shell takes its place in the rows above"));
});
