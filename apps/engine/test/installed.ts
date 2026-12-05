import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fail, onFinish, open, type Outcome, requestLines, row, run, script, stopPid, tracked, until, verdict, within } from "./harness.ts";

const identifier = "dev.ownmcp.desktop";
const link = "ownmcp://integration/github";
const long = 300_000;

type Ran = Awaited<ReturnType<typeof run>>;

type Target = {
  readonly install: () => Promise<Ran>;
  readonly remove: () => Promise<Ran>;
  readonly shell: string;
  readonly engine: string;
  readonly payload: readonly string[];
  readonly dataRoots: readonly string[];
  readonly loginItem: () => Promise<string>;
  readonly scheme: () => Promise<string>;
  readonly opener: (url: string) => readonly string[];
  readonly launcher?: (urls: readonly string[]) => readonly string[];
};

const only = (directory: string, suffix: string) => {
  const found = fs.readdirSync(directory).filter((name) => name.endsWith(suffix));
  if (found.length !== 1) throw new Error(`${directory} holds ${JSON.stringify(found)}, and the harness needs exactly one *${suffix}.`);
  return path.join(directory, found[0] ?? "");
};

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

const shown = (ran: Ran) => `exit ${ran.exitCode}, stderr ${JSON.stringify(ran.stderr.trim().slice(-400))}`;

const linux = async (bundle: string): Promise<Target> => {
  const deb = only(path.join(bundle, "deb"), ".deb");
  const name = (await run(["dpkg-deb", "-f", deb, "Package"])).stdout.trim();
  const listing = (await run(["dpkg-deb", "-c", deb])).stdout;
  const files = listing.split("\n").flatMap((line) => (line.startsWith("-") ? [`/${(line.trim().split(/\s+/).at(-1) ?? "").replace(/^\.?\//, "")}`] : []));
  const home = os.homedir();
  return {
    install: () => run(["sudo", "apt-get", "install", "-y", "--no-install-recommends", deb], { timeoutMs: long }),
    remove: () => run(["sudo", "apt-get", "remove", "-y", name], { timeoutMs: long }),
    shell: "/usr/bin/ownmcp",
    engine: "/usr/bin/ownmcp-engine",
    payload: files,
    dataRoots: [path.join(process.env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), identifier)],
    loginItem: async () => read(path.join(home, ".config", "autostart", "OwnMCP.desktop")),
    scheme: async () => {
      const entries = files.filter((file) => file.endsWith(".desktop"));
      const handlers = (await run(["gio", "mime", "x-scheme-handler/ownmcp"])).stdout.trim();
      return `${entries.map(read).join("\n")}\n${handlers}`;
    },
    opener: (url) => ["gio", "open", url],
    launcher: (urls) => ["gio", "launch", ...files.filter((file) => file.endsWith(".desktop")), ...urls],
  };
};

const registry = async (key: string, value: readonly string[]) => {
  const ran = await run(["reg.exe", "query", key, ...value]);
  return ran.exitCode === 0 ? ran.stdout : "";
};

const windows = async (bundle: string): Promise<Target> => {
  const setup = only(path.join(bundle, "nsis"), "-setup.exe");
  const root = path.join(process.env.LOCALAPPDATA ?? "", "OwnMCP");
  const shell = path.join(root, "ownmcp.exe");
  const payload = [shell, path.join(root, "ownmcp-engine.exe"), path.join(root, "uninstall.exe")];
  const run_ = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  return {
    install: () => run([setup, "/S"], { timeoutMs: long }),
    remove: async () => {
      const ran = await run([path.join(root, "uninstall.exe"), "/S"], { timeoutMs: long });
      await until(async () => payload.every((file) => !fs.existsSync(file)), 120_000, "The removal of the payload").catch(() => undefined);
      return ran;
    },
    shell,
    engine: path.join(root, "ownmcp-engine.exe"),
    payload,
    dataRoots: [path.join(process.env.APPDATA ?? "", identifier), path.join(process.env.LOCALAPPDATA ?? "", identifier)],
    loginItem: async () => `${await registry(`HKCU\\${run_}`, ["/v", "OwnMCP"])}${await registry(`HKLM\\${run_}`, ["/v", "OwnMCP"])}`,
    scheme: () => registry("HKCU\\Software\\Classes\\ownmcp\\shell\\open\\command", ["/ve"]),
    opener: (url) => ["cmd.exe", "/c", "start", "", url],
  };
};

const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

