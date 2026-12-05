import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fail, onFinish, open, type Outcome, requestLines, row, run, script, stopPid, tracked, until, verdict, within } from "./harness.ts";

const identifier = "dev.ownmcp.desktop";
const link = "ownmcp://integration/github";
const pair = ["ownmcp://integration/notion", "ownmcp://integration/linear"] as const;
const long = 300_000;

type Ran = Awaited<ReturnType<typeof run>>;

type Control = { readonly conffiles: readonly string[]; readonly scripts: readonly string[] };

type Removal = { readonly label: string; readonly remove: () => Promise<Ran> };

type Target = {
  readonly install: () => Promise<Ran>;
  readonly remove: () => Promise<Ran>;
  readonly thorough?: Removal;
  readonly control?: Control;
  readonly shell: string;
  readonly engine: string;
  readonly payload: readonly string[];
  readonly dataRoots: readonly string[];
  readonly loginItem: () => Promise<string>;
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

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

const absolute = (value: string | undefined) => (value !== undefined && path.isAbsolute(value) ? value : undefined);

const shown = (ran: Ran) => `exit ${ran.exitCode}, stderr ${JSON.stringify(ran.stderr.trim().slice(-400))}`;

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
    install: () => run(["sudo", "apt-get", "install", "-y", "--no-install-recommends", deb], { timeoutMs: long }),
    remove: () => run(["sudo", "apt-get", "remove", "-y", name], { timeoutMs: long }),
    thorough: { label: "apt-get purge", remove: () => run(["sudo", "apt-get", "purge", "-y", name], { timeoutMs: long }) },
    control,
    shell: "/usr/bin/ownmcp",
    engine: "/usr/bin/ownmcp-engine",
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

const windows = async (bundle: string): Promise<Target> => {
  const setup = only(path.join(bundle, "nsis"), "-setup.exe");
  const root = path.join(process.env.LOCALAPPDATA ?? "", "OwnMCP");
  const shell = path.join(root, "ownmcp.exe");
  const payload = [shell, path.join(root, "ownmcp-engine.exe"), path.join(root, "uninstall.exe")];
  const run_ = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  const uninstall = async (...flags: readonly string[]) => {
    const ran = await run([path.join(root, "uninstall.exe"), "/S", ...flags], { timeoutMs: long });
    await until(async () => payload.every((file) => !fs.existsSync(file)), 120_000, "The removal of the payload").catch(() => undefined);
    return ran;
  };
  return {
    install: () => run([setup, "/S"], { timeoutMs: long }),
    remove: () => uninstall(),
    thorough: { label: "the silent removal with /DELETEAPPDATA", remove: () => uninstall("/DELETEAPPDATA") },
    shell,
    engine: path.join(root, "ownmcp-engine.exe"),
    payload,
    dataRoots: [path.join(process.env.APPDATA ?? "", identifier), path.join(process.env.LOCALAPPDATA ?? "", identifier)],
    loginItem: async () => `${await registry(`HKCU\\${run_}`, ["/v", "OwnMCP"])}${await registry(`HKLM\\${run_}`, ["/v", "OwnMCP"])}`,
    scheme: () => registry("HKCU\\Software\\Classes\\ownmcp\\shell\\open\\command", ["/ve"]),
    opener: (url) => ["cmd.exe", "/c", "start", "", url],
    open: [
      ["removal: the ordinary removal through its dialog", "the hosted runner has no interactive session, so every removal here is silent"],
      ["login item: a replaced Run value keeps its command after the removal", "the NSIS template of the pinned CLI deletes the Run value OwnMCP by name, and the template change comes with the PR 1.5 packages"],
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
    scheme: async () => (await run(["plutil", "-extract", "CFBundleURLTypes", "json", "-o", "-", path.join(app, "Contents", "Info.plist")])).stdout,
    opener: (url) => ["open", url],
    cold: (url, stderr) => ["open", "--stderr", stderr, url],
    open: [
      ["removal: a person quits from the tray, the exit is verified and the bundle goes to the Trash", "a hosted Mac has no person at the menu bar, so the harness ends the shell by signal and moves the bundle"],
      ["removal: a move of the live bundle in Finder gives no exit receipt", "the harness ends the shell before each move, and a hosted Mac has no Finder session"],
      ["deep link: LaunchServices drops the scheme of the removed bundle", "LaunchServices keeps a moved bundle's registration until it rescans, and the plan reports such a stale entry"],
    ],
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

const client = path.join(os.homedir(), ".claude.json");

const seed = (target: Target): Seeded => {
  const entry = { type: "stdio", command: target.engine, args: ["stdio"], env: {} };
  if (!fs.existsSync(client)) fs.writeFileSync(client, JSON.stringify({ mcpServers: { ownmcp: entry } }));
  const config: unknown = JSON.parse(fs.readFileSync(client, "utf8"));
  const registered =
    typeof config === "object" && config !== null && "mcpServers" in config && typeof config.mcpServers === "object" && config.mcpServers !== null && "ownmcp" in config.mcpServers && JSON.stringify(config.mcpServers.ownmcp) === JSON.stringify(entry);
  if (!registered) throw new Error(`${client} holds no Claude Code entry for ${target.engine}.`);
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

type Check = readonly [string, () => Promise<Outcome>];

const ordinary = (target: Target): Removal => ({ label: "the removal", remove: target.remove });

const removal = async (label: string, target: Target, seeded: Seeded, how: Removal, afterRemoval: readonly Check[] = []) => {
  const { control } = target;
  const purged = how === target.thorough;
  const kept = purged ? [] : (control?.conffiles ?? []);
  const removed = await settled(within(how.remove(), long, `The removal in the ${label} case`));
  await row(`${label}: ${how.label} takes the payload within ${long / 1000} s`, async () => {
    if (removed instanceof Error) return fail(removed.message);
    const left = target.payload.filter((file) => fs.existsSync(file) && !kept.includes(file));
    return verdict(removed.exitCode === 0 && target.payload.length > 0 && left.length === 0, `${shown(removed)}, ${target.payload.length} payload files, kept conffiles ${JSON.stringify(kept)}, left ${JSON.stringify(left)}`);
  });
  if (control !== undefined) {
    await row(`${label}: ${how.label} ${purged ? "takes" : "keeps"} the declared conffiles`, async () => {
      const present = control.conffiles.filter((file) => fs.existsSync(file));
      return verdict(present.length === (purged ? 0 : control.conffiles.length), `declared ${JSON.stringify(control.conffiles)}, present ${JSON.stringify(present)}`);
    });
  }
  for (const [name, check] of afterRemoval) await row(`${label}: ${name}`, check);
  await row(`${label}: the per-user value and the Claude Code entry keep their bytes after the removal`, async () => {
    const lost = changed(seeded);
    return verdict(lost.length === 0, `changed or missing ${JSON.stringify(lost)}`);
  });
  const again = await target.install();
  await row(`${label}: the reinstall brings the payload back, and the per-user value and the Claude Code entry keep their bytes`, async () => {
    const lost = changed(seeded);
    const missing = [...target.payload, target.shell, target.engine].filter((file) => !fs.existsSync(file));
    return verdict(again.exitCode === 0 && missing.length === 0 && lost.length === 0, `reinstall ${shown(again)}, missing payload ${JSON.stringify(missing)}, changed or missing ${JSON.stringify(lost)}`);
  });
};

const loginItemCase = async (target: Target) => {
  const shell = await launch(target);
  const seeded = seed(target);
  const command = target.shell.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = new RegExp(`${command}(?=["'\\s<]|$)`, process.platform === "win32" ? "im" : "m");
  await row("login item: the engine's settings command writes a login entry whose command is the installed shell", async () => {
    const set = await run([target.engine, "cli", "settings", "set", "--autostart", "true", "--json"], { timeoutMs: 30_000 });
    const entry = await target.loginItem();
    return verdict(set.exitCode === 0 && names.test(entry), `settings ${shown(set)} ${set.stdout.trim()}, entry ${JSON.stringify(entry.trim())}`);
  });
  if (process.platform === "win32") await row("login item: the unelevated app writes the entry to HKCU", async () => open("the hosted runner is elevated, so the entry lands in HKLM"));
  await row("login item: a login starts the shell in the background", async () => open("a hosted runner offers no fresh login session"));
  await shell.stop();
  await removal("login item", target, seeded, ordinary(target), [
    ["the app-written login entry after the removal", async () => open(`entry ${JSON.stringify((await target.loginItem()).trim())}; which entries the removal owns comes with the PR 1.5 packages`)],
  ]);
};

const declared = /^MimeType=.*x-scheme-handler\/ownmcp/m;

const after = (lines: readonly string[], from: number, prefix: string) => lines.slice(from).filter((line) => line.startsWith(prefix));

const numbers = (lines: readonly string[], prefix: string) => lines.map((line) => line.slice(prefix.length).split(" ")[0] ?? "");

const delivered = async (shell: Shell, urls: readonly string[], spawn: () => Promise<Error | number>) => {
  const from = shell.lines.length;
  const last = new URL(urls.at(-1) ?? "");
  const destination = `shown /${last.host}${last.pathname}`;
  const exited = await spawn();
  const settledAll = await until(async () => {
    const admitted = numbers(after(shell.lines, from, "admitted "), "admitted ");
    const retired = numbers(after(shell.lines, from, "retired "), "retired ");
    return admitted.length >= urls.length && admitted.every((number) => retired.includes(number)) && after(shell.lines, from, destination).length > 0;
  }, 30_000, "The admissions, retirements and the shown destination").then(
    () => true,
    () => false,
  );
  await Bun.sleep(1_000);
  const admitted = numbers(after(shell.lines, from, "admitted "), "admitted ");
  const retired = numbers(after(shell.lines, from, "retired "), "retired ");
  const once = admitted.length === urls.length && retired.length === urls.length && admitted.every((number) => retired.includes(number));
  return verdict(settledAll && once, `${exited instanceof Error ? exited.message : `exit ${exited}`}, ${admitted.length} admitted and ${retired.length} retired for ${urls.length} links, expected ${JSON.stringify(destination)}, shell stderr ${JSON.stringify(shell.lines.slice(from).slice(-10))}`);
};

const shells = async (target: Target) => {
  const found = await run(["pgrep", "-x", path.basename(target.shell)]);
  if (found.exitCode > 1) throw new Error(`The process lookup failed: ${shown(found)}`);
  return found.stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : [Number(line.trim())]));
};

const coldStart = async (target: Target, cold: (url: string, stderr: string) => readonly string[]) => {
  const before = await shells(target);
  if (before.length > 0) throw new Error(`Shells ${JSON.stringify(before)} ran before the cold link.`);
  const stderr = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-cold-")), "stderr.log");
  const shell: Shell = {
    get lines() {
      return read(stderr).split(/\r?\n/).filter((line) => line !== "");
    },
    stop: async () => {
      for (const pid of await shells(target)) await stopPid(pid);
    },
  };
  await row("deep link: a link that starts the shell through the system is admitted once, retired and shown", () =>
    delivered(shell, [link], () => settled(within(Bun.spawn([...cold(link, stderr)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited, 30_000, "The opener's exit"))),
  );
  await shell.stop();
};

const deepLinkCase = async (target: Target) => {
  await row("deep link: the installed scheme registration names the installed shell and passes the URL", async () => {
    const scheme = await target.scheme();
    const passes = process.platform === "linux" ? /^Exec=.*%[uU]/m.test(scheme) && declared.test(scheme) : process.platform === "win32" ? scheme.includes("ownmcp.exe") && scheme.includes("%1") : scheme.includes('"ownmcp"');
    return verdict(passes, JSON.stringify(scheme.trim()));
  });
  if (target.cold !== undefined) await coldStart(target, target.cold);
  const shell = await launch(target);
  const seeded = seed(target);
  await row("deep link: a link opened through the system is admitted once, retired and shown by the running shell", () =>
    delivered(shell, [link], () => settled(within(Bun.spawn([...target.opener(link)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited, 30_000, "The opener's exit"))),
  );
  const { launcher } = target;
  if (launcher !== undefined) {
    await row("deep link: two links in one launch through the desktop entry are admitted once each and retired, and the second is shown", () =>
      delivered(shell, pair, () => settled(within(Bun.spawn([...launcher(pair)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited, 30_000, "The launcher's exit"))),
    );
  }
  await shell.stop();
  const checks: readonly Check[] =
    process.platform === "darwin"
      ? []
      : [
          [
            "the scheme registration is gone after the removal",
            async () => {
              const scheme = await target.scheme();
              return verdict(!scheme.includes(target.shell) && !declared.test(scheme) && !scheme.includes("OwnMCP.desktop"), JSON.stringify(scheme.trim()));
            },
          ],
        ];
  await removal("deep link", target, seeded, target.thorough ?? ordinary(target), checks);
};

const hold = async (engine: string) => {
  const shim = Bun.spawn([engine, "stdio"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  tracked(shim.pid);
  void shim.stdin.write(requestLines(["server/discover"]));
  void shim.stdin.flush();
  const reader = shim.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const firstLine = async () => {
    let text = "";
    while (!text.includes("\n") && text.length < 1_000_000) {
      const { value, done } = await reader.read();
      if (done) break;
      text += value;
    }
    return text.split("\n")[0] ?? "";
  };
  const line = await settled(within(firstLine(), 15_000, `The discovery reply of ${engine}`));
  const answered = async () => {
    if (line instanceof Error) return fail(line.message);
    const reply: unknown = JSON.parse(line);
    const ok = typeof reply === "object" && reply !== null && "id" in reply && reply.id === 1 && "result" in reply && !("error" in reply);
    return verdict(ok, JSON.stringify(line.slice(0, 200)));
  };
  return { shim, answered };
};

const sameNamedOutside = (engine: string) => {
  const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-outside-")), path.basename(engine));
  fs.copyFileSync(process.execPath, copy);
  const waiting = Bun.spawn([copy, "-e", "setTimeout(() => {}, 600_000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  tracked(waiting.pid);
  return waiting;
};

const running = (processes: readonly { readonly exitCode: number | null }[]) => processes.every((child) => child.exitCode === null);

const ended = (processes: readonly { readonly exitCode: number | null }[]) =>
  until(async () => processes.every((child) => child.exitCode !== null), 30_000, "The exits").then(
    () => true,
    () => false,
  );

const heldShimCase = async (target: Target) => {
  const shell = await launch(target);
  const seeded = seed(target);
  const { shim, answered } = await hold(target.engine);
  const outside = process.platform === "win32" ? sameNamedOutside(target.engine) : undefined;
  await row("held shim: the installed stdio command answers discovery to a client that keeps it open", answered);
  await row("held shim: the shim and any same-named process outside the install directory still run right before the removal", async () =>
    verdict(running([shim, ...(outside === undefined ? [] : [outside])]), `shim exit ${shim.exitCode}, outside exit ${outside?.exitCode}`),
  );
  const how = process.platform === "darwin" ? { label: "the removal after the shell ends", remove: () => shell.stop().then(() => target.remove()) } : ordinary(target);
  await removal("held shim", target, seeded, how);
  if (outside !== undefined) {
    await row("held shim: the removal and the reinstall stop no same-named engine outside the install directory", async () =>
      verdict(outside.exitCode === null, `outside process exit ${outside.exitCode}, installed shim exit ${shim.exitCode}`),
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
  const { shim, answered } = await hold(target.engine);
  await row("held engine without the app: the engine answers discovery through a held shim", answered);
  await row("held engine without the app: the engine and its shim still run right before the removal", async () =>
    verdict(running([engine, shim]), `engine exit ${engine.exitCode}, shim exit ${shim.exitCode}`),
  );
  await removal("held engine without the app", target, seeded, ordinary(target), [
    ["the removal ends the installed engine and its shim", async () => verdict(await ended([engine, shim]), `engine exit ${engine.exitCode}, shim exit ${shim.exitCode}`)],
  ]);
};

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness installs and removes the native package, so it runs only on a disposable CI runner (CI=true).");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target = await factory(path.resolve(process.argv[2] ?? "apps/desktop/target/release/bundle"));
  onFinish(async () => {
    await target.remove();
  });
  const { control } = target;
  if (control !== undefined) {
    await row("package: the DEB declares its conffiles and maintainer scripts", async () => verdict(true, `conffiles ${JSON.stringify(control.conffiles)}, maintainer scripts ${JSON.stringify(control.scripts)}`));
  }
  for (const [name, reason] of target.open) await row(name, async () => open(reason));
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  await loginItemCase(target);
  await deepLinkCase(target);
  await heldShimCase(target);
  if (process.platform === "win32") await heldEngineCase(target);
});
