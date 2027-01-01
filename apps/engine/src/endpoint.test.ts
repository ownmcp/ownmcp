import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigProvider, Effect, Exit } from "effect";
import { requestLines, scratch } from "../test/harness.ts";
import { stdioIn } from "../test/stdio-arguments.ts";
import { version } from "./version.ts";
import { endpointOn, loginRuntimeDirectory, profilesFileOn, runtimeEndpoint } from "./endpoint.ts";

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

type Program = readonly string[];

const program: Program = [process.execPath, entry];

const programFor = (runtime: string): Program => {
  const preload = path.join(scratch("reported-runtime"), "preload.ts");
  fs.writeFileSync(
    preload,
    `import { readFileSync } from "node:fs";
import { plugin } from "bun";
void plugin({
  name: "reported-runtime",
  setup: (build) => build.onLoad({ filter: /[/]linux[/]login\\.ts$/ }, ({ path }) => {
    const source = readFileSync(path, "utf8");
    const own = source.replace("export const loginRuntimePath =", "const reportedRuntimePath =");
    if (own === source) throw new Error(path + " no longer looks up the runtime directory by this name.");
    return { loader: "ts", contents: own + \`
export const loginRuntimePath = (...given: Parameters<typeof reportedRuntimePath>): Lookup => {
  const lookup = reportedRuntimePath(...given);
  return lookup.found && lookup.path === ${JSON.stringify(loginctl())} ? { found: true, path: ${JSON.stringify(runtime)} } : lookup;
};
\` };
  }),
});
`,
  );
  return [process.execPath, "--preload", preload, entry];
};

const run = async (args: readonly string[], env: Record<string, string>, input?: string, started: Program = program) => {
  const child = Bun.spawn([...started, ...args], { env, stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  children.push(child);
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout, stderr, exitCode };
};

test.skipIf(process.platform !== "win32")("the engine endpoint on Windows is the pipe with the identifier of the app and the security identifier of the user", async () => {
  const whoami = path.join(process.env["SystemRoot"] ?? "", "System32", "whoami.exe");
  const user = /S-1-[\d-]+/u.exec(Bun.spawnSync([whoami, "/user", "/fo", "csv", "/nh"]).stdout.toString())?.[0];
  expect(await Effect.runPromise(endpointOn.win32)).toEqual({ kind: "pipe", path: `\\\\.\\pipe\\dev.ownmcp.desktop-${user}`, owner: String(user) });
});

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

  test("brings a daemon with its own data and runtime variables, and a stdio shim and a command from stripped environments, to one live socket, and the data stays where the daemon put it", async () => {
    const data = scratch("rendezvous-data");
    const runtime = runtimeIn("/dev/shm");
    const own = programFor(runtime);
    const daemon = Bun.spawn([...own, "daemon"], {
      env: { PATH: process.env.PATH ?? "", HOME: scratch("rendezvous-home"), XDG_DATA_HOME: data, XDG_RUNTIME_DIR: "/nonexistent/daemon" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    children.push(daemon);
    const logged = daemon.stderr.pipeThrough(new TextDecoderStream()).getReader();
    let log = "";
    while (!log.includes("listening on ")) {
      const read = await logged.read();
      if (read.done) break;
      log += read.value;
    }
    const socket = path.join(runtime, "dev.ownmcp.desktop", "engine.sock");
    if (!log.includes(`listening on ${socket}`)) throw new Error(`The spawned daemon does not listen on ${socket}: ${log}`);
    const foreignBus = { DBUS_SYSTEM_BUS_ADDRESS: "unix:path=/nonexistent/system_bus_socket" };
    const doctor = await run(["doctor"], {}, undefined, own);
    const shim = await run(stdioIn({ XDG_DATA_HOME: data }), foreignBus, requestLines(["server/discover"], ["tools/call", { name: "ownmcp_status_show", arguments: {} }]), own);
    const group = await run(["cli", "client", "group", "--id", "default", "--desktopControl", "false", "--json"], { ...foreignBus, XDG_DATA_HOME: "/nonexistent/caller", XDG_RUNTIME_DIR: "/nonexistent/caller" }, undefined, own);
    expect({
      doctor: [doctor.exitCode, doctor.stdout.includes(`engine: answering, ${version}`), doctor.stdout.includes(socket)],
      shim: [shim.exitCode, shim.stdout.includes(JSON.stringify({ structuredContent: { version } }).slice(1, -1))],
      group: group.exitCode,
      stored: fs.existsSync(path.join(data, "dev.ownmcp.desktop", "profiles.json")),
    }).toEqual({ doctor: [0, true, false], shim: [0, true], group: 0, stored: true });
  });

  const slowLoginManager = async (delay: number, ...slow: readonly string[]) => {
    const listen = path.join(scratch("slow-login-manager"), "bus.sock");
    const bus = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "test", "slow-login-manager.ts"), listen, String(delay), ...slow], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    children.push(bus);
    await bus.stdout.getReader().read();
    return runtimeEndpoint(loginRuntimeDirectory(`unix:path=${listen}`));
  };

  test("waits for a login manager that answers each of its two requests after 2.5 s", async () => {
    const slow = await slowLoginManager(2_500, "GetUser", "RuntimePath");
    const started = performance.now();
    const found = await Effect.runPromise(slow);
    expect(performance.now() - started).toBeGreaterThanOrEqual(5_000);
    expect(await Effect.runPromise(endpointOn.linux)).toEqual(found);
  });

  test.each([
    ["the sign-in to the bus and the user", ["Hello", "GetUser"], /^GetUser\(\d+\) failed with /],
    ["the user and the runtime directory", ["GetUser", "RuntimePath"], /^reading the RuntimePath of user \d+ failed with /],
  ])("ends a lookup after 8 s in total when %s take 6 s each", async (_, slow, reason) => {
    expect(outcome(await Effect.runPromiseExit(await slowLoginManager(6_000, ...slow)))).toEqual([expect.objectContaining({ _tag: "EndpointUnavailable", reason: expect.stringMatching(reason) })]);
  });

  test("reports the login manager unavailable behind an unreachable system bus", async () => {
    expect(outcome(await Effect.runPromiseExit(runtimeEndpoint(loginRuntimeDirectory("unix:path=/nonexistent/system_bus_socket"))))).toEqual([
      expect.objectContaining({ _tag: "EndpointUnavailable", reason: expect.stringContaining("the system bus at unix:path=/nonexistent/system_bus_socket is unavailable") }),
    ]);
  });

  test("ends the stdio shim and the daemon with EndpointUnsafe on a private directory with mode 755, before the shim starts the desktop app", async () => {
    const runtime = runtimeIn("/dev/shm");
    const own = programFor(runtime);
    const directory = path.join(runtime, "dev.ownmcp.desktop");
    fs.mkdirSync(directory);
    fs.chmodSync(directory, 0o755);
    const shim = await run(["stdio"], { HOME: scratch("unsafe-home") }, requestLines(["server/discover"]), own);
    const daemon = await run(["daemon"], {}, undefined, own);
    expect({
      shim: [shim.exitCode, shim.stdout, shim.stderr.includes(`EndpointUnsafe: ${directory} has mode 755, not 700`), shim.stderr.includes("Starting OwnMCP.")],
      daemon: [daemon.exitCode, daemon.stderr.includes("EndpointUnsafe"), daemon.stderr.includes("listening")],
    }).toEqual({ shim: [5, "", true, false], daemon: [5, true, false] });
  });
});