const macos = async (bundle: string): Promise<Target> => {
  const dmg = only(path.join(bundle, "dmg"), ".dmg");
  const applications = path.join(os.homedir(), "Applications");
  const app = path.join(applications, "OwnMCP.app");
  return {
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
    shell: path.join(app, "Contents", "MacOS", "ownmcp"),
    engine: path.join(app, "Contents", "MacOS", "ownmcp-engine"),
    payload: [app],
    dataRoots: [path.join(os.homedir(), "Library", "Application Support", identifier)],
    loginItem: async () => read(path.join(os.homedir(), "Library", "LaunchAgents", "OwnMCP.plist")),
    scheme: async () => (fs.existsSync(app) ? (await run(["plutil", "-extract", "CFBundleURLTypes", "json", "-o", "-", path.join(app, "Contents", "Info.plist")])).stdout : ""),
    opener: (url) => ["open", url],
  };
};

const targets: Partial<Record<NodeJS.Platform, (bundle: string) => Promise<Target>>> = { linux, win32: windows, darwin: macos };

type Shell = { readonly lines: readonly string[]; readonly stop: () => Promise<void> };

const launch = async (target: Target): Promise<Shell> => {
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

type Seeded = { readonly files: readonly (readonly [string, Buffer])[] };

const seed = (target: Target): Seeded => {
  const client = path.join(os.homedir(), ".ownmcp-installed-client", "mcp.json");
  fs.mkdirSync(path.dirname(client), { recursive: true });
  fs.writeFileSync(client, JSON.stringify({ mcpServers: { ownmcp: { command: target.engine, args: ["stdio"] } } }));
  const markers = target.dataRoots.map((root) => {
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, "ownmcp-installed-marker");
    const bytes = randomBytes(32);
    fs.writeFileSync(file, bytes);
    return [file, bytes] as const;
  });
  return { files: [...markers, [client, fs.readFileSync(client)] as const] };
};

const changed = (seeded: Seeded) => seeded.files.flatMap(([file, bytes]) => (fs.existsSync(file) && fs.readFileSync(file).equals(bytes) ? [] : [file]));

