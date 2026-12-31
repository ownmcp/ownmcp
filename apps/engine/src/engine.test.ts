import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Runtime } from "effect";
import { repair } from "./repair.ts";
import { DesktopAppNotRunning, EndpointForeign, EndpointUnavailable, EndpointUnsafe, EngineAlreadyRunning, InputEnded, OutputUnread } from "./errors.ts";
import { desktopApp } from "./launch.ts";
import { dumpsOf } from "../test/dumps.ts";
import { lines } from "../test/engine-lines.ts";
import { childTarget, testEngine } from "../test/platform-engine.ts";
import { version } from "./version.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const home = async () => {
  const directory = await mkdtemp(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-home-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

const environment = (directory: string) => {
  const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined || key === "XDG_DATA_HOME" ? [] : [[key, value]])));
  return { ...inherited, HOME: directory };
};

const engine = async (args: readonly string[], env: Record<string, string>) => {
  const child = Bun.spawn([process.execPath, ...testEngine, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout, stderr, exitCode };
};

describe("the engine binary", () => {
  test.skipIf(process.platform !== "linux")("keeps its memory out of every core dump in the modes daemon and stdio, and leaves the hard limit", async () => {
    const env = environment(await home());
    const inMode = async (mode: string) => {
      const child = Bun.spawn(["/bin/sh", "-c", 'ulimit -S -c 2048 && exec "$0" "$@"', process.execPath, ...testEngine, mode], { env, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      cleanups.push(async () => {
        child.kill("SIGKILL");
        await child.exited;
      });
      for (const deadline = Date.now() + 20_000; dumpsOf(child.pid).filter !== 0 && Date.now() < deadline; ) await Bun.sleep(20);
      return dumpsOf(child.pid);
    };
    const daemon = await inMode("daemon");
    while ((await engine(["doctor"], env)).exitCode !== 0) await Bun.sleep(100);
    const { hard } = dumpsOf("self");
    expect({ daemon, stdio: await inMode("stdio") }).toEqual({ daemon: { soft: "0", hard, filter: 0 }, stdio: { soft: "0", hard, filter: 0 } });
  });

  test("keeps running while its command waits for nothing but the end of the process", async () => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "test", "waiting-command.ts")], { env: environment(await home()), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await child.exited;
    });
    expect(await lines(child.stdout)()).toBe("waiting");
    expect(await Promise.race([child.exited, Bun.sleep(1_000).then(() => "running")])).toBe("running");
  });

  test("leaves exit code 2 and the usage on stderr for an unknown mode", async () => {
    const seen = await engine(["unknown"], environment(await home()));
    expect({ exitCode: seen.exitCode, stdout: seen.stdout, usage: seen.stderr.includes("USAGE\n  ownmcp-engine <subcommand>") }).toEqual({ exitCode: 2, stdout: "", usage: true });
  });

  test("leaves exit code 3 in the mode stdio with no desktop app beside it, and says on stderr alone that it starts the app, without the path of the desktop app", async () => {
    const seen = await engine(["stdio"], environment(await home()));
    expect({ exitCode: seen.exitCode, stdout: seen.stdout, said: seen.stderr.startsWith("Starting OwnMCP. Takes up to 25 seconds.\n"), path: seen.stderr.includes(desktopApp(process.execPath)) }).toEqual({
      exitCode: 3,
      stdout: "",
      said: true,
      path: false,
    });
  });

  test("leaves exit code 3 in the mode cli with no desktop app beside it, and says on stderr that it starts the app and how long that can take", async () => {
    const seen = await engine(["cli", "status", "show"], environment(await home()));
    expect({ exitCode: seen.exitCode, said: seen.stderr.startsWith("Starting OwnMCP. Takes up to 30 seconds.\n") }).toEqual({ exitCode: 3, said: true });
  });

  test("writes no byte to stdout for a flag under the mode stdio, and refuses every flag but --help and --version with exit code 2", async () => {
    const env = environment(await home());
    const flags = [["--help"], ["--version"], ["--wizard"], ["--completions", "bash"], ["--log-level", "debug"]];
    const seen = await Promise.all(flags.map(async (flag) => [flag.join(" "), await engine(["stdio", ...flag], env)] as const));
    expect(Object.fromEntries(seen.map(([flag, run]) => [flag, { exitCode: run.exitCode, stdout: run.stdout.length, stderr: run.stderr.length > 0 }]))).toEqual({
      "--help": { exitCode: 0, stdout: 0, stderr: true },
      "--version": { exitCode: 0, stdout: 0, stderr: true },
      "--wizard": { exitCode: 2, stdout: 0, stderr: true },
      "--completions bash": { exitCode: 2, stdout: 0, stderr: true },
      "--log-level debug": { exitCode: 2, stdout: 0, stderr: true },
    });
  });

  test("prints the version on stdout for --version at the root and under the modes daemon and doctor", async () => {
    const env = environment(await home());
    const seen = await Promise.all([[], ["daemon"], ["doctor"]].map((mode) => engine([...mode, "--version"], env)));
    expect(seen.map((run) => ({ exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr }))).toEqual(seen.map(() => ({ exitCode: 0, stdout: `ownmcp-engine v${version}\n`, stderr: "" })));
  });

  test.skipIf(process.platform === "win32")("leaves exit code 1 in the mode doctor on an unsafe endpoint, prints the first repair without the endpoint path, and points to doctor --help on stderr", async () => {
    const env = environment(await home());
    const before = (await engine(["doctor"], env)).stdout;
    if (!before.includes("engine: not answering")) throw new Error(`doctor found no free endpoint: ${before}`);
    const socket = childTarget(env["HOME"] ?? "").path;
    fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
    fs.rmSync(socket, { force: true });
    fs.writeFileSync(socket, "", { mode: 0o600, flag: "wx" });
    const seen = await engine(["doctor"], env).finally(() => fs.rmSync(socket));
    expect({ exitCode: seen.exitCode, stdout: seen.stdout.split("\n").filter((line) => line !== ""), stderr: seen.stderr }).toEqual({
      exitCode: 1,
      stdout: [`version: ${version}`, "engine: refused, EndpointUnsafe", `next: ${repair.refused}`],
      stderr: "Run ownmcp-engine doctor --help for the first repair of each state.\n",
    });
  });

  const support = (engine: string, engineVersion: string | null) =>
    `${JSON.stringify({ format: "ownmcp-support@1", doctor_version: version, engine, engine_version: engineVersion, managed_registration: "unknown", provider_session: "unknown", store: "unknown", relay_link: engine === "answering" ? "not_configured" : "unknown" })}\n`;

  test("prints one ownmcp-support@1 line within 512 bytes and empty stderr for doctor --json, with exit 1 while no engine answers and exit 0 with the release of an answering engine", async () => {
    const env = environment(await home());
    const before = await engine(["doctor", "--json"], env);
    const daemon = Bun.spawn([process.execPath, ...testEngine, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    cleanups.push(async () => {
      daemon.kill("SIGTERM");
      await daemon.exited;
    });
    const logged = daemon.stderr.pipeThrough(new TextDecoderStream()).getReader();
    for (let log = ""; !log.includes("listening on "); ) {
      const read = await logged.read();
      if (read.done) throw new Error(`The spawned daemon ended before it listened: ${log}`);
      log += read.value;
    }
    const after = await engine(["doctor", "--json"], env);
    expect([before, after].map((run) => ({ exitCode: run.exitCode, stdout: run.stdout, bytes: Buffer.byteLength(run.stdout) <= 512, stderr: run.stderr }))).toEqual([
      { exitCode: 1, stdout: support("not_answering", null), bytes: true, stderr: "" },
      { exitCode: 0, stdout: support("answering", version), bytes: true, stderr: "" },
    ]);
  });

  test("prints the release and the first repair of each state on stdout for doctor --help, with exit 0", async () => {
    const seen = await engine(["doctor", "--help"], environment(await home()));
    expect({ exitCode: seen.exitCode, release: seen.stdout.includes(`ownmcp-engine ${version} reports`), repairs: Object.values(repair).every((text) => seen.stdout.includes(text)), stderr: seen.stderr }).toEqual({
      exitCode: 0,
      release: true,
      repairs: true,
      stderr: "",
    });
  });

  test("keeps the exit code of each endpoint error", () => {
    const errors = [
      new DesktopAppNotRunning(),
      new InputEnded(),
      new EngineAlreadyRunning({ endpoint: "e" }),
      new EndpointUnsafe({ path: "p", reason: "r" }),
      new EndpointForeign({ endpoint: "e" }),
      new EndpointUnavailable({ endpoint: "e", reason: "r" }),
      new OutputUnread(),
    ];
    expect(Object.fromEntries(errors.map((error) => [error._tag, Runtime.getErrorExitCode(error)]))).toEqual({
      DesktopAppNotRunning: 3,
      InputEnded: 3,
      EngineAlreadyRunning: 4,
      EndpointUnsafe: 5,
      EndpointForeign: 6,
      EndpointUnavailable: 7,
      OutputUnread: 1,
    });
  });
});
