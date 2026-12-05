import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigProvider, Effect, Exit } from "effect";
import { scratch } from "../test/harness.ts";
import { endpointOn, profilesFileOn, runtimeEndpoint } from "./endpoint.ts";

const entry = path.join(import.meta.dir, "main.ts");

const children: Bun.Subprocess[] = [];
const removals: string[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await child.exited;
  }
  for (const directory of removals.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const linuxProfiles = (environment: Record<string, string>) => Effect.runPromise(Effect.provide(profilesFileOn.linux, ConfigProvider.layer(ConfigProvider.fromUnknown(environment))));

const absolute = path.join(os.tmpdir(), "ownmcp-data");

describe("the durable data on Linux", () => {
  test("lies under an absolute XDG_DATA_HOME", async () => {
    expect(await linuxProfiles({ XDG_DATA_HOME: absolute })).toBe(path.join(absolute, "dev.ownmcp.desktop", "profiles.json"));
  });

  test("lies under the home directory when XDG_DATA_HOME is relative or empty", async () => {
    const home = path.join(os.homedir(), ".local", "share", "dev.ownmcp.desktop", "profiles.json");
    expect([await linuxProfiles({ XDG_DATA_HOME: path.join("relative", "data") }), await linuxProfiles({ XDG_DATA_HOME: "" })]).toEqual([home, home]);
  });
});

const runtimeIn = (root: string, mode = 0o700) => {
  const directory = fs.mkdtempSync(path.join(root, "ownmcp-runtime-"));
  removals.push(directory);
  fs.chmodSync(directory, mode);
  return directory;
};

const resolved = (runtime: string) => Effect.runPromiseExit(runtimeEndpoint(Effect.succeed(runtime)));

const outcome = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? exit.cause.reasons.map((reason) => (reason._tag === "Fail" ? reason.error : reason)) : exit.value);

const loginctl = () => Bun.spawnSync(["loginctl", "show-user", String(process.getuid?.()), "--property", "RuntimePath", "--value"]).stdout.toString().trim();

const run = async (args: readonly string[], env: Record<string, string>) => {
  const child = Bun.spawn([process.execPath, entry, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout, stderr, exitCode };
};

const endpointLine = (stdout: string) => stdout.split("\n").find((line) => line.startsWith("endpoint: "));

describe.skipIf(process.platform !== "linux")("the engine endpoint on Linux", () => {
  test("lies in a private directory under the runtime directory that the login manager reports", async () => {
    const endpoint = await Effect.runPromise(endpointOn.linux);
    expect(endpoint).toEqual({
      kind: "socket",
      directory: path.join(loginctl(), "dev.ownmcp.desktop"),
      path: path.join(loginctl(), "dev.ownmcp.desktop", "engine.sock"),
      lock: path.join(loginctl(), "dev.ownmcp.desktop", "engine.lock"),
    });
  });

  test("accepts a runtime directory on a tmpfs with mode 700", async () => {
    const runtime = runtimeIn("/dev/shm");
    expect(outcome(await resolved(runtime))).toEqual(expect.objectContaining({ path: path.join(runtime, "dev.ownmcp.desktop", "engine.sock") }));
  });

  test("refuses a runtime directory with mode 755 and creates nothing in it", async () => {
    const runtime = runtimeIn("/dev/shm", 0o755);
    expect(outcome(await resolved(runtime))).toEqual([expect.objectContaining({ _tag: "EndpointUnsafe", path: runtime, reason: "has mode 755, not 700" })]);
    expect(fs.readdirSync(runtime)).toEqual([]);
  });

  test("refuses a runtime directory that is a symbolic link to a private directory", async () => {
    const target = runtimeIn("/dev/shm");
    const link = `${target}-link`;
    fs.symlinkSync(target, link);
    removals.push(link);
    expect(outcome(await resolved(link))).toEqual([expect.objectContaining({ _tag: "EndpointUnsafe", path: link, reason: "is not a directory" })]);
  });

  test("refuses a relative runtime directory", async () => {
    expect(outcome(await resolved(path.join("run", "user")))).toEqual([expect.objectContaining({ _tag: "EndpointUnsafe", reason: "is not an absolute path" })]);
  });

  test("refuses a private runtime directory outside a tmpfs", async () => {
    const runtime = runtimeIn("/var/tmp");
    expect(outcome(await resolved(runtime))).toEqual([expect.objectContaining({ _tag: "EndpointUnsafe", path: runtime, reason: expect.stringMatching(/^lies on a file system of type 0x[0-9a-f]+, not on a tmpfs$/) })]);
  });

  test("brings a daemon with its own data and runtime variables and a command from a stripped environment to one live socket, and the data stays where the daemon put it", async () => {
    const data = scratch("rendezvous-data");
    const daemon = Bun.spawn([process.execPath, entry, "daemon"], {
      env: { PATH: process.env.PATH ?? "", HOME: scratch("rendezvous-home"), XDG_DATA_HOME: data, XDG_RUNTIME_DIR: "/nonexistent/daemon" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    children.push(daemon);
    const stripped = {};
    let doctor = await run(["doctor"], stripped);
    for (const deadline = Date.now() + 10_000; doctor.exitCode !== 0 && Date.now() < deadline; await Bun.sleep(100)) doctor = await run(["doctor"], stripped);
    const group = await run(["cli", "client", "group", "--id", "default", "--desktopControl", "false", "--json"], { XDG_DATA_HOME: "/nonexistent/caller", XDG_RUNTIME_DIR: "/nonexistent/caller" });
    expect({
      doctor: [doctor.exitCode, endpointLine(doctor.stdout), doctor.stdout.includes("engine: answering")],
      group: group.exitCode,
      stored: fs.existsSync(path.join(data, "dev.ownmcp.desktop", "profiles.json")),
    }).toEqual({ doctor: [0, `endpoint: ${path.join(loginctl(), "dev.ownmcp.desktop", "engine.sock")}`, true], group: 0, stored: true });
  });

  test("ends the stdio shim and the daemon with EndpointUnavailable while the login manager is unreachable, before the shim starts the desktop app", async () => {
    const unreachable = { PATH: process.env.PATH ?? "", HOME: scratch("unreachable-home"), DBUS_SYSTEM_BUS_ADDRESS: "unix:path=/nonexistent/system_bus_socket" };
    const started = performance.now();
    const shim = await run(["stdio"], unreachable);
    const elapsed = performance.now() - started;
    const daemon = await run(["daemon"], unreachable);
    expect({
      shim: [shim.exitCode, shim.stderr.includes("EndpointUnavailable: the runtime directory of user"), shim.stderr.includes("starting the desktop app"), elapsed < 5_000],
      daemon: [daemon.exitCode, daemon.stderr.includes("EndpointUnavailable"), daemon.stderr.includes("listening")],
    }).toEqual({ shim: [7, true, false, true], daemon: [7, true, false] });
  });
});
