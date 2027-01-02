import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localClients } from "@ownmcp.dev/actions/clients";
import { RegistryShown } from "@ownmcp.dev/contracts/grant";
import { Effect, Option, Schema } from "effect";
import { build, buildDevelopment, executable } from "../build.ts";
import { endpoint, socketIn } from "../src/endpoint.ts";
import { accountZone } from "../src/settings.ts";
import { version } from "../src/version.ts";
import { givenBy } from "./client-entry.ts";
import { bytesOf, companionListener, type Reader } from "./companion-listener.ts";
import { commandsIn, connectsAccount, guides, preparationIn } from "./guides.ts";
import { answering, buildEngine, buildInstalled, type Environment, isolatedEnvironment, onFinish, open, requestLines, row, run, scratch, script, startDaemon, stopPid, tracked, until, verdict, within } from "./harness.ts";
import { endAll, long, processCount, type Target, targets } from "./installed-targets.ts";
import { listsNoSite } from "./no-sites.ts";
import { dataIn, entryArguments, stdioIn } from "./stdio-arguments.ts";

type Layout = {
  readonly label: string;
  readonly command: string;
  readonly stdio: string;
  readonly host: string;
  readonly engine: string;
  readonly guides: string;
  readonly shell: string;
  readonly registry: boolean;
  readonly shells: () => Promise<number>;
  readonly stop: () => Promise<void>;
  readonly move: (from: string, to: string) => Promise<void>;
};

type Ran = Awaited<ReturnType<typeof run>>;

const window = 26_000;

const commandWindow = 31_000;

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

const foreignIcuData = () => {
  const root = path.join(scratch("foreign-icu"), "icu data");
  const [major = ""] = (process.versions["icu"] ?? "").split(".");
  for (const folder of [root, path.join(root, `icudt${major}l`)]) {
    fs.mkdirSync(path.join(folder, "brkitr"), { recursive: true });
    fs.writeFileSync(path.join(folder, "brkitr", "char.brk"), "not break rules");
    fs.writeFileSync(path.join(folder, "numberingSystems.res"), "not numbering systems");
  }
  return root;
};

const besideStandInEngine = async (layout: Layout) => {
  const directory = unrelated("stand-in-engine");
  await buildEngine(directory, path.join(import.meta.dir, "stand-in-engine.ts"));
  const beside = (launcher: string) => {
    const copy = path.join(directory, path.basename(launcher));
    fs.copyFileSync(launcher, copy);
    return copy;
  };
  return { command: beside(layout.command), stdio: beside(layout.stdio), host: beside(layout.host) };
};

const reportedBy = (layout: Layout, registry?: unknown) => {
  const folder = fs.realpathSync.native(layout.guides);
  return JSON.stringify({ version, command: fs.realpathSync.native(layout.command), guides: { local: path.join(folder, "local.txt"), leaveClient: path.join(folder, "leave-client.txt"), startFresh: path.join(folder, "start-fresh.txt"), signedOut: path.join(folder, "signed-out.txt"), events: path.join(folder, "events.txt") }, registry });
};

const registryIn = (stdout: string) => {
  const seen = parsed(stdout.trim());
  return typeof seen === "object" && seen !== null && "registry" in seen ? seen.registry : undefined;
};

const reports = (layout: Layout, { stdout }: Ran) => {
  const registry = registryIn(stdout);
  const expected = layout.registry ? Option.isSome(Schema.decodeUnknownOption(RegistryShown)(registry)) : registry === undefined;
  return expected && stdout.trim() === reportedBy(layout, registry);
};

type Fixture = Layout & { readonly development: string };

const fixtureGuides = (bundle: string) => {
  const folder = process.platform === "darwin" ? path.join(bundle, "..", "Resources", "guides") : process.platform === "win32" ? path.join(bundle, "guides") : path.join(bundle, "..", "lib", "ownmcp", "guides");
  fs.mkdirSync(folder, { recursive: true });
  for (const { name, bytes } of guides) fs.writeFileSync(path.join(folder, name), bytes);
  return folder;
};

