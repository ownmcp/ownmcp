import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build, buildLaunchers, executable } from "../build.ts";
import { desktopApp } from "../src/launch.ts";
import { version } from "../src/version.ts";
import { buildEngine, type Environment, isolatedEnvironment, onFinish, open, requestLines, row, run, scratch, script, stopPid, tracked, until, verdict } from "./harness.ts";
import { long, type Target, targets } from "./installed-targets.ts";

type Layout = {
  readonly label: string;
  readonly command: string;
  readonly stdio: string;
  readonly engine: string;
  readonly shell: string;
  readonly shells: () => Promise<number>;
  readonly stop: () => Promise<void>;
  readonly move: (from: string, to: string) => Promise<void>;
};

type Ran = Awaited<ReturnType<typeof run>>;

const window = 11_000;

const runtimes = ["bun", "node", "deno"].map(executable);

const withoutRuntimes = (env: Environment): Environment => {
  const entries = (env["PATH"] ?? "").split(path.delimiter).filter((entry) => entry !== "" && !runtimes.some((runtime) => fs.existsSync(path.join(entry, runtime))));
  return { ...env, PATH: entries.join(path.delimiter) };
};

const withoutDisplay = (env: Environment): Environment => Object.fromEntries(Object.entries(env).filter(([key]) => key !== "DISPLAY" && key !== "WAYLAND_DISPLAY"));

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const shown = (ran: Ran) => `exit ${ran.exitCode} after ${ran.ms} ms, stdout ${JSON.stringify(ran.stdout.trim().slice(-400))}, stderr ${JSON.stringify(ran.stderr.trim().slice(-400))}`;

const answerTo = (stdout: string, id: number) =>
  stdout
    .split("\n")
    .flatMap((line) => (line === "" ? [] : [parsed(line)]))
    .find((message) => typeof message === "object" && message !== null && "id" in message && message.id === id);

const errorTag = (stdout: string) => {
  const seen = parsed(stdout.trim());
  return typeof seen === "object" && seen !== null && "error" in seen && typeof seen.error === "object" && seen.error !== null && "_tag" in seen.error ? seen.error._tag : undefined;
};

const statusCall = requestLines(["server/discover"], ["tools/call", { name: "ownmcp_status_show", arguments: {} }]);

const unrelated = (label: string) => {
  const directory = path.join(scratch(label), "an unrelated project");
  fs.mkdirSync(directory);
  return directory;
};

const reportedBy = (layout: Layout) => JSON.stringify({ version, command: fs.realpathSync.native(layout.command) });

const relocatedFixture = async (): Promise<Layout> => {
  const root = path.join(scratch("installed-command"), "Own MCP relocated");
  const bundle = process.platform === "darwin" ? path.join(root, "OwnMCP.app", "Contents", "MacOS") : root;
  fs.mkdirSync(bundle, { recursive: true });
  const engine = await buildEngine(bundle);
  const [command = "", stdio = ""] = await buildLaunchers(bundle);
  const shell = desktopApp(engine);
  await build(path.join(import.meta.dir, "stand-in-shell.ts"), shell);
  const records = (kind: string) => {
    const directory = path.join(bundle, kind);
    return fs.existsSync(directory) ? fs.readdirSync(directory).map((record) => path.join(directory, record)) : [];
  };
  return {
    label: "the relocated fixture",
    command,
    stdio,
    engine,
    shell,
    shells: async () => records("shells").length,
    stop: async () => {
      const pids = [...records("shells"), ...records("started")].map((record) => {
        fs.rmSync(record);
        return tracked(Number(path.basename(record)));
      });
      for (const pid of pids) await stopPid(pid);
    },
    move: async (from, to) => fs.renameSync(from, to),
  };
};

const processCount = async (file: string) => {
  const name = path.basename(file);
  const found = process.platform === "win32" ? await run(["tasklist.exe", "/FI", `IMAGENAME eq ${name}`, "/FO", "CSV", "/NH"]) : await run(["pgrep", "-x", name]);
  return found.stdout.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("INFO:")).length;
};