const settled = <A>(promise: Promise<A>) => promise.then(
  (value) => value,
  (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
);

const removal = async (label: string, target: Target, seeded: Seeded, during: Promise<Ran>, afterRemoval?: readonly [string, () => Promise<Outcome>]) => {
  const removed = await settled(within(during, long, `The removal in the ${label} case`));
  await row(`${label}: the removal takes the payload within ${long / 1000} s`, async () => {
    if (removed instanceof Error) return fail(removed.message);
    const left = target.payload.filter((file) => fs.existsSync(file));
    return verdict(removed.exitCode === 0 && target.payload.length > 0 && left.length === 0, `${shown(removed)}, ${target.payload.length} payload files, left ${JSON.stringify(left)}`);
  });
  if (afterRemoval !== undefined) await row(`${label}: ${afterRemoval[0]}`, afterRemoval[1]);
  await row(`${label}: the per-user value and the hand-made client entry keep their bytes after the removal`, async () => {
    const lost = changed(seeded);
    return verdict(lost.length === 0, `changed or missing ${JSON.stringify(lost)}`);
  });
  const again = await target.install();
  await row(`${label}: the per-user value and the client entry keep their bytes after the reinstall`, async () => {
    const lost = changed(seeded);
    return verdict(again.exitCode === 0 && lost.length === 0, `reinstall ${shown(again)}, changed or missing ${JSON.stringify(lost)}`);
  });
};

const loginItemCase = async (target: Target) => {
  const shell = await launch(target);
  const seeded = seed(target);
  await row("login item: the engine's settings command writes a per-user login entry that names the installed shell", async () => {
    const set = await run([target.engine, "cli", "settings", "set", "--autostart", "true", "--json"], { timeoutMs: 30_000 });
    const entry = await target.loginItem();
    const hive = process.platform === "win32" ? ", an elevated process writes HKLM and the unelevated app writes HKCU" : "";
    return verdict(set.exitCode === 0 && entry.includes(path.basename(target.shell)), `settings ${shown(set)} ${set.stdout.trim()}, entry ${JSON.stringify(entry.trim())}${hive}`);
  });
  await row("login item: a login starts the shell in the background", async () => open("a hosted runner offers no fresh login session"));
  await shell.stop();
  await removal("login item", target, seeded, target.remove());
};

const declared = /^MimeType=.*x-scheme-handler\/ownmcp/m;

const deepLinkCase = async (target: Target) => {
  await row("deep link: the installed scheme registration names the installed shell and passes the URL", async () => {
    const scheme = await target.scheme();
    const passes = process.platform === "linux" ? /^Exec=.*%[uU]/m.test(scheme) && declared.test(scheme) : process.platform === "win32" ? scheme.includes("ownmcp.exe") && scheme.includes("%1") : scheme.includes('"ownmcp"');
    return verdict(passes, JSON.stringify(scheme.trim()));
  });
  const shell = await launch(target);
  const seeded = seed(target);
  await row("deep link: a link opened through the system reaches the queue of the running shell", async () => {
    const before = shell.lines.filter((line) => line.startsWith("admitted ")).length;
    const opener = Bun.spawn([...target.opener(link)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const opened = await settled(within(opener.exited, 30_000, "The opener's exit"));
    const admitted = await until(async () => shell.lines.filter((line) => line.startsWith("admitted ")).length > before, 30_000, "The admission").then(
      () => true,
      () => false,
    );
    return verdict(admitted, `opener ${opened instanceof Error ? opened.message : `exit ${opened}`}, shell stderr ${JSON.stringify(shell.lines.slice(-6))}`);
  });
  const { launcher } = target;
  if (launcher !== undefined) {
    await row("deep link: two links in one launch through the desktop entry each reach the queue of the running shell", async () => {
      const before = shell.lines.filter((line) => line.startsWith("admitted ")).length;
      const launched = Bun.spawn([...launcher([link, "ownmcp://integration/linear"])], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      const exited = await settled(within(launched.exited, 30_000, "The launcher's exit"));
      const admitted = await until(async () => shell.lines.filter((line) => line.startsWith("admitted ")).length >= before + 2, 30_000, "Both admissions").then(
        () => true,
        () => false,
      );
      return verdict(admitted, `launcher ${exited instanceof Error ? exited.message : `exit ${exited}`}, shell stderr ${JSON.stringify(shell.lines.slice(-6))}`);
    });
  }
  await shell.stop();
  await removal("deep link", target, seeded, target.remove(), [
    "the scheme registration is gone after the removal",
    async () => {
      const scheme = await target.scheme();
      return verdict(!scheme.includes(target.shell) && !declared.test(scheme) && !scheme.includes("OwnMCP.desktop") && !scheme.includes('"ownmcp"'), JSON.stringify(scheme.trim()));
    },
  ]);
};

const hold = async (engine: string) => {
  const shim = Bun.spawn([engine, "stdio"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  tracked(shim.pid);
  void shim.stdin.write(requestLines(["server/discover"]));
  void shim.stdin.flush();
  const reply = await settled(within(shim.stdout.getReader().read(), 15_000, `The discovery reply of ${engine}`));
  return { shim, reply };
};

const sameNamedOutside = (engine: string) => {
  const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-outside-")), path.basename(engine));
  fs.copyFileSync(process.execPath, copy);
  const waiting = Bun.spawn([copy, "-e", "setTimeout(() => {}, 600_000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  tracked(waiting.pid);
  return waiting;
};

const heldShimCase = async (target: Target) => {
  const shell = await launch(target);
  const seeded = seed(target);
  const { shim, reply } = await hold(target.engine);
  const outside = process.platform === "win32" ? sameNamedOutside(target.engine) : undefined;
  await row("held shim: the installed stdio command answers a client that keeps it open", async () => {
    if (reply instanceof Error) return fail(reply.message);
    const text = new TextDecoder().decode(reply.value);
    return verdict(text.includes('"id":1'), JSON.stringify(text.slice(0, 200)));
  });
  await removal("held shim", target, seeded, process.platform === "darwin" ? shell.stop().then(() => target.remove()) : target.remove());
  if (outside !== undefined) {
    await row("held shim: the removal stops no same-named engine outside the install directory", async () =>
      verdict(
        outside.exitCode === null,
        `outside process exit ${outside.exitCode}, installed shim exit ${shim.exitCode}`,
      ),
    );
    outside.kill();
  }
  void shim.stdin.end();
  await shell.stop();
};

const heldEngineCase = async (target: Target) => {
  const seeded = seed(target);
  const engine = Bun.spawn([target.engine, "daemon"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  tracked(engine.pid);
  await until(async () => (await run([target.engine, "doctor"], { timeoutMs: 15_000 })).exitCode === 0, 60_000, "The engine without the app");
  const { shim } = await hold(target.engine);
  await removal("held engine without the app", target, seeded, target.remove());
  await row("held engine without the app: the removal ends the installed engine and its shim", async () =>
    verdict(engine.exitCode !== null && shim.exitCode !== null, `engine exit ${engine.exitCode}, shim exit ${shim.exitCode}`),
  );
};

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness installs and removes the native package, so it runs only on a disposable CI runner (CI=true).");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target = await factory(path.resolve(process.argv[2] ?? "apps/desktop/target/release/bundle"));
  onFinish(async () => {
    await target.remove();
  });
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  await loginItemCase(target);
  await deepLinkCase(target);
  await heldShimCase(target);
  if (process.platform === "win32") await heldEngineCase(target);
});
