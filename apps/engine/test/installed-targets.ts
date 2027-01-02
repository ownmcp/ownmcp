import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Target as Release } from "../src/version.ts";
import { guides } from "./guides.ts";
import { run, stopPid, tracked, until } from "./harness.ts";

export const identifier = "dev.ownmcp.desktop";
export const long = 300_000;
export const icuFreeImage = "mirror.gcr.io/library/debian:trixie-slim";

export type Ran = Awaited<ReturnType<typeof run>>;

type Control = { readonly conffiles: readonly string[]; readonly scripts: readonly string[] };

export type Removal = { readonly label: string; readonly remove: () => Promise<Ran> };

export type Startup = { readonly write: (command: string) => Promise<Ran>; readonly read: () => Promise<string>; readonly clear: () => Promise<Ran> };

export type Target = {
  readonly release: Release;
  readonly install: () => Promise<Ran>;
  readonly remove: () => Promise<Ran>;
  readonly update?: () => Promise<Ran>;
  readonly thorough?: Removal;
  readonly setup?: string;
  readonly control?: Control;
  readonly shell: string;
  readonly engine: string;
  readonly command: string;
  readonly stdio: string;
  readonly host: string;
  readonly repair: string;
  readonly guides: string;
  readonly addon: string;
  readonly unicode: { readonly library: string; readonly data: string };
  readonly tree: readonly string[];
  readonly payload: readonly string[];
  readonly dataRoots: readonly string[];
  readonly loginItem: () => Promise<string>;
  readonly startup?: Startup;
  readonly scheme: () => Promise<string>;
  readonly opener: (url: string) => readonly string[];
  readonly launcher?: (urls: readonly string[]) => readonly string[];
  readonly cold?: (url: string, stderr: string) => readonly string[];
  readonly open: readonly (readonly [string, string])[];
};

const only = (directory: string, suffix: string) => {
  const found = fs.readdirSync(directory).filter((name) => name.endsWith(suffix));
  if (found.length !== 1) throw new Error(`${directory} holds ${JSON.stringify(found)}, and the harness needs exactly one *${suffix}.`);
  return path.join(directory, found[0] ?? "");
};

export const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

const absolute = (value: string | undefined) => (value !== undefined && path.isAbsolute(value) ? value : undefined);

export const processIds = async (file: string) => {
  const name = path.basename(file);
  const found = process.platform === "win32" ? await run(["tasklist.exe", "/FI", `IMAGENAME eq ${name}`, "/FO", "CSV", "/NH"]) : await run(["pgrep", "-x", name]);
  return found.stdout.split("\n").flatMap((line) => {
    const [, pid] = /^(?:"[^"]*",")?(\d+)/u.exec(line) ?? [];
    return pid === undefined ? [] : [Number(pid)];
  });
};

export const processCount = async (file: string) => (await processIds(file)).length;

export const endAll = async (file: string) => {
  const name = path.basename(file);
  await (process.platform === "win32" ? run(["taskkill.exe", "/F", "/T", "/IM", name]) : run(["pkill", "-KILL", "-x", name]));
  await until(async () => (await processCount(file)) === 0, 15_000, `The end of every ${name}`);
};

export const shown = (ran: Ran) => `exit ${ran.exitCode}, stderr ${JSON.stringify(ran.stderr.trim().slice(-400))}`;

const linux = async (bundle: string): Promise<Target> => {
  const deb = only(path.join(bundle, "deb"), ".deb");
  const name = (await run(["dpkg-deb", "-f", deb, "Package"])).stdout.trim();
  const listing = (await run(["dpkg-deb", "-c", deb])).stdout;
  const files = listing.split("\n").flatMap((line) => (line.startsWith("-") ? [`/${(line.trim().split(/\s+/).at(-1) ?? "").replace(/^\.?\//, "")}`] : []));
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-control-"));
  const unpacked = await run(["dpkg-deb", "-e", deb, extracted]);
  if (unpacked.exitCode !== 0) throw new Error(`The control files of ${deb} do not unpack: ${shown(unpacked)}`);
  const control = {
    conffiles: read(path.join(extracted, "conffiles")).split("\n").flatMap((line) => (line.trim() === "" ? [] : [line.trim()])),
    scripts: ["preinst", "postinst", "prerm", "postrm", "config"].filter((script) => fs.existsSync(path.join(extracted, script))),
  };
  const home = os.homedir();
  return {
    release: "linux-x86_64",
    install: () => run(["sudo", "apt-get", "install", "-y", "--no-install-recommends", deb], { timeoutMs: long }),
    remove: () => run(["sudo", "apt-get", "remove", "-y", name], { timeoutMs: long }),
    update: () => run(["sudo", "dpkg", "-i", deb], { timeoutMs: long }),
    thorough: { label: "apt-get purge", remove: () => run(["sudo", "apt-get", "purge", "-y", name], { timeoutMs: long }) },
    control,
    shell: "/usr/bin/ownmcp-desktop",
    engine: "/usr/bin/ownmcp-engine",
    command: "/usr/bin/ownmcp",
    stdio: "/usr/bin/ownmcp-stdio",
    host: "/usr/bin/ownmcp-native-host",
    repair: "/usr/lib/ownmcp/repair.txt",
    guides: "/usr/lib/ownmcp/guides",
    addon: "/usr/lib/ownmcp/ownmcp-sqlcipher.node",
    unicode: { library: "/usr/lib/ownmcp/libownmcp-icu.so", data: "/usr/lib/ownmcp/icudt79l.dat" },
    tree: files,
    payload: files,
    dataRoots: [path.join(absolute(process.env.XDG_DATA_HOME) ?? path.join(home, ".local", "share"), identifier)],
    loginItem: async () => read(path.join(home, ".config", "autostart", "OwnMCP.desktop")),
    scheme: async () => {
      const entries = files.filter((file) => file.endsWith(".desktop"));
      const handlers = await run(["gio", "mime", "x-scheme-handler/ownmcp"]);
      if (handlers.exitCode !== 0) throw new Error(`The handler lookup failed: ${shown(handlers)}`);
      return `${entries.map(read).join("\n")}\n${handlers.stdout.trim()}`;
    },
    opener: (url) => ["gio", "open", url],
    launcher: (urls) => ["gio", "launch", ...files.filter((file) => file.endsWith(".desktop")), ...urls],
    open: [],
  };
};