const endAll = async (file: string) => {
  const name = path.basename(file);
  await (process.platform === "win32" ? run(["taskkill.exe", "/F", "/T", "/IM", name]) : run(["pkill", "-KILL", "-x", name]));
  await until(async () => (await processCount(file)) === 0, 15_000, `The end of every ${name}`);
};

const installedLayout = (target: Target, label: string, root?: string): Layout => {
  const moved = (file: string) => (root === undefined ? file : path.join(root, path.relative(path.dirname(path.dirname(path.dirname(target.engine))), file)));
  const engine = moved(target.engine);
  return {
    label,
    command: moved(target.command),
    stdio: moved(target.stdio),
    engine,
    shell: moved(target.shell),
    shells: () => processCount(target.shell),
    stop: async () => {
      await endAll(target.shell);
      await endAll(target.engine);
    },
    move: async (from, to) => {
      if (process.platform !== "linux") return fs.renameSync(from, to);
      const ran = await run(["sudo", "mv", from, to]);
      if (ran.exitCode !== 0) throw new Error(`The move of ${from} failed: ${shown(ran)}`);
    },
  };
};

const commandRows = async (layout: Layout, env: Environment) => {
  const name = (text: string) => `${layout.label}: ${text}`;
  await layout.stop();
  const status = await run([layout.command, "status", "show", "--json"], { env, cwd: unrelated("status"), timeoutMs: 30_000 });
  const shells = await layout.shells();
  await row(name("status show through the command from an unrelated directory starts the desktop app once and reports the version and the command's resolved path"), async () =>
    verdict(status.exitCode === 0 && status.ms < window && shells === 1 && status.stdout.trim() === reportedBy(layout), `${shown(status)}, ${shells} desktop apps, expected ${reportedBy(layout)}`),
  );

  await row(name("the reported path answers a noun and verb from another unrelated directory while the desktop app runs, and no second desktop app starts"), async () => {
    const seen = parsed(status.stdout.trim());
    const command = typeof seen === "object" && seen !== null && "command" in seen && typeof seen.command === "string" ? seen.command : "";
    const ran = await run([command, "schema", "--json"], { env, cwd: unrelated("reported"), timeoutMs: 30_000 });
    const after = await layout.shells();
    return verdict(ran.exitCode === 0 && JSON.stringify(parsed(ran.stdout.trim())).includes('"status show"') && after === 1, `${shown(ran)}, ${after} desktop apps`);
  });

  for (const argument of ["", "two words", "ünï 名前 🙂"]) {
    await row(name(`the argument ${JSON.stringify(argument)} reaches the engine unchanged through the command`), async () => {
      const ran = await run([layout.command, "schema", "--action", argument, "--json"], { env, cwd: unrelated("argument"), timeoutMs: 30_000 });
      const direct = await run([layout.engine, "cli", "schema", "--action", argument, "--json"], { env, timeoutMs: 30_000 });
      return verdict(ran.exitCode === 1 && ran.stdout === direct.stdout && ran.stdout.includes(JSON.stringify({ origin: "caller", text: argument })), `command ${shown(ran)}, engine ${shown(direct)}`);
    });
  }

  await row(name("an unknown noun exits with the engine's usage status and an empty stdout"), async () => {
    const ran = await run([layout.command, "no-such-noun"], { env, timeoutMs: 30_000 });
    const direct = await run([layout.engine, "cli", "no-such-noun"], { env, timeoutMs: 30_000 });
    return verdict(ran.exitCode === 2 && direct.exitCode === 2 && ran.stdout === "" && ran.stderr === direct.stderr, `command ${shown(ran)}, engine ${shown(direct)}`);
  });

  await row(name("the stdio entry answers ownmcp_status_show with the version and the command's resolved path"), async () => {
    const ran = await run([layout.stdio], { env, cwd: unrelated("stdio"), stdin: statusCall, timeoutMs: 30_000 });
    const answer = JSON.stringify(answerTo(ran.stdout, 2));
    return verdict(ran.exitCode === 0 && answer.includes(`"structuredContent":${reportedBy(layout)}`), `${shown(ran)}, answer ${answer}`);
  });
};

