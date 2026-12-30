import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "../build.ts";
import { desktopApp } from "../src/launch.ts";
import { version } from "../src/version.ts";
import { dumpsOf } from "./dumps.ts";
import {
  answering,
  buildEngine,
  engineEndpoint,
  type Environment,
  type Era,
  isolatedEnvironment,
  july,
  onFinish,
  open,
  requestLines,
  run,
  row,
  scratch,
  script,
  startDaemon,
  stopPid,
  tracked,
  until,
  verdict,
  within,
} from "./harness.ts";
import { listsNoSite } from "./no-sites.ts";
import { stdioIn } from "./stdio-arguments.ts";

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
  const shellRecords = path.join(bundle, "shells");
  const listed = (directory: string) => (fs.existsSync(directory) ? fs.readdirSync(directory) : []);

  const stopStartedDaemons = async (env: Environment) => {
    const pids: number[] = [];
    await until(
      async () => {
        for (const directory of [records, shellRecords]) {
          for (const record of listed(directory)) {
            pids.push(tracked(Number(record)));
            fs.rmSync(path.join(directory, record));
          }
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
      const listed = (await client.listTools()).tools.find((tool) => tool.name === "ownmcp_status_show");
      const result = await client.callTool("ownmcp_status_show", {});
      return { annotations: listed?.annotations, structuredContent: result.structuredContent };
    } finally {
      await client.close();
    }
  };

  const expected = JSON.stringify({ annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }, structuredContent: { version } });

  const era = july;
  await row(`${era.name} lists ownmcp_status_show and receives the engine version from a running daemon`, async () => {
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

  const running = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  await row("the stdio shim starts the stand-in shell with --background and --by-assistant in the home folder of the user, and with the core dumps of its own caller on Linux", async () => {
    const env = isolatedEnvironment();
    onFinish(() => stopStartedDaemons(env));
    const shim = await run([bundledEngine, ...stdioIn(env)], { env, stdin: requestLines(["server/discover"]), closesInputAfter: '"id":1', timeoutMs: 15_000 });
    const seen = listed(shellRecords).map((record) => fs.readFileSync(path.join(shellRecords, record), "utf8"));
    await stopStartedDaemons(env);
    const args = ["--background", "--by-assistant", ...(process.platform === "win32" ? ["--through-explorer"] : [])];
    const expectedStart = JSON.stringify({ args, cwd: fs.realpathSync.native(process.platform === "win32" ? os.homedir() : (env["HOME"] ?? "")), ...(process.platform === "linux" ? { dumps: dumpsOf("self") } : {}) });
    return verdict(shim.exitCode === 0 && seen.length === 1 && seen[0] === expectedStart, `shim exit ${shim.exitCode}, started ${JSON.stringify(seen)}, expected ${expectedStart}`);
  });

  await row("the stand-in shell that the stdio shim started still runs after the shim exited", async () => {
    const env = isolatedEnvironment();
    onFinish(() => stopStartedDaemons(env));
    const before = new Set(listed(shellRecords));
    const shim = await run([bundledEngine, ...stdioIn(env)], { env, stdin: requestLines(["server/discover"], ["tools/call", { name: "ownmcp_status_show", arguments: {} }]), closesInputAfter: '"id":2', timeoutMs: 15_000 });
    const shells = listed(shellRecords).filter((record) => !before.has(record)).map(Number);
    const afterExit = shells.filter(running);
    await stopStartedDaemons(env);
    return verdict(
      shim.exitCode === 0 && shells.length === 1 && afterExit.length === 1,
      `shim exit ${shim.exitCode} after ${shim.ms} ms, shells started ${JSON.stringify(shells)}, running after the shim exited ${JSON.stringify(afterExit)}`,
    );
  });

  const withoutAnswer = async (ms: number) => {
    const env = { ...isolatedEnvironment(), OWNMCP_STAND_IN_SILENT: "1" };
    onFinish(() => stopStartedDaemons(env));
    const shim = Bun.spawn([bundledEngine, ...stdioIn(env)], { env, stdin: "pipe", stdout: "ignore", stderr: "pipe" });
    tracked(shim.pid);
    let said = "";
    void (async () => {
      for await (const part of shim.stderr.pipeThrough(new TextDecoderStream())) said += part;
    })();
    void shim.stdin.write(requestLines(["server/discover"]));
    void shim.stdin.flush();
    await Bun.sleep(ms);
    return { env, shim, waited: shim.exitCode === null, said: () => said };
  };

  await row("the stdio shim ends at once with exit 3 and its reason on stderr when its input ends 3 s after its start while no engine answers, and the stand-in shell runs on", async () => {
    const { env, shim, waited, said } = await withoutAnswer(3_000);
    const closed = performance.now();
    void shim.stdin.end();
    const exitCode = await within(shim.exited, 10_000, "The end of the stdio shim");
    const ms = Math.round(performance.now() - closed);
    const shells = listed(shellRecords).map(Number).filter(running);
    await stopStartedDaemons(env);
    return verdict(waited && ms < 1_000 && exitCode === 3 && said().includes("InputEnded: The input ended before OwnMCP answered.") && shells.length === 1, `waiting after 3 s ${waited}, exit ${exitCode} ${ms} ms after the end of its input, stderr ${JSON.stringify(said())}, ${shells.length} stand-in shells running`);
  });

  await row("the stdio shim says only its first line in the 11 s that no engine answers", async () => {
    const { env, shim, waited, said } = await withoutAnswer(11_000);
    const line = said();
    void shim.stdin.end();
    await within(shim.exited, 10_000, "The end of the stdio shim");
    await stopStartedDaemons(env);
    return verdict(waited && line === "Starting OwnMCP. Takes up to 25 seconds.\n", `waiting after 11 s ${waited}, stderr ${JSON.stringify(line)}`);
  });

  await row("a client that writes server/discover and one tools/call, then ends its input, reads the call's result", async () => {
    const env = isolatedEnvironment();
    const daemon = await startDaemon(engine, env);
    const shim = await run([engine, ...stdioIn(env)], { env, stdin: requestLines(["server/discover"], ["tools/call", { name: "ownmcp_status_show", arguments: {} }]), timeoutMs: 10_000 });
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

  await row("the engine lists no site, also with recipes beside it and in its data directory", () => listsNoSite(engine));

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

  const inodeOf = async (env: Environment) => (process.platform === "win32" ? undefined : fs.lstatSync(await engineEndpoint(env), { throwIfNoEntry: false })?.ino);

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

  await row("the stdio shim exits non-zero within 26 s with DesktopAppNotRunning on stderr while the stand-in shell is renamed", async () => {
    const renamed = `${shell}.renamed`;
    fs.renameSync(shell, renamed);
    try {
      const env = isolatedEnvironment();
      const shim = await run([bundledEngine, ...stdioIn(env)], { env, stdin: "", timeoutMs: 30_000 });
      const stderr = shim.stderr.trim();
      const client = await within(
        july.connect({ command: bundledEngine, env }).then(
          (connected) => connected.close().then(() => "connected"),
          (error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
        26_000,
        "The client's connection attempt",
      );
      return verdict(
        shim.exitCode !== 0 && shim.ms < 26_000 && stderr.includes("DesktopAppNotRunning") && client.startsWith("failed"),
        `exit ${shim.exitCode} after ${shim.ms} ms, stderr "${stderr}", client ${client}`,
      );
    } finally {
      fs.renameSync(renamed, shell);
    }
  });

  await row("the stdio shim starts the installed desktop app", async () => open("the desktop app is not built yet, and a stand-in shell takes its place in the rows above"));
});