const registry = async (key: string, value: readonly string[]) => {
  const ran = await run(["reg.exe", "query", key, ...value]);
  if (ran.exitCode === 0) return ran.stdout;
  if (ran.exitCode === 1 && ran.stderr.includes("unable to find the specified registry key or value")) return "";
  throw new Error(`The registry lookup of ${key} failed: ${shown(ran)}`);
};

const uninstallerCopies = async () => {
  const ran = await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '*\\~nsu*.tmp\\*' }).Count"]);
  if (ran.exitCode !== 0) throw new Error(`The process lookup failed: ${shown(ran)}`);
  return Number(ran.stdout.trim());
};

const windows = async (bundle: string): Promise<Target> => {
  const setup = only(path.join(bundle, "nsis"), "-setup.exe");
  const root = path.join(process.env.LOCALAPPDATA ?? "", "OwnMCP");
  const shell = path.join(root, "ownmcp-desktop.exe");
  const command = path.join(root, "ownmcp.exe");
  const stdio = path.join(root, "ownmcp-stdio.exe");
  const host = path.join(root, "ownmcp-native-host.exe");
  const repair = path.join(root, "repair.txt");
  const guidesFolder = path.join(root, "guides");
  const payload = [shell, command, stdio, host, path.join(root, "ownmcp-engine.exe"), repair, ...guides.map(({ name }) => path.join(guidesFolder, name)), path.join(root, "uninstall.exe")];
  const run_ = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  const uninstall = async (...flags: readonly string[]) => {
    const ran = await run([path.join(root, "uninstall.exe"), "/S", ...flags], { timeoutMs: long });
    await until(async () => payload.every((file) => !fs.existsSync(file)), 120_000, "The removal of the payload").catch(() => undefined);
    await until(async () => (await uninstallerCopies()) === 0, 120_000, "The end of the uninstaller copy in %TEMP%");
    return ran;
  };
  return {
    release: "windows-x86_64",
    install: () => run([setup, "/S"], { timeoutMs: long }),
    setup,
    remove: () => uninstall(),
    thorough: { label: "the silent removal with /DELETEAPPDATA", remove: () => uninstall("/DELETEAPPDATA") },
    shell,
    engine: path.join(root, "ownmcp-engine.exe"),
    command,
    stdio,
    host,
    repair,
    guides: guidesFolder,
    addon: path.join(root, "ownmcp-sqlcipher.node"),
    unicode: { library: path.join(root, "ownmcp-icu.dll"), data: path.join(root, "icudt79l.dat") },
    tree: [root],
    payload,
    dataRoots: [path.join(process.env.APPDATA ?? "", identifier), path.join(process.env.LOCALAPPDATA ?? "", identifier)],
    loginItem: async () => `${await registry(`HKCU\\${run_}`, ["/v", "OwnMCP"])}${await registry(`HKLM\\${run_}`, ["/v", "OwnMCP"])}`,
    startup: {
      write: (command) => run(["reg.exe", "add", `HKCU\\${run_}`, "/v", "OwnMCP", "/t", "REG_SZ", "/d", command, "/f"]),
      read: async () => (await registry(`HKCU\\${run_}`, ["/v", "OwnMCP"])).match(/^\s*OwnMCP\s+REG_SZ\s+(.*?)\s*$/m)?.[1] ?? "",
      clear: () => run(["reg.exe", "delete", `HKCU\\${run_}`, "/v", "OwnMCP", "/f"]),
    },
    scheme: () => registry("HKCU\\Software\\Classes\\ownmcp\\shell\\open\\command", ["/ve"]),
    opener: (url) => ["cmd.exe", "/c", "start", "", url],
    open: [
      ["removal: the ordinary removal through its dialog", "the hosted runner has no interactive session, so every removal here is silent"],
      ["update: /UPDATE keeps the startup entry", "no update ships in 0.1, and the signed update lane settles held shims before its first Windows update"],
    ],
  };
};

