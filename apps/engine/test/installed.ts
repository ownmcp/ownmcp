import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { guides } from "./guides.ts";
import { fail, onFinish, open, type Outcome, requestLines, row, run, script, stopPid, tracked, until, verdict, within } from "./harness.ts";
import { version } from "../src/version.ts";
import { stdioIn } from "./stdio-arguments.ts";
import { long, type Removal, read, shown, type Startup, type Target, targets } from "./installed-targets.ts";

const link = "ownmcp://integration/github";
const pair = ["ownmcp://integration/notion", "ownmcp://integration/linear"] as const;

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
  if (!fs.existsSync(client)) {
    fs.writeFileSync(client, JSON.stringify({ mcpServers: { ownmcp: entry } }));
    onFinish(async () => fs.rmSync(client, { force: true }));
  }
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
    const missing = [...target.payload, target.shell, target.engine, target.command, target.stdio].filter((file) => !fs.existsSync(file));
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

const repairCase = (target: Target) =>
  row(`repair: ${target.repair} holds the release, the target and each line of the installed engine's first repair`, async () => {
    const text = read(target.repair);
    const lines = text.split(/\r?\n/).filter((line) => line !== "");
    const help = await run([target.engine, "doctor", "--help"], { timeoutMs: 30_000 });
    const shownLines = help.stdout.split(/\r?\n/).map((line) => line.trim());
    const missing = lines.filter((line) => !shownLines.includes(line));
    const heading = `OwnMCP ${version} for ${target.release}: first repair`;
    return verdict(
      help.exitCode === 0 && lines[0] === heading && missing.length === 0 && shownLines.some((line) => line.endsWith(` for ${target.release}.`)),
      `first line ${JSON.stringify(lines[0] ?? null)}, expected ${JSON.stringify(heading)}, help ${shown(help)}, lines missing from help ${JSON.stringify(missing)}`,
    );
  });

const guidesCase = async (target: Target) => {
  for (const { name, bytes } of guides) {
    await row(`guides: ${path.join(target.guides, name)} has the bytes of its source`, async () => {
      const file = path.join(target.guides, name);
      const installed = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
      return verdict(installed?.equals(bytes) === true, `${installed?.length ?? "no"} bytes installed, ${bytes.length} bytes in the source`);
    });
  }
};

const startupCase = async (target: Target, startup: Startup) => {
  const cases = [
    { label: "login item, own Run value", check: "the removal deletes the Run value that names the installed shell", command: `${target.shell} --background`, kept: false },
    { label: "login item, replaced Run value", check: "a replaced Run value keeps its command after the removal", command: `${path.join(os.tmpdir(), "elsewhere", "other.exe")} --background`, kept: true },
  ];
  for (const { label, check, command, kept } of cases) {
    const seeded = seed(target);
    const written = await startup.write(command);
    if (written.exitCode !== 0) throw new Error(`The Run value was not written: ${shown(written)}`);
    await removal(label, target, seeded, ordinary(target), [
      [
        check,
        async () => {
          const left = await startup.read();
          return verdict(left === (kept ? command : ""), `before ${JSON.stringify(command)}, after ${JSON.stringify(left)}`);
        },
      ],
    ]);
    await startup.clear();
  }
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

const pidsOf = async (file: string) => {
  const found = await run(["pgrep", "-x", path.basename(file)]);
  if (found.exitCode > 1) throw new Error(`The process lookup failed: ${shown(found)}`);
  return found.stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : [Number(line.trim())]));
};

const coldStart = async (target: Target, cold: (url: string, stderr: string) => readonly string[]) => {
  const before = await pidsOf(target.shell);
  if (before.length > 0) throw new Error(`Shells ${JSON.stringify(before)} ran before the cold link.`);
  const stderr = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-cold-")), "stderr.log");
  const shell: Shell = {
    get lines() {
      return read(stderr).split(/\r?\n/).filter((line) => line !== "");
    },
    stop: async () => {
      for (const pid of await pidsOf(target.shell)) await stopPid(pid);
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
    const passes = process.platform === "linux" ? /^Exec=.*%[uU]/m.test(scheme) && declared.test(scheme) : process.platform === "win32" ? scheme.includes("ownmcp-desktop.exe") && scheme.includes("%1") : scheme.includes('"ownmcp"');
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
              return verdict(!scheme.includes(target.shell) && !declared.test(scheme) && !scheme.includes("ownmcp.desktop"), JSON.stringify(scheme.trim()));
            },
          ],
        ];
  await removal("deep link", target, seeded, target.thorough ?? ordinary(target), checks);
};