const relocatedFixture = async (): Promise<Fixture> => {
  const root = path.join(scratch("installed-command"), "Own MCP relocated");
  const bundle = process.platform === "darwin" ? path.join(root, "OwnMCP.app", "Contents", "MacOS") : root;
  fs.mkdirSync(bundle, { recursive: true });
  const { engine, command, stdio, host } = await buildInstalled(bundle);
  const shell = path.join(bundle, executable("ownmcp-desktop"));
  await build(path.join(import.meta.dir, "stand-in-shell.ts"), shell);
  const development = await buildDevelopment(path.join(bundle, executable("ownmcp-engine-development")));
  const records = (kind: string) => {
    const directory = path.join(bundle, kind);
    return fs.existsSync(directory) ? fs.readdirSync(directory).map((record) => path.join(directory, record)) : [];
  };
  return {
    label: "the relocated fixture",
    development,
    command,
    stdio,
    host,
    engine,
    guides: fixtureGuides(bundle),
    shell,
    registry: false,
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

const installedLayout = (target: Target, label: string, root?: string): Layout => {
  const moved = (file: string) => (root === undefined ? file : path.join(root, path.relative(path.dirname(path.dirname(path.dirname(target.engine))), file)));
  const engine = moved(target.engine);
  return {
    label,
    command: moved(target.command),
    stdio: moved(target.stdio),
    host: moved(target.host),
    engine,
    guides: moved(target.guides),
    shell: moved(target.shell),
    registry: true,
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
  const status = await run([layout.command, "status", "show", "--json"], { env, cwd: unrelated("status"), timeoutMs: 40_000 });
  const shells = await layout.shells();
  await row(name("status show through the command from an unrelated directory starts the desktop app once and reports the version and the resolved paths of the command and the guides"), async () =>
    verdict(status.exitCode === 0 && status.ms < commandWindow && shells === 1 && reports(layout, status), `${shown(status)}, ${shells} desktop apps, expected ${reportedBy(layout)} with ${layout.registry ? "a" : "no"} registry`),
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

  await row(name("help, version and an unknown noun name the public ownmcp command and keep their streams and exit status"), async () => {
    const help = await run([layout.command, "--help"], { env, timeoutMs: 30_000 });
    const shownVersion = await run([layout.command, "--version"], { env, timeoutMs: 30_000 });
    const unknown = await run([layout.command, "no-such-noun"], { env, timeoutMs: 30_000 });
    const outputs = [help.stdout, help.stderr, shownVersion.stdout, shownVersion.stderr, unknown.stdout, unknown.stderr].join("\n");
    return verdict(
      help.exitCode === 0 &&
        help.stdout.includes("USAGE\n  ownmcp <subcommand>") &&
        shownVersion.exitCode === 0 &&
        shownVersion.stdout.trim() === `ownmcp v${version}` &&
        unknown.exitCode === 2 &&
        unknown.stdout === "" &&
        unknown.stderr.includes('Unknown subcommand "no-such-noun" for "ownmcp"') &&
        !outputs.includes("ownmcp-engine"),
      `help ${shown(help)}, version ${shown(shownVersion)}, unknown ${shown(unknown)}`,
    );
  });

  await row(name("the stdio entry answers ownmcp_status_show with the version and the resolved paths of the command and the guides"), async () => {
    const ran = await run([layout.stdio, ...entryArguments(dataIn(env))], { env, cwd: unrelated("stdio"), stdin: statusCall, timeoutMs: 30_000 });
    const answer = JSON.stringify(answerTo(ran.stdout, 2));
    return verdict(ran.exitCode === 0 && answer.includes(`"structuredContent":${reportedBy(layout)}`), `${shown(ran)}, answer ${answer}`);
  });

  await row(name("20 sessions in a row through the stdio entry end with exit 0, an empty stderr and their whole answer"), async () => {
    const cwd = unrelated("sessions");
    const failed: Array<string> = [];
    for (let session = 0; session < 20; session += 1) {
      const ran = await run([layout.stdio, ...entryArguments(dataIn(env))], { env, cwd, stdin: statusCall, timeoutMs: 30_000 });
      if (ran.exitCode !== 0 || ran.stderr !== "" || answerTo(ran.stdout, 2) === undefined) failed.push(shown(ran));
    }
    return verdict(failed.length === 0, `${failed.length} of 20 failed: ${failed.join("; ")}`);
  });
};

const handingDownItsOutput = (command: readonly string[]) =>
  process.platform === "win32" ? [process.execPath, path.join(import.meta.dir, "handing-parent.ts"), ...command] : ["/bin/sh", "-c", 'exec 9>&1; "$@"; exit $?', "sh", ...command];

const outputRows = async (layout: Layout, env: Environment) => {
  const read = async (command: readonly string[], input: { readonly stdin?: string; readonly closesInputAfter?: string } = {}) => {
    await layout.stop();
    const ran = await within(run(handingDownItsOutput(command), { env, cwd: unrelated("output"), ...input, timeoutMs: 30_000 }), 20_000, "The end of the output");
    return { ran, shells: await layout.shells() };
  };
  const name = (entry: string) => `${layout.label}: the output of the ${entry} ends with it while the desktop app that it started runs on, also when its parent hands down one more handle of the pipe`;

  await row(name("command"), async () => {
    const { ran, shells } = await read([layout.command, "status", "show", "--json"]);
    return verdict(ran.exitCode === 0 && reports(layout, ran) && shells === 1, `${shown(ran)}, ${shells} desktop apps`);
  });

  await row(name("stdio entry"), async () => {
    const { ran, shells } = await read([layout.stdio, ...entryArguments(dataIn(env))], { stdin: statusCall, closesInputAfter: '"id":2' });
    return verdict(ran.exitCode === 0 && answerTo(ran.stdout, 2) !== undefined && shells === 1, `${shown(ran)}, ${shells} desktop apps`);
  });

  if (process.platform !== "win32") return;
  const { startWithoutHandles } = await import("../../../packages/browser/windows.ts");
  const entries: readonly (readonly [entry: string, executable: string, args: readonly string[]])[] = [
    ["command", layout.command, ["status", "show"]],
    ["stdio entry", layout.stdio, entryArguments(dataIn(env))],
  ];
  for (const [entry, executable, args] of entries) {
    await row(`${layout.label}: the ${entry} starts the desktop app for a caller that has no console, no input and no output`, async () => {
      await layout.stop();
      startWithoutHandles(executable, args, unrelated("no-output"));
      await until(() => answering(layout.engine, env), 20_000, "The answer of the engine that the desktop app starts");
      const ran = await run([layout.command, "status", "show", "--json"], { env, timeoutMs: 40_000 });
      const shells = await layout.shells();
      return verdict(ran.exitCode === 0 && reports(layout, ran) && shells === 1, `${shown(ran)}, ${shells} desktop apps`);
    });
  }
};

const entryRows = async (layout: Layout, env: Environment) => {
  for (const { id } of localClients) {
    await row(`${layout.label}: the entry that client connect gives for ${id} starts from an unrelated directory and lists the tools`, async () => {
      const connected = await run([layout.command, "client", "connect", "--client", id, "--json"], { env, cwd: unrelated("connect"), timeoutMs: 30_000 });
      if (connected.exitCode !== 0) return verdict(false, shown(connected));
      const { launch, add } = givenBy(connected.stdout);
      const ran = await run(launch, { env, cwd: unrelated("entry"), stdin: requestLines(["server/discover"], ["tools/list"]), timeoutMs: 30_000 });
      const listed = `${JSON.stringify(answerTo(ran.stdout, 2))}`.includes('"name":"ownmcp_status_show"');
      const printed = add.length === 0 || add.slice(add.indexOf("--") + 1).join("\0") === launch.join("\0");
      return verdict(ran.exitCode === 0 && listed && printed, `entry ${JSON.stringify(launch)}, command ${JSON.stringify(add)}, ${shown(ran)}`);
    });
  }
};

const asTyped = (lines: ReadonlyArray<string>, layout: Layout, env: Environment, cwd: string) => {
  const options = { env: { ...env, PATH: [path.dirname(layout.command), env["PATH"] ?? ""].join(path.delimiter) }, cwd, timeoutMs: 30_000 };
  const typed = `${lines.join("\n")}\n`;
  if (process.platform === "win32") return run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `${typed.replace("$env:LOCALAPPDATA\\OwnMCP\\ownmcp.exe", () => layout.command)}exit $LASTEXITCODE`], options);
  if (process.platform === "darwin") return run(["/bin/zsh", "-f"], { ...options, stdin: typed.replace("/Applications/OwnMCP.app/Contents/MacOS/ownmcp", () => layout.command.replaceAll(" ", "\\ ")) });
  return run(["/bin/sh"], { ...options, stdin: typed });
};

const guideRows = async (layout: Layout, env: Environment) => {
  for (const { name, bytes } of guides) {
    const text = bytes.toString("utf8");
    for (const command of commandsIn(text).filter((line) => !connectsAccount(line))) {
      await row(`${layout.label}: ${name}: ${JSON.stringify(command)} runs in a terminal as the guide writes it`, async () => {
        const ran = await asTyped([...preparationIn(text), command], layout, env, unrelated("guide"));
        return verdict(ran.exitCode === 0 && ran.stdout.trim() !== "", shown(ran));
      });
    }
  }
};

const environmentRows = async (layout: Layout, env: Environment) => {
  const name = (text: string) => `${layout.label}: ${text}`;
  const work = unrelated("preload");
  const marker = path.join(work, "preloaded");
  const preload = path.join(work, "preload.ts");
  fs.writeFileSync(preload, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  const bunBeBun = { ...env, BUN_BE_BUN: "1" };
  const bunOptions = { ...env, BUN_OPTIONS: "--preload ./preload.ts" };
  const preloaded = () => {
    const ran = fs.existsSync(marker);
    fs.rmSync(marker, { force: true });
    return ran;
  };

  await row(name("the engine run directly with BUN_OPTIONS runs a preload planted in an unrelated directory with spaces"), async () => {
    preloaded();
    const ran = await run([layout.engine, "--version"], { env: bunOptions, cwd: work, timeoutMs: 30_000 });
    const ranPreload = preloaded();
    return verdict(ranPreload, `${shown(ran)}, preload ran ${ranPreload}`);
  });

  await row(name("the engine run directly with BUN_BE_BUN=1 refuses, because it holds no Bun command line"), async () => {
    const ran = await run([layout.engine, "-e", "1"], { env: bunBeBun, cwd: work, timeoutMs: 30_000 });
    return verdict(ran.exitCode !== 0 && ran.stdout.trim() === "" && ran.stderr.includes("doesn't include the Bun command line"), shown(ran));
  });

  await row(name("the command removes BUN_BE_BUN before the engine starts"), async () => {
    const ran = await run([layout.command, "--version"], { env: bunBeBun, cwd: work, timeoutMs: 30_000 });
    return verdict(ran.exitCode === 0 && ran.stdout.trim() === `ownmcp v${version}`, shown(ran));
  });

  await row(name("the command removes BUN_OPTIONS before the engine starts"), async () => {
    preloaded();
    const ran = await run([layout.command, "--version"], { env: bunOptions, cwd: work, timeoutMs: 30_000 });
    const ranPreload = preloaded();
    return verdict(ran.exitCode === 0 && ran.stdout.trim() === `ownmcp v${version}` && !ranPreload, `${shown(ran)}, preload ran ${ranPreload}`);
  });

  await row(name("the stdio entry removes BUN_BE_BUN before the engine starts"), async () => {
    const ran = await run([layout.stdio, ...entryArguments(dataIn(env))], { env: bunBeBun, cwd: work, stdin: statusCall, timeoutMs: 30_000 });
    return verdict(ran.exitCode === 0 && answerTo(ran.stdout, 2) !== undefined, shown(ran));
  });

  await row(name("the stdio entry removes BUN_OPTIONS before the engine starts"), async () => {
    preloaded();
    const ran = await run([layout.stdio, ...entryArguments(dataIn(env))], { env: bunOptions, cwd: work, stdin: statusCall, timeoutMs: 30_000 });
    const ranPreload = preloaded();
    return verdict(ran.exitCode === 0 && answerTo(ran.stdout, 2) !== undefined && !ranPreload, `${shown(ran)}, preload ran ${ranPreload}`);
  });

  for (const [variable, planted] of [["BUN_BE_BUN", bunBeBun], ["BUN_OPTIONS", bunOptions]] as const) {
    await row(name(`the native host removes ${variable} before the engine starts and refuses an argument that names no extension`), async () => {
      preloaded();
      const ran = await run([layout.host, "https://example.org/"], { env: planted, cwd: work, timeoutMs: 30_000 });
      const ranPreload = preloaded();
      return verdict(ran.exitCode === 1 && ran.stdout === "" && ran.stderr.includes("names no browser extension") && !ranPreload, `${shown(ran)}, preload ran ${ranPreload}`);
    });
  }

  const berlin = { ...env, TZ: "Europe/Berlin" };
  const icuData = { ...berlin, ICU_DATA: foreignIcuData() };
  const standIn = await besideStandInEngine(layout);
  const engineSaw = (ran: Ran) => {
    const seen = parsed(ran.stdout.trim());
    return typeof seen === "object" && seen !== null && "icuData" in seen && "tz" in seen && "zone" in seen ? seen : undefined;
  };

  await row(name("the command removes ICU_DATA and keeps TZ before the engine starts"), async () => {
    const ran = await run([standIn.command], { env: icuData, cwd: work, timeoutMs: 30_000 });
    const seen = engineSaw(ran);
    return verdict(ran.exitCode === 0 && seen?.icuData === null && seen.tz === berlin.TZ, shown(ran));
  });

  await row(name("the stdio entry removes ICU_DATA and keeps TZ before the engine starts"), async () => {
    const ran = await run([standIn.stdio], { env: icuData, cwd: work, timeoutMs: 30_000 });
    const seen = engineSaw(ran);
    return verdict(ran.exitCode === 0 && seen?.icuData === null && seen.tz === berlin.TZ, shown(ran));
  });

  await row(name("the native host removes ICU_DATA before the engine starts"), async () => {
    const ran = await run([standIn.host], { env: icuData, cwd: work, timeoutMs: 30_000 });
    return verdict(ran.exitCode === 0 && engineSaw(ran)?.icuData === null, shown(ran));
  });

  await row(name("the engine behind the command reads the time zone of the device while ICU_DATA names a foreign folder"), async () => {
    const device = engineSaw(await run([standIn.command], { env: berlin, cwd: work, timeoutMs: 30_000 }))?.zone;
    const fallback = accountZone(undefined);
    const ran = await run([standIn.command], { env: icuData, cwd: work, timeoutMs: 30_000 });
    return verdict(ran.exitCode === 0 && device !== undefined && device !== fallback && engineSaw(ran)?.zone === device, `${shown(ran)}, device ${JSON.stringify(device)}, fallback ${fallback}`);
  });

  await row(name("client connect --help prints its table of flags while ICU_DATA names a foreign folder"), async () => {
    const ran = await run([layout.command, "client", "connect", "--help"], { env: icuData, cwd: work, timeoutMs: 30_000 });
    return verdict(ran.exitCode === 0 && ran.stdout.includes("FLAGS\n  --json ") && ran.stdout.includes("\n  --client string"), shown(ran));
  });

  if (process.platform === "win32") return;
  await row(name("a symbolic link to the command runs it and status show still reports the resolved path"), async () => {
    const link = path.join(unrelated("linked"), "ownmcp");
    fs.symlinkSync(layout.command, link);
    const ran = await run([link, "status", "show", "--json"], { env, timeoutMs: 30_000 });
    return verdict(ran.exitCode === 0 && reports(layout, ran), shown(ran));
  });
};

const extension = `chrome-extension://${"abcdefghijklmnop".repeat(2)}/`;

const everyByte = Uint8Array.from({ length: 256 }, (_, value) => value);

const mebibyte = 1024 * 1024;

const listenerIn = async (env: Environment) => companionListener(process.platform === "darwin" ? socketIn(dataIn(env)) : await Effect.runPromise(endpoint));

const hostRows = async (layout: Layout, env: Environment) => {
  const name = (text: string) => `${layout.label}: ${text}`;
  const cwd = unrelated("host");
  await layout.stop();
  await row(name("the native host starts no desktop app, waits for the engine, and passes every byte value and the largest message of each direction on"), async () => {
    const child = Bun.spawn([layout.host, extension], { env, cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    tracked(child.pid);
    const notices = child.stderr.text();
    await Bun.sleep(1_500);
    const shells = await layout.shells();
    const waited = child.exitCode === null;
    const engine = await listenerIn(env);
    try {
      const link = await engine.next();
      const [toEngine, toExtension] = [link.reader(), child.stdout.getReader()];
      const sent = async (bytes: Uint8Array) => {
        child.stdin.write(bytes);
        await child.stdin.flush();
      };
      const kept = async (bytes: Uint8Array, send: (bytes: Uint8Array) => Promise<unknown>, reader: Reader, way: string) => {
        const arriving = bytesOf(reader, bytes.length);
        await within(send(bytes), 30_000, `The end of the message to the ${way}`);
        return (await within(arriving, 30_000, `The message to the ${way}`)).equals(bytes);
      };
      const small = (await kept(everyByte, sent, toEngine, "engine")) && (await kept(everyByte, link.duplex.write, toExtension, "extension"));
      const large = (await kept(Buffer.alloc(64 * mebibyte, everyByte), sent, toEngine, "engine")) && (await kept(Buffer.alloc(mebibyte, everyByte), link.duplex.write, toExtension, "extension"));
      void child.stdin.end();
      const exitCode = await within(child.exited, 5_000, "The end of the native host");
      return verdict(shells === 0 && waited && link.origin === extension && small && large && exitCode === 0, `${shells} desktop apps, waited ${waited}, origin ${link.origin}, every byte value ${small}, largest messages ${large}, exit ${exitCode}, stderr ${JSON.stringify(await notices)}`);
    } finally {
      child.kill();
      await engine.close();
    }
  });

  await row(name("the engine closes the link of an extension that OwnMCP does not know, and the native host ends"), async () => {
    const status = await run([layout.command, "status", "show", "--json"], { env, timeoutMs: 40_000 });
    const ran = await run([layout.host, extension], { env, cwd, stdin: "", closesInputAfter: "an answer that never comes", timeoutMs: 20_000 });
    return verdict(status.exitCode === 0 && ran.exitCode === 0 && ran.stdout === "" && ran.stderr === "", `status ${shown(status)}, host ${shown(ran)}`);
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
    return verdict(ran.exitCode === 0 && reports(layout, ran) && shells === 1, `${shown(ran)}, ${shells} desktop apps`);
  });
  await layout.stop();
  await row(name("a remote shell without a display and without a running desktop app returns DesktopAppNotRunning within 31 s"), async () => {
    const ran = await run([layout.command, "status", "show", "--json"], { env: withoutDisplay(env), timeoutMs: 40_000 });
    return verdict(ran.exitCode === 3 && ran.ms < commandWindow && errorTag(ran.stdout) === "DesktopAppNotRunning", shown(ran));
  });
  await layout.stop();
};

const unavailableRows = async (layout: Layout, env: Environment) => {
  const name = (text: string) => `${layout.label}: ${text}`;
  await layout.stop();
  const aside = `${layout.shell}.away`;
  await layout.move(layout.shell, aside);
  try {
    await row(name("the stdio entry exits 3 within 26 s with DesktopAppNotRunning on stderr only while the desktop app cannot start"), async () => {
      const ran = await run([layout.stdio], { env, stdin: statusCall, timeoutMs: 30_000 });
      return verdict(ran.exitCode === 3 && ran.ms < window && ran.stdout === "" && ran.stderr.includes("DesktopAppNotRunning"), shown(ran));
    });
    await row(name("the command returns DesktopAppNotRunning as its structured error within 31 s while the desktop app cannot start"), async () => {
      const ran = await run([layout.command, "status", "show", "--json"], { env, timeoutMs: 30_000 });
      return verdict(ran.exitCode === 3 && ran.ms < commandWindow && errorTag(ran.stdout) === "DesktopAppNotRunning", shown(ran));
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
  await outputRows(layout, env);
  await entryRows(layout, env);
  await guideRows(layout, env);
  await environmentRows(layout, env);
  await hostRows(layout, env);
  if (sessions) await sessionRows(layout, env);
  await unavailableRows(layout, env);
  await incompleteRow(layout);
  await layout.stop();
  await row(`${layout.label}: the engine lists no site, also with recipes beside it and in its data directory`, () => listsNoSite(layout.engine));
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

const developmentRow = (fixture: Fixture) =>
  row(`${fixture.label}: a compiled development engine beside the launchers reports its version and no command`, async () => {
    const env = withoutRuntimes(isolatedEnvironment());
    const daemon = await startDaemon(fixture.development, env);
    try {
      const status = await run([fixture.development, "cli", "status", "show", "--json"], { env, timeoutMs: 30_000 });
      const stdio = await run([fixture.development, ...stdioIn(env)], { env, stdin: statusCall, timeoutMs: 30_000 });
      const answer = JSON.stringify(answerTo(stdio.stdout, 2));
      const expected = JSON.stringify({ version });
      return verdict(status.exitCode === 0 && status.stdout.trim() === expected && answer.includes(`"structuredContent":${expected}`), `cli ${shown(status)}, stdio answer ${answer}`);
    } finally {
      await daemon.stop();
    }
  });

const openSession = async (layout: Layout, env: Environment, cwd: string) => {
  const child = Bun.spawn([layout.stdio, ...entryArguments(dataIn(env))], { env, cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  tracked(child.pid);
  void child.stdin.write(statusCall);
  void child.stdin.flush();
  const answered = Promise.withResolvers<void>();
  const output = async () => {
    let text = "";
    for await (const part of child.stdout.pipeThrough(new TextDecoderStream())) {
      text += part;
      if (answerTo(text, 2) !== undefined) answered.resolve();
    }
  };
  const ended = Promise.all([child.exited, child.stderr.text(), output()]);
  await within(answered.promise, 20_000, "The answer of an open session");
  return { ended };
};

const stopRow = (fixture: Fixture) =>
  row(`${fixture.label}: open sessions through the stdio entry end with exit 0 and an empty stderr when the engine stops`, async () => {
    if (process.platform === "win32") return open("a signal ends a process of this system at once, so this script has no orderly stop of the engine");
    const env = withoutRuntimes(isolatedEnvironment());
    const cwd = unrelated("stopped");
    const daemon = await startDaemon(fixture.engine, env);
    const sessions = await Promise.all(Array.from({ length: 8 }, () => openSession(fixture, env, cwd)));
    await daemon.stop();
    const ends = await within(Promise.all(sessions.map(({ ended }) => ended)), 20_000, "The end of the open sessions");
    return verdict(
      ends.every(([exitCode, stderr]) => exitCode === 0 && stderr === ""),
      JSON.stringify(ends.map(([exitCode, stderr]) => ({ exitCode, stderr }))),
    );
  });

await script(async () => {
  const source = process.argv[2] ?? "fixture";
  if (source === "fixture") {
    const env = withoutRuntimes(isolatedEnvironment());
    await runtimeRow(env);
    const fixture = await relocatedFixture();
    await allRows(fixture, env, false);
    await stopRow(fixture);
    return developmentRow(fixture);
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