const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

const macos = async (bundle: string): Promise<Target> => {
  const dmg = only(path.join(bundle, "dmg"), ".dmg");
  const applications = path.join(os.homedir(), "Applications");
  const app = path.join(applications, "OwnMCP.app");
  return {
    release: "darwin-aarch64",
    install: async () => {
      const mount = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-dmg-"));
      const attached = await run(["hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, dmg], { timeoutMs: long });
      if (attached.exitCode !== 0) return attached;
      fs.mkdirSync(applications, { recursive: true });
      const copied = await run(["ditto", path.join(mount, "OwnMCP.app"), app], { timeoutMs: long });
      await run(["hdiutil", "detach", mount], { timeoutMs: long });
      if (copied.exitCode !== 0) return copied;
      return run([lsregister, "-f", app]);
    },
    remove: () => run(["mv", app, path.join(os.homedir(), ".Trash", `OwnMCP-${Date.now()}.app`)]),
    shell: path.join(app, "Contents", "MacOS", "ownmcp-desktop"),
    engine: path.join(app, "Contents", "MacOS", "ownmcp-engine"),
    command: path.join(app, "Contents", "MacOS", "ownmcp"),
    stdio: path.join(app, "Contents", "MacOS", "ownmcp-stdio"),
    host: path.join(app, "Contents", "MacOS", "ownmcp-native-host"),
    repair: path.join(app, "Contents", "Resources", "repair.txt"),
    guides: path.join(app, "Contents", "Resources", "guides"),
    addon: path.join(app, "Contents", "Frameworks", "ownmcp-sqlcipher.node"),
    unicode: { library: path.join(app, "Contents", "Frameworks", "libownmcp-icu.dylib"), data: path.join(app, "Contents", "Resources", "icudt79l.dat") },
    tree: [app],
    payload: [app],
    dataRoots: [path.join(os.homedir(), "Library", "Application Support", identifier)],
    loginItem: async () => read(path.join(os.homedir(), "Library", "LaunchAgents", "OwnMCP.plist")),
    scheme: async () => (await run(["plutil", "-extract", "CFBundleURLTypes", "json", "-o", "-", path.join(app, "Contents", "Info.plist")])).stdout,
    opener: (url) => ["open", url],
    cold: (url, stderr) => ["open", "--stderr", stderr, url],
    open: [
      ["deep link: LaunchServices drops the scheme of the removed bundle", "LaunchServices keeps a moved bundle's registration until it rescans, and the plan reports such a stale entry"],
    ],
  };
};

export const targets: Partial<Record<NodeJS.Platform, (bundle: string) => Promise<Target>>> = { linux, win32: windows, darwin: macos };

export type Shell = { readonly lines: readonly string[]; readonly stop: () => Promise<void> };

const webviewsOf = (shell: string) => {
  const query = `
    $ErrorActionPreference = 'Stop'
    foreach ($view in Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'") {
      if ($view.CommandLine -notlike '*--webview-exe-name=${path.basename(shell)} *') { continue }
      $type = if ($view.CommandLine -match '--type=([a-z-]+)') { $Matches[1] } else { 'browser' }
      $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($view.ParentProcessId)" | Where-Object { $_.CreationDate -le $view.CreationDate }
      $state = if ($parent) { 'running' } else { 'ended' }
      "$type $($view.ProcessId) of $state parent $($view.ParentProcessId) since $($view.CreationDate.ToUniversalTime().ToString('HH:mm:ss.fff'))"
    }
  `;
  return run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", query], { timeoutMs: long });
};

export const launch = async (target: Target): Promise<Shell> => {
  if (process.platform === "win32") {
    let last = "no answer";
    await until(
      async () => {
        const { exitCode, stdout, stderr } = await webviewsOf(target.shell);
        const left = stdout.trim().split(/\r?\n/).filter((line) => line !== "");
        last = exitCode === 0 ? `still there: ${left.join(", ")}` : `the query failed: exit ${exitCode}, ${stderr.trim()}`;
        return exitCode === 0 && left.length === 0;
      },
      60_000,
      () => `The end of the WebView2 processes of the app before (${last})`,
    );
  }
  const child = Bun.spawn([target.shell], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  tracked(child.pid);
  const lines: string[] = [];
  void (async () => {
    let rest = "";
    for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) {
      const parts = (rest + chunk).split(/\r?\n/);
      rest = parts.pop() ?? "";
      lines.push(...parts);
    }
  })();
  await until(async () => lines.includes("started"), 120_000, `The started line of the installed shell (stderr ${JSON.stringify(lines)})`);
  await until(async () => (await run([target.engine, "doctor"], { timeoutMs: 10_000 })).exitCode === 0, 60_000, "The answer of the installed engine");
  return { lines, stop: () => stopPid(child.pid) };
};