const hold = async (engine: string) => {
  const shim = Bun.spawn([engine, ...stdioIn(process.env)], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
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

type Spawned = Pick<Bun.Subprocess, "exitCode" | "signalCode">;

const alive = ({ exitCode, signalCode }: Spawned) => exitCode === null && signalCode === null;

const endOf = ({ exitCode, signalCode }: Spawned) => signalCode ?? exitCode;

const running = (processes: readonly Spawned[]) => processes.every(alive);

const ended = (processes: readonly Spawned[]) =>
  until(async () => !processes.some(alive), 30_000, "The exits").then(
    () => true,
    () => false,
  );

const heldShimCase = async (target: Target) => {
  const shell = await launch(target);
  const seeded = seed(target);
  const { shim, answered } = await hold(target.engine);
  const outside = process.platform === "darwin" ? undefined : sameNamedOutside(target.engine);
  await row("held shim: the installed stdio command answers discovery to a client that keeps it open", answered);
  const { update } = target;
  if (update !== undefined) {
    await row("held shim: an update over the installed version ends neither the app, its engine nor the shim", async () => {
      const before = { shell: await pidsOf(target.shell), engine: await pidsOf(target.engine) };
      const updated = await update();
      const later = { shell: await pidsOf(target.shell), engine: await pidsOf(target.engine) };
      return verdict(updated.exitCode === 0 && before.shell.length === 1 && isDeepStrictEqual(before, later), `${shown(updated)}, processes before ${JSON.stringify(before)}, after ${JSON.stringify(later)}`);
    });
  }
  await row("held shim: the shim and any same-named process outside the install directory still run right before the removal", async () =>
    verdict(running([shim, ...(outside === undefined ? [] : [outside])]), `shim end ${endOf(shim)}, outside end ${outside === undefined ? undefined : endOf(outside)}`),
  );
  const how = process.platform === "darwin" ? { label: "the removal after the shell ends", remove: () => shell.stop().then(() => target.remove()) } : ordinary(target);
  const gone: readonly Check[] = [
    [
      "the removal ends the app, its engine and the shim",
      async () => {
        const left = [...(await pidsOf(target.shell)), ...(await pidsOf(target.engine))].filter((pid) => pid !== outside?.pid);
        return verdict((await ended([shim])) && left.length === 0, `app and engine processes left ${JSON.stringify(left)}, shim end ${endOf(shim)}`);
      },
    ],
  ];
  await removal("held shim", target, seeded, how, process.platform === "linux" ? gone : []);
  if (outside !== undefined) {
    await row("held shim: the removal and the reinstall stop no same-named engine outside the install directory", async () =>
      verdict(alive(outside), `outside process end ${endOf(outside)}, installed shim end ${endOf(shim)}`),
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
    verdict(running([engine, shim]), `engine end ${endOf(engine)}, shim end ${endOf(shim)}`),
  );
  await removal("held engine without the app", target, seeded, ordinary(target), [
    ["the removal ends the installed engine and its shim", async () => verdict(await ended([engine, shim]), `engine end ${endOf(engine)}, shim end ${endOf(shim)}`)],
  ]);
};

const modes: Readonly<Record<string, readonly string[]>> = { quiet: ["/S"], passive: ["/P"], basicUi: [] };

const updateCase = async (target: Target, setup: string) => {
  const mode: string = JSON.parse(read(path.resolve("apps/desktop/src-tauri/tauri.conf.json"))).plugins.updater.windows.installMode;
  const flags = [...(modes[mode] ?? []), "/UPDATE", "/R", "/ARGS"];
  await row(`update: the ${mode} update over the installed version shows no window and starts the shell again`, async () => {
    const watch = `$p = Start-Process -FilePath '${setup}' -ArgumentList '${flags.join("','")}' -PassThru; $shown = 0; while (-not $p.HasExited) { $p.Refresh(); if ($p.MainWindowHandle -ne 0) { $shown++ }; Start-Sleep -Milliseconds 50 }; "$($p.ExitCode) $shown"`;
    const ran = await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", watch], { timeoutMs: long });
    const [exit, windows] = ran.stdout.trim().split(" ");
    const find = `@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${target.shell}' } | ForEach-Object { $_.ProcessId })`;
    let started: readonly number[] = [];
    await until(
      async () => {
        started = (await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", find])).stdout.split(/\s+/).filter((pid) => pid !== "").map(Number);
        return started.length > 0;
      },
      60_000,
      "The shell started by the update",
    ).catch(() => undefined);
    for (const pid of started) await stopPid(pid);
    return verdict(exit === "0" && windows === "0" && started.length === 1, `flags ${JSON.stringify(flags)}, installer exit ${exit}, polls with a window ${windows}, shells started ${JSON.stringify(started)}, ${shown(ran)}`);
  });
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
  await repairCase(target);
  await guidesCase(target);
  await loginItemCase(target);
  if (target.startup !== undefined) await startupCase(target, target.startup);
  await deepLinkCase(target);
  await heldShimCase(target);
  if (process.platform === "win32") await heldEngineCase(target);
  if (target.setup !== undefined) await updateCase(target, target.setup);
});
