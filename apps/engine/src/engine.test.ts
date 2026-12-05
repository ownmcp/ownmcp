import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Runtime } from "effect";
import { DesktopAppNotRunning, EndpointForeign, EndpointUnavailable, EndpointUnsafe, EngineAlreadyRunning, OutputUnread } from "./errors.ts";
import { desktopApp } from "./launch.ts";
import { version } from "./version.ts";

const main = path.join(import.meta.dir, "main.ts");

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
  return process.platform === "win32" ? inherited : { ...inherited, HOME: directory };
};

const engine = async (args: readonly string[], env: Record<string, string>) => {
  const child = Bun.spawn([process.execPath, main, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout, stderr, exitCode };
};

const logLine = /level=[A-Z]+ fiber=#\d+ message=/;

describe("the engine binary", () => {
  test("leaves exit code 2 and the usage on stderr for an unknown mode", async () => {
    const seen = await engine(["unknown"], environment(await home()));
    expect({ exitCode: seen.exitCode, stdout: seen.stdout, usage: seen.stderr.includes("USAGE\n  ownmcp-engine <subcommand>") }).toEqual({ exitCode: 2, stdout: "", usage: true });
  });

  test("leaves exit code 3 in the mode stdio with no desktop app beside it, and writes its log lines to stderr alone, without the path of the desktop app", async () => {
    const seen = await engine(["stdio"], environment(await home()));
    expect({ exitCode: seen.exitCode, stdout: seen.stdout, logged: logLine.test(seen.stderr) && seen.stderr.includes("starting the desktop app"), path: seen.stderr.includes(desktopApp(process.execPath)) }).toEqual({
      exitCode: 3,
      stdout: "",
      logged: true,
      path: false,
    });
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

  test.skipIf(process.platform === "win32")("leaves exit code 1 in the mode doctor on an unsafe endpoint, and writes its log lines to stderr alone", async () => {
    const env = environment(await home());
    const before = (await engine(["doctor"], env)).stdout;
    const socket = before.match(/^endpoint: (.+)$/m)?.[1];
    if (socket === undefined || !before.includes("engine: not answering")) throw new Error(`doctor found no free endpoint: ${before}`);
    fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
    fs.rmSync(socket, { force: true });
    fs.writeFileSync(socket, "", { mode: 0o600, flag: "wx" });
    const seen = await engine(["doctor"], env).finally(() => fs.rmSync(socket));
    expect({ exitCode: seen.exitCode, stdout: seen.stdout.split("\n").filter((line) => line !== ""), logged: logLine.test(seen.stderr) && seen.stderr.includes("EndpointUnsafe") }).toEqual({
      exitCode: 1,
      stdout: [`version: ${version}`, `endpoint: ${socket}`, "engine: refused, EndpointUnsafe"],
      logged: true,
    });
  });

  test("keeps the exit code of each endpoint error", () => {
    const errors = [
      new DesktopAppNotRunning(),
      new EngineAlreadyRunning({ endpoint: "e" }),
      new EndpointUnsafe({ path: "p", reason: "r" }),
      new EndpointForeign({ endpoint: "e" }),
      new EndpointUnavailable({ endpoint: "e", reason: "r" }),
      new OutputUnread(),
    ];
    expect(Object.fromEntries(errors.map((error) => [error._tag, Runtime.getErrorExitCode(error)]))).toEqual({
      DesktopAppNotRunning: 3,
      EngineAlreadyRunning: 4,
      EndpointUnsafe: 5,
      EndpointForeign: 6,
      EndpointUnavailable: 7,
      OutputUnread: 1,
    });
  });
});