const environmentRows = async (layout: Layout, env: Environment) => {
  const name = (text: string) => `${layout.label}: ${text}`;
  const work = unrelated("preload");
  const marker = path.join(work, "preloaded");
  const preload = path.join(work, "pre.ts");
  fs.writeFileSync(preload, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  const planted = { ...env, BUN_BE_BUN: "1", BUN_OPTIONS: `--preload ${JSON.stringify(preload)}` };

  await row(name("the command removes BUN_BE_BUN and BUN_OPTIONS before the engine starts"), async () => {
    fs.rmSync(marker, { force: true });
    const ran = await run([layout.command, "--version"], { env: planted, cwd: work, timeoutMs: 30_000 });
    return verdict(ran.exitCode === 0 && ran.stdout.includes(version) && !fs.existsSync(marker), `${shown(ran)}, preload ran ${fs.existsSync(marker)}`);
  });

  await row(name("the stdio entry removes BUN_BE_BUN and BUN_OPTIONS before the engine starts"), async () => {
    fs.rmSync(marker, { force: true });
    const ran = await run([layout.stdio], { env: planted, cwd: work, stdin: statusCall, timeoutMs: 30_000 });
    return verdict(ran.exitCode === 0 && answerTo(ran.stdout, 2) !== undefined && !fs.existsSync(marker), `${shown(ran)}, preload ran ${fs.existsSync(marker)}`);
  });

  await row(name("the engine run directly with BUN_BE_BUN=1 acts as the Bun command line, as SECURITY.md discloses"), async () => {
    const ran = await run([layout.engine, "--version"], { env: planted, cwd: work, timeoutMs: 30_000 });
    return verdict(ran.stdout.trim() === Bun.version, `${shown(ran)}, Bun ${Bun.version}`);
  });

  if (process.platform === "win32") return;
  await row(name("a symbolic link to the command runs it and status show still reports the resolved path"), async () => {
    const link = path.join(unrelated("linked"), "ownmcp");
    fs.symlinkSync(layout.command, link);
    const ran = await run([link, "status", "show", "--json"], { env, timeoutMs: 30_000 });
    return verdict(ran.exitCode === 0 && ran.stdout.trim() === reportedBy(layout), shown(ran));
  });
};

const sessionRows = async (layout: Layout, env: Environment) => {
  const name = (text: string) => `${layout.label}: ${text}`;
  if (process.platform !== "linux") {
    await row(name("a remote shell without a display uses the running desktop app"), async () => open("this system keeps no display variable that a remote shell drops"));
    await row(name("a machine without a graphical session returns DesktopAppNotRunning"), async () => open("a hosted runner of this system always holds a graphical session"));
    return;
  }
  await row(name("a remote shell without a display uses the running desktop app"), async () => {
    const ran = await run([layout.command, "status", "show", "--json"], { env: withoutDisplay(env), timeoutMs: 30_000 });
    const shells = await layout.shells();
    return verdict(ran.exitCode === 0 && ran.stdout.trim() === reportedBy(layout) && shells === 1, `${shown(ran)}, ${shells} desktop apps`);
  });
  await layout.stop();
  await row(name("a remote shell without a display and without a running desktop app returns DesktopAppNotRunning within 11 s"), async () => {
    const ran = await run([layout.command, "status", "show", "--json"], { env: withoutDisplay(env), timeoutMs: 30_000 });
    return verdict(ran.exitCode === 3 && ran.ms < window && errorTag(ran.stdout) === "DesktopAppNotRunning", shown(ran));
  });
  await layout.stop();
};

const unavailableRows = async (layout: Layout, env: Environment) => {
  const name = (text: string) => `${layout.label}: ${text}`;
  await layout.stop();
  const aside = `${layout.shell}.away`;
  await layout.move(layout.shell, aside);
  try {
    await row(name("the stdio entry exits 3 within 11 s with DesktopAppNotRunning on stderr only while the desktop app cannot start"), async () => {
      const ran = await run([layout.stdio], { env, stdin: statusCall, timeoutMs: 30_000 });
      return verdict(ran.exitCode === 3 && ran.ms < window && ran.stdout === "" && ran.stderr.includes("DesktopAppNotRunning"), shown(ran));
    });
    await row(name("the command returns DesktopAppNotRunning as its structured error within 11 s while the desktop app cannot start"), async () => {
      const ran = await run([layout.command, "status", "show", "--json"], { env, timeoutMs: 30_000 });
      return verdict(ran.exitCode === 3 && ran.ms < window && errorTag(ran.stdout) === "DesktopAppNotRunning", shown(ran));
    });
  } finally {
    await layout.move(aside, layout.shell);
  }
};

const incompleteRow = (layout: Layout) =>
  row(`${layout.label}: a command whose engine is missing exits 75 and names the missing engine on stderr`, async () => {
    const lone = path.join(unrelated("incomplete"), path.basename(layout.command));
    fs.copyFileSync(layout.command, lone);
    const ran = await run([lone, "status", "show"], { timeoutMs: 30_000 });
    return verdict(ran.exitCode === 75 && ran.stdout === "" && ran.stderr.includes(executable("ownmcp-engine")), shown(ran));
  });

const runtimeRow = (env: Environment) =>
  row("no JavaScript runtime lies on the PATH of the cases", async () => {
    const found = (env["PATH"] ?? "").split(path.delimiter).flatMap((entry) => runtimes.filter((runtime) => fs.existsSync(path.join(entry, runtime))).map((runtime) => path.join(entry, runtime)));
    return verdict(found.length === 0, `PATH ${JSON.stringify(env["PATH"])}, runtimes ${JSON.stringify(found)}`);
  });

const allRows = async (layout: Layout, env: Environment, sessions: boolean) => {
  onFinish(layout.stop);
  await commandRows(layout, env);
  await environmentRows(layout, env);
  if (sessions) await sessionRows(layout, env);
  await unavailableRows(layout, env);
  await incompleteRow(layout);
  await layout.stop();
};

const relocated = async (target: Target): Promise<Layout | string> => {
  if (process.platform === "darwin") {
    const root = path.join(os.homedir(), "Applications", "Own MCP relocated");
    const app = path.join(root, "OwnMCP.app");
    fs.mkdirSync(root, { recursive: true });
    onFinish(async () => fs.rmSync(root, { recursive: true, force: true }));
    const copied = await run(["ditto", path.dirname(path.dirname(path.dirname(target.engine))), app], { timeoutMs: long });
    if (copied.exitCode !== 0) throw new Error(`The copy of the app failed: ${shown(copied)}`);
    return installedLayout(target, "the relocated app", app);
  }
  if (process.platform === "win32") return "the stock NSIS setup of this package installs at one per-user path, and the relocated install waits for the setup's directory page";
  return "dpkg installs the package at its fixed paths under /usr";
};

await script(async () => {
  const source = process.argv[2] ?? "fixture";
  if (source === "fixture") {
    const env = withoutRuntimes(isolatedEnvironment());
    await runtimeRow(env);
    return allRows(await relocatedFixture(), env, false);
  }
  if (process.env.CI !== "true") throw new Error("The package source installs and removes the native package, so it runs only on a disposable CI runner (CI=true).");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target = await factory(path.resolve(source));
  onFinish(async () => {
    await target.remove();
  });
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  const env = withoutRuntimes(Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]]))));
  await runtimeRow(env);
  await allRows(installedLayout(target, "the default install"), env, true);
  const moved = await relocated(target);
  if (typeof moved === "string") await row("the relocated install", async () => open(moved));
  else await allRows(moved, env, true);
});
