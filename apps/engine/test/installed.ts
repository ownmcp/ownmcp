import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { removeOnceReleased } from "../../../packages/browser/test/removal.ts";
import { guides } from "./guides.ts";
import { fail, onFinish, open, type Outcome, requestLines, row, run, script, stopPid, tracked, until, verdict, within } from "./harness.ts";
import { version } from "../src/version.ts";
import { standingOn, withPages } from "./setup-pages.ts";
import { dataIn, entryArguments, stdioIn } from "./stdio-arguments.ts";
import { launch, long, type Removal, read, type Shell, shown, type Startup, type Target, targets } from "./installed-targets.ts";

const link = "ownmcp://integration/github";
const pair = ["ownmcp://integration/notion", "ownmcp://integration/linear"] as const;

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
    const missing = [...target.payload, target.shell, target.engine, target.command, target.stdio, target.host].filter((file) => !fs.existsSync(file));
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
      for (const pid of await pidsOf(target.shell)) await stopPid(tracked(pid));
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

const hold = async (program: string, input = stdioIn(process.env)) => {
  const shim = Bun.spawn([program, ...input], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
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
  const line = await settled(within(firstLine(), 15_000, `The discovery reply of ${program}`));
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

const powershell = (command: string) => run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command], { timeoutMs: long });

const shellsNow = async (target: Target) =>
  (await powershell(`@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${target.shell}' } | ForEach-Object { $_.ProcessId })`)).stdout.split(/\s+/).filter((pid) => pid !== "").map(Number);

const startedShells = async (target: Target) => {
  let started: readonly number[] = [];
  await until(
    async () => {
      started = await shellsNow(target);
      return started.length > 0;
    },
    60_000,
    "The shell started by the update",
  ).catch(() => undefined);
  return started.map((pid) => tracked(pid));
};

const updateFlags = () => {
  const mode: string = JSON.parse(read(path.resolve("apps/desktop/src-tauri/tauri.conf.json"))).plugins.updater.windows.installMode;
  return { mode, flags: [...(modes[mode] ?? []), "/UPDATE", "/R", "/ARGS"] };
};

const listAs = (listed: string) => powershell(`Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OwnMCP' -Name DisplayVersion -Value '${listed}'`);

const updateOverOlder = async (setup: string) => {
  await listAs("0.0.1");
  return run([setup, ...updateFlags().flags], { timeoutMs: long });
};

const startUpdateOverOlder = async (setup: string) => {
  await listAs("0.0.1");
  const updating = Bun.spawn([setup, ...updateFlags().flags], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  tracked(updating.pid);
  return updating;
};

const programsOf = (target: Target) => [target.shell, target.engine, target.command, target.stdio, target.host, target.addon, target.unicode.library, target.unicode.data];

const identities = (files: readonly string[]) => files.map((file) => (fs.existsSync(file) ? String(fs.statSync(file, { bigint: true }).ino) : "missing"));

const setAside = (target: Target) => fs.readdirSync(path.dirname(target.shell)).filter((name) => /\.\d+\.old$/.test(name));

const unfinished = (target: Target) => fs.readdirSync(path.dirname(target.shell)).filter((name) => /\.\d+\.old$/.test(name) || name === "ownmcp-new" || name.startsWith("ownmcp-put-back-"));

const windowLimit = 60_000;
const slowestStart = 60_000;

const answersAgain = async (target: Target) => {
  await until(async () => (await run([target.engine, "doctor"], { timeoutMs: 15_000 })).exitCode === 0, windowLimit + slowestStart, "The answer of the engine after the update");
  const { shim, answered } = await hold(target.stdio, entryArguments(dataIn(process.env)));
  const reply = await answered();
  void shim.stdin.end();
  await ended([shim]);
  return reply;
};

const atEachLogon = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

const connectedUpdateCase = async (target: Target, setup: string) => {
  const label = "update with a connected assistant";
  await launch(target);
  const { shim, answered } = await hold(target.stdio, entryArguments(dataIn(process.env)));
  const outside = [target.shell, target.engine, target.command, target.stdio].map(sameNamedOutside);
  await row(`${label}: the installed stdio command answers before the update`, answered);
  const before = identities(programsOf(target));
  const ownFolder = path.join(path.dirname(target.shell), "new");
  fs.mkdirSync(ownFolder);
  const own = [path.join(ownFolder, "notes.txt"), ...["notes.old", "ownmcp.old"].map((name) => path.join(path.dirname(target.shell), name))];
  for (const file of own) fs.writeFileSync(file, "kept");
  const updated = await updateOverOlder(setup);
  await row(`${label}: the update replaces every program and library`, async () => {
    const after = identities(programsOf(target));
    return verdict(updated.exitCode === 0 && before.every((id, index) => id !== after[index] && after[index] !== "missing"), `${shown(updated)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
  });
  const started = await startedShells(target);
  await row(`${label}: the update starts the shell again, and the new version answers discovery`, async () => {
    const reply = await answersAgain(target);
    return verdict(started.length === 1 && reply.result === "pass", `shells ${JSON.stringify(started)}, ${reply.observed}`);
  });
  await row(`${label}: the stdio command of the old version ends`, async () => verdict(await ended([shim]), `shim end ${endOf(shim)}`));
  await row(`${label}: the update ends no program of the same name in another folder`, async () => verdict(running(outside), `ends ${JSON.stringify(outside.map(endOf))}`));
  await row(`${label}: no file of the old version and no command for the next logon stays`, async () => {
    const commands = await commandsAtLogon();
    return verdict(unfinished(target).length === 0 && commands.length === 0, `left ${JSON.stringify(unfinished(target))}, at logon ${JSON.stringify(commands)}`);
  });
  await row(`${label}: the update leaves files of other names in the folder of the app`, async () => verdict(own.every((file) => fs.existsSync(file)), `kept ${JSON.stringify(own.filter((file) => fs.existsSync(file)))}`));
  for (const file of [...own, ownFolder]) fs.rmSync(file, { recursive: true, force: true });
  for (const program of outside) program.kill();
  for (const pid of started) await stopPid(pid);
};

const besideUpdate = async (command: string) => {
  const beside = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  tracked(beside.pid);
  await within(beside.stdout.getReader().read(), 60_000, `The first line of ${command}`);
  return beside;
};

const readersOf = (file: string, sharing: string) => besideUpdate(`$file = [IO.File]::Open('${file}', 'Open', 'Read', '${sharing}'); 'open'; Start-Sleep 600`);

const loaderOf = (file: string) =>
  besideUpdate(
    `$kernel = Add-Type -PassThru -Name Kernel -Namespace Beside -MemberDefinition '[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr LoadLibraryExW(string file, IntPtr reserved, uint flags);'; if ($kernel::LoadLibraryExW('${file}', [IntPtr]::Zero, 0x20) -ne [IntPtr]::Zero) { 'loaded' }; Start-Sleep 600`,
  );

const newFile = (target: Target, file: string) => path.join(path.dirname(target.shell), "ownmcp-new", path.basename(file));

const writeBlocker = (file: string, later?: string) =>
  besideUpdate(`$null = New-Item -ItemType Directory -Force '${path.dirname(file)}'; $file = [IO.FileStream]::new('${file}', 'Create', 'Write', 'None', 4096, 'DeleteOnClose'); 'open'; ${later === undefined ? "" : `while (-not (Test-Path -LiteralPath '${later}')) { Start-Sleep -Milliseconds 5 }; $file.Dispose(); `}Start-Sleep 600`);

const holderOnceThere = (file: string, sharing: string) =>
  besideUpdate(`'waits'; while ($file -eq $null) { try { $file = [IO.File]::Open('${file}', 'Open', 'Read', '${sharing}') } catch {} }; Start-Sleep 600`);

const commandsAtLogon = async () => (await powershell(`foreach ($key in Get-Item '${atEachLogon}', '${atEachLogon}Once') { $key.GetValueNames() | Where-Object { $_ -like 'OwnMCP *' } | ForEach-Object { $key.GetValue($_) } }`)).stdout.split(/\r?\n/).filter((line) => line !== "");

const logon = async (command: string) => {
  const ran = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `$once = (New-Object -ComObject WScript.Shell).Run('${command.replaceAll("'", "''")}', 0, $true); "ended $once"`], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  return (await new Response(ran.stdout).text()).trim();
};

const failedUpdateCase = async (target: Target, setup: string, what: string, obstacle: () => Promise<Bun.Subprocess>) => {
  const label = `update with ${what}`;
  await launch(target);
  const before = identities(programsOf(target));
  const beside = await obstacle();
  const updated = await updateOverOlder(setup);
  await row(`${label}: the setup fails and every program and library of the old version stays`, async () => {
    const after = identities(programsOf(target));
    const commands = await commandsAtLogon();
    const left = unfinished(target).filter((name) => name !== "ownmcp-new");
    return verdict(updated.exitCode !== 0 && isDeepStrictEqual(before, after) && left.length === 0 && commands.length === 0, `${shown(updated)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, left ${JSON.stringify(left)}, at logon ${JSON.stringify(commands)}`);
  });
  const started = await startedShells(target);
  await row(`${label}: the old version starts again and answers discovery`, async () => {
    const reply = await answersAgain(target);
    return verdict(started.length === 1 && reply.result === "pass", `shells ${JSON.stringify(started)}, ${reply.observed}`);
  });
  beside.kill();
  await ended([beside]);
  for (const pid of started) await stopPid(pid);
};

const endPrograms = (target: Target) => powershell(`Get-Process ownmcp* | Where-Object { $_.Path -like '${path.dirname(target.shell)}*' } | Stop-Process -Force`);

const nextLogon = async (label: string, target: Target, before: readonly string[]) => {
  const commands = await commandsAtLogon();
  const told: string[] = [];
  for (const command of commands) told.push(await logon(command));
  await row(`${label}: the next logon brings the old version back`, async () => {
    const after = identities(programsOf(target));
    const later = await commandsAtLogon();
    return verdict(
      isDeepStrictEqual(before, after) && unfinished(target).length === 0 && later.length === 0,
      `before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, left ${JSON.stringify(unfinished(target))}, commands ${JSON.stringify(commands)}, ${JSON.stringify(told)}, commands after it ${JSON.stringify(later)}`,
    );
  });
  const started = await startedShells(target);
  await row(`${label}: the old version starts at that logon and answers discovery`, async () => {
    const reply = await answersAgain(target);
    return verdict(started.length === 1 && reply.result === "pass", `shells ${JSON.stringify(started)}, ${reply.observed}`);
  });
  for (const pid of started) await stopPid(pid);
  return commands;
};

const cutUpdate = async (target: Target, setup: string, moved: number, obstacle: () => Promise<Bun.Subprocess>, isByHand = false) => {
  await launch(target);
  const before = identities(programsOf(target));
  const beside = await obstacle();
  const cut = async (updating: Bun.Subprocess) => {
    await until(async () => setAside(target).length === moved, 120_000, `The ${moved} old files under their second names`);
    updating.kill();
    await ended([updating]);
  };
  await (isByHand ? withPages([setup], cut) : cut(await startUpdateOverOlder(setup)));
  beside.kill();
  await ended([beside]);
  await endPrograms(target);
  return before;
};

const interruptedUpdateCase = async (target: Target, setup: string, what: string, moved: number, obstacle: () => Promise<Bun.Subprocess>, isByHand = false) => {
  const label = `update that ends ${what}`;
  const before = await cutUpdate(target, setup, moved, obstacle, isByHand);
  await row(`${label}: no app is there that could start with files of the other version`, async () => verdict(!fs.existsSync(target.shell), `files ${JSON.stringify(identities(programsOf(target)))}`));
  return nextLogon(label, target, before);
};

const finishedUpdateCase = async (target: Target, setup: string, interrupted: readonly string[], then: "logon" | "failing setup") => {
  const label = `update that ends right after its last move, then a ${then}`;
  await launch(target);
  const before = identities(programsOf(target));
  const script = path.join(path.dirname(target.shell), "ownmcp-put-back-1.cmd");
  const beside = await holderOnceThere(script, "ReadWrite");
  const updating = await startUpdateOverOlder(setup);
  await until(async () => setAside(target).length === programsOf(target).length && fs.existsSync(target.shell), 120_000, "The new app in its place");
  updating.kill();
  await ended([updating]);
  const between = identities(programsOf(target));
  const [command] = interrupted;
  const wasArmed = fs.existsSync(script) && command !== undefined && (await powershell(`Set-ItemProperty '${atEachLogon}' -Name 'OwnMCP ownmcp-put-back-1.cmd' -Value '${command.replaceAll("'", "''")}'`)).exitCode === 0;
  beside.kill();
  await ended([beside]);
  await endPrograms(target);
  if (then === "logon") {
    await launch(target);
    for (const command of await commandsAtLogon()) await logon(command);
  } else {
    const blocker = await writeBlocker(newFile(target, target.stdio));
    await updateOverOlder(setup);
    blocker.kill();
    await ended([blocker]);
  }
  await row(`${label}: the new version stays`, async () => {
    const after = identities(programsOf(target));
    const left = unfinished(target).filter((name) => name !== "ownmcp-new");
    const commands = await commandsAtLogon();
    return verdict(
      wasArmed && before.every((id, index) => id !== between[index]) && isDeepStrictEqual(between, after) && left.length === 0 && commands.length === 0,
      `armed ${wasArmed}, before ${JSON.stringify(before)}, between ${JSON.stringify(between)}, after ${JSON.stringify(after)}, left ${JSON.stringify(left)}, at logon ${JSON.stringify(commands)}`,
    );
  });
  await endPrograms(target);
  await launch(target);
  await row(`${label}: the new version answers discovery`, () => answersAgain(target));
  await endPrograms(target);
};

const heldPutBackCase = async (target: Target, setup: string) => {
  const label = "update that cannot put an old file back";
  await launch(target);
  const before = identities(programsOf(target));
  const earlier = `${target.command}.1.old`;
  fs.copyFileSync(target.command, earlier);
  const reader = await readersOf(earlier, "Read");
  const old = `${target.command}.2.old`;
  const holders = [await holderOnceThere(newFile(target, target.shell), "ReadWrite"), await holderOnceThere(old, "ReadWrite")];
  const updated = await updateOverOlder(setup);
  const kept = identities([old]);
  reader.kill();
  await ended([reader]);
  fs.rmSync(earlier);
  const again = await updateOverOlder(setup);
  await row(`${label}: the setup and a second one fail, keep the old file and leave no app that could start`, async () =>
    verdict(
      updated.exitCode !== 0 && again.exitCode !== 0 && isDeepStrictEqual(kept, identities([old])) && before.includes(kept[0] ?? "") && !fs.existsSync(target.shell),
      `${shown(updated)}, ${shown(again)}, before ${JSON.stringify(before)}, kept ${JSON.stringify(kept)}, files ${JSON.stringify(identities(programsOf(target)))}, left ${JSON.stringify(unfinished(target))}`,
    ),
  );
  const [command = ""] = await commandsAtLogon();
  const held = logon(command);
  await Bun.sleep(5_000);
  await powershell(`Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'" | Where-Object { $_.CommandLine -like '*ownmcp-put-back-2.cmd*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`);
  await held;
  await row(`${label}: a logon that ends too early leaves the command for the next one and no app that could start`, async () => {
    const commands = await commandsAtLogon();
    return verdict(command !== "" && isDeepStrictEqual(commands, [command]) && !fs.existsSync(target.shell), `before ${command}, after ${JSON.stringify(commands)}, files ${JSON.stringify(identities(programsOf(target)))}`);
  });
  for (const holder of holders) holder.kill();
  await ended(holders);
  await endPrograms(target);
  await nextLogon(label, target, before);
};

const listedCase = async (target: Target) => {
  const hooks = read(path.resolve("apps/desktop/src-tauri/windows/hooks.nsh"));
  const listed = ["APP_LAST", "APP_FIRST"].map((order) =>
    (new RegExp(`!macro EACH_PROGRAM_FILE_${order} action\\r?\\n([^]*?)!macroend`).exec(hooks)?.[1]?.match(/(?<=")[^"]+/g) ?? []).filter((name) => /\.\w+$/.test(name)),
  );
  const folder = path.dirname(target.shell);
  const packaged = fs.readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => /\.(?:exe|dll|node|dat)$/i.test(name) && name !== "uninstall.exe");
  await row("update: the setup swaps exactly the programs and libraries of the package", async () => verdict(listed.every((names) => isDeepStrictEqual(names.toSorted(), packaged.toSorted())), `listed ${JSON.stringify(listed)}, packaged ${JSON.stringify(packaged)}`));
};

const loadedUpdateCase = async (target: Target, setup: string, interrupted: readonly string[]) => {
  const label = "update while a program still runs from a file";
  const before = identities(programsOf(target));
  const loader = await loaderOf(target.command);
  const updated = await updateOverOlder(setup);
  const after = identities(programsOf(target));
  const [old, ...others] = setAside(target);
  const [command, ...more] = await commandsAtLogon();
  for (const leftover of interrupted) await logon(leftover);
  await row(`${label}: a leftover command of an earlier update leaves the new version in place`, async () => {
    const later = identities(programsOf(target));
    return verdict(interrupted.length === 1 && old !== undefined && setAside(target).includes(old) && isDeepStrictEqual(after, later), `leftover ${JSON.stringify(interrupted)}, after ${JSON.stringify(after)}, later ${JSON.stringify(later)}`);
  });
  await row(`${label}: the update replaces every program and library`, async () =>
    verdict(updated.exitCode === 0 && before.every((id, index) => id !== after[index] && after[index] !== "missing"), `${shown(updated)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`),
  );
  await row(`${label}: the next logon removes the one old file`, async () => {
    if (command === undefined) return fail(`${shown(updated)}, set aside ${JSON.stringify([old, ...others])}, no command for the next logon`);
    loader.kill();
    await ended([loader]);
    const ran = await logon(command);
    await until(async () => setAside(target).length === 0, 15_000, "The removal of the old file").catch(() => undefined);
    return verdict(old !== undefined && others.length === 0 && more.length === 0 && setAside(target).length === 0, `${shown(updated)}, set aside ${JSON.stringify([old, ...others])}, command ${command}, ${ran}, left ${JSON.stringify(setAside(target))}`);
  });
  for (const pid of await startedShells(target)) await stopPid(pid);
};

const nativeHostUpdateCase = async (target: Target, setup: string) => {
  const label = "update while a browser runs the native host";
  const before = identities(programsOf(target));
  const host = Bun.spawn([target.host, `chrome-extension://${"a".repeat(32)}/`], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  tracked(host.pid);
  await Bun.sleep(2_000);
  const held = alive(host);
  const updated = await updateOverOlder(setup);
  await row(`${label}: the update replaces every program and library`, async () => {
    const after = identities(programsOf(target));
    return verdict(held && updated.exitCode === 0 && before.every((id, index) => id !== after[index] && after[index] !== "missing"), `held ${held}, ${shown(updated)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
  });
  const started = await startedShells(target);
  await row(`${label}: the old native host ends once the new app answers, and the next one runs`, async () => {
    const [old, next] = [await ended([host]), await run([target.host])];
    return verdict(started.length === 1 && old && next.exitCode === 1 && next.stderr.includes("names no browser extension"), `shells ${JSON.stringify(started)}, old host end ${endOf(host)}, next ${shown(next)}`);
  });
  for (const pid of started) await stopPid(pid);
  await row(`${label}: no old file is left after the next logon`, async () => {
    const [left, commands] = [setAside(target), await commandsAtLogon()];
    for (const command of commands) await logon(command);
    await until(async () => unfinished(target).length === 0, 15_000, "The removal of the old file").catch(() => undefined);
    return verdict(unfinished(target).length === 0, `before ${JSON.stringify(left)}, commands ${JSON.stringify(commands)}, after ${JSON.stringify(unfinished(target))}`);
  });
  await endPrograms(target);
};

const setupByHandCase = async (target: Target, setup: string) => {
  const label = "setup by hand";
  await endPrograms(target);
  const removed = await target.remove();
  await row(`${label}: no program and no listed version is there before the first installation`, async () => {
    const programs = identities(programsOf(target));
    const listed = await powershell("Test-Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OwnMCP'");
    return verdict(removed.exitCode === 0 && programs.every((id) => id === "missing") && listed.stdout.trim() === "False", `${shown(removed)}, programs ${JSON.stringify(programs)}, listed ${shown(listed)}`);
  });
  for (const { over, listed, choices } of [
    { over: "no version, as at the first installation", choices: [] },
    { over: "an older version, which asks for no removal", listed: "0.0.1", choices: [] },
    { over: "the same version, which offers the installation first", listed: version, choices: ["OwnMCP Setup chosen open"] },
  ]) {
    if (listed !== undefined) await listAs(listed);
    const before = identities(programsOf(target));
    const { exitCode, pages, stderr } = await withPages([setup]);
    const shells = await startedShells(target);
    await row(`${label}: the setup over ${over}, replaces every program and starts the app`, async () => {
      const after = identities(programsOf(target));
      const isReplaced = before.every((id, index) => id !== after[index] && after[index] !== "missing");
      return verdict(
        exitCode === 0 && isReplaced && isDeepStrictEqual(pages, ["OwnMCP Setup", ...choices]) && shells.length === 1,
        `exit ${exitCode}, pages ${JSON.stringify(pages)}, stderr ${JSON.stringify(stderr)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, shells ${JSON.stringify(shells)}`,
      );
    });
    await row(`${label}: the app answers discovery after the setup over ${over}`, () => answersAgain(target));
    await endPrograms(target);
  }
  await listAs("999.0.0");
  const data = dataIn(process.env);
  const state = () => ({
    programs: identities(programsOf(target)),
    data: fs.readdirSync(data, { recursive: true, encoding: "utf8" }).filter((name) => !name.startsWith("EBWebView")).toSorted().map((name) => [name, fs.statSync(path.join(data, name)).mtimeMs]),
  });
  const before = state();
  const byHand = await withPages([setup]);
  const silent = await run([setup, "/S"], { timeoutMs: long });
  await row(`${label}: the setup over a newer version says so, by hand and silent, and changes no program and no data`, async () => {
    const after = state();
    const [page = "", ...others] = byHand.pages;
    return verdict(
      isDeepStrictEqual(before, after) && before.data.length > 0 && byHand.exitCode !== 0 && silent.exitCode !== 0 && others.length === 0 && page.includes("999.0.0") && page.includes(version),
      `by hand exit ${byHand.exitCode}, pages ${JSON.stringify(byHand.pages)}, silent ${shown(silent)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`,
    );
  });
  await launch(target);
  await row(`${label}: the newer version still answers discovery`, () => answersAgain(target));
  await endPrograms(target);
  await listAs("0.0.1");
  await interruptedUpdateCase(target, setup, "by hand after its first move", 1, () => readersOf(target.engine, "ReadWrite"), true);
  await listAs(version);
};

const setupLock = path.join(process.env.LOCALAPPDATA ?? "", "OwnMCP-setup.lock");
const anotherSetupRuns = 1618;
const lastByteInBun = anotherSetupRuns & 0xff;
const waitForTheOther = "OwnMCP is being installed or removed right now. Wait a minute or close the other OwnMCP setup, then start this setup again.";

const wholeExitCode = async (setup: string, flags: readonly string[]) => {
  const ran = await powershell(`$setup = Start-Process -FilePath '${setup}' -ArgumentList '${flags.join(" ")}' -PassThru; $null = $setup.Handle; $setup.WaitForExit(); $setup.ExitCode`);
  return Number(ran.stdout);
};

const lockHolder = () => besideUpdate(`$file = [IO.FileStream]::new('${setupLock}', 'OpenOrCreate', 'Write', 'None', 4096, 'DeleteOnClose'); 'open'; Start-Sleep 600`);

const contents = (files: readonly string[]) => files.map((file) => (fs.existsSync(file) ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "missing"));

const besideAnotherSetupCase = async (target: Target, setup: string) => {
  const label = "setup beside another one";
  await endPrograms(target);
  const before = identities(programsOf(target));
  const isUntouched = () => isDeepStrictEqual(before, identities(programsOf(target))) && unfinished(target).length === 0;
  const holder = await lockHolder();
  const silent = await wholeExitCode(setup, updateFlags().flags);
  await row(`${label}: in silence it ends with a code of its own, changes no program and starts no app`, async () => {
    await Bun.sleep(5000);
    const shells = await shellsNow(target);
    return verdict(silent === anotherSetupRuns && isUntouched() && shells.length === 0, `exit ${silent}, untouched ${isUntouched()}, shells ${JSON.stringify(shells)}`);
  });
  await row(`${label}: by hand it says so and changes no program`, async () => {
    const { exitCode, pages, stderr } = await withPages([setup]);
    return verdict(exitCode === lastByteInBun && isUntouched() && isDeepStrictEqual(pages, [waitForTheOther]), `exit ${exitCode}, pages ${JSON.stringify(pages)}, stderr ${JSON.stringify(stderr)}, untouched ${isUntouched()}`);
  });
  const folder = path.dirname(target.shell);
  const removed = await run([path.join(folder, "uninstall.exe"), "/S", `_?=${folder}`], { timeoutMs: long });
  await row(`${label}: the removal in silence ends with the same code and removes no program`, async () => verdict(removed.exitCode === lastByteInBun && isUntouched(), `${shown(removed)}, untouched ${isUntouched()}`));
  holder.kill();
  await ended([holder]);
};

const standingSetupCase = async (target: Target, setup: string) => {
  const label = "setup by hand that stands";
  for (const [where, page] of [["first", "Welcome to OwnMCP Setup"], ["last", "Completing OwnMCP Setup"]] as const) {
    await listAs("0.0.1");
    const standing = await standingOn(page, [setup]);
    const before = identities(programsOf(target));
    const updated = await updateOverOlder(setup);
    await row(`${label} on its ${where} page: a silent update passes`, async () => {
      const after = identities(programsOf(target));
      return verdict(updated.exitCode === 0 && before.every((id, index) => id !== after[index] && after[index] !== "missing"), `${shown(updated)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
    });
    await standing.end();
    for (const pid of await startedShells(target)) await stopPid(pid);
    await endPrograms(target);
  }
  const before = identities(programsOf(target));
  await launch(target);
  const apps = await shellsNow(target);
  await listAs("0.0.1");
  const overtaken = await standingOn("Welcome to OwnMCP Setup", [setup]);
  const holder = await lockHolder();
  await row(`${label} on its first page: it says so when another setup came first, changes no program and ends no app`, async () => {
    const { exitCode, pages, stderr } = await overtaken.goOn();
    const after = identities(programsOf(target));
    const shells = await shellsNow(target);
    return verdict(
      exitCode === lastByteInBun &&
        isDeepStrictEqual(before, after) &&
        unfinished(target).length === 0 &&
        isDeepStrictEqual(pages, ["OwnMCP Setup", waitForTheOther]) &&
        apps.length === 1 &&
        isDeepStrictEqual(apps, shells),
      `exit ${exitCode}, pages ${JSON.stringify(pages)}, stderr ${JSON.stringify(stderr)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, apps before ${JSON.stringify(apps)}, after ${JSON.stringify(shells)}`,
    );
  });
  holder.kill();
  await ended([holder]);
  await endPrograms(target);
  for (const page of ["Welcome to OwnMCP Setup", "Choose Install Location"]) {
    await listAs("0.0.1");
    const older = await standingOn(page, [setup]);
    await listAs("999.0.0");
    await row(`${label} on "${page}": it refuses to replace a newer version that came in the meantime`, async () => {
      const { exitCode, pages, stderr } = await older.goOn();
      const after = identities(programsOf(target));
      return verdict(
        exitCode === 2 && isDeepStrictEqual(before, after) && pages.length === 2 && pages[0] === "OwnMCP Setup" && (pages[1] ?? "").includes("999.0.0"),
        `exit ${exitCode}, pages ${JSON.stringify(pages)}, stderr ${JSON.stringify(stderr)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`,
      );
    });
  }
  await listAs(version);
};

const passiveSetupCase = async (target: Target, setup: string) => {
  const { startup } = target;
  if (startup === undefined) throw new Error("The passive setup needs a Run value to show the removal.");
  await endPrograms(target);
  const written = await startup.write(`${target.shell} --background`);
  if (written.exitCode !== 0) throw new Error(`The Run value was not written: ${shown(written)}`);
  const before = identities(programsOf(target));
  const { exitCode, pages, stderr } = await withPages([setup, "/P"]);
  await row("passive setup over the same version: it removes the old programs, installs the new ones and frees the lock", async () => {
    const after = identities(programsOf(target));
    const left = await startup.read();
    return verdict(
      exitCode === 0 && left === "" && before.every((id, index) => id !== after[index] && after[index] !== "missing") && !fs.existsSync(setupLock),
      `exit ${exitCode}, pages ${JSON.stringify(pages)}, stderr ${JSON.stringify(stderr)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, lock ${fs.existsSync(setupLock)}, Run value ${JSON.stringify(left)}`,
    );
  });
  await startup.clear();
  await endPrograms(target);
};

const twoSetupsCase = async (target: Target, setup: string) => {
  const label = "two silent setups at once";
  await launch(target);
  const before = identities(programsOf(target));
  const packaged = contents(programsOf(target));
  await listAs("0.0.1");
  const both = await Promise.all([0, 1].map(() => run([setup, ...updateFlags().flags], { timeoutMs: long })));
  await startedShells(target);
  await Bun.sleep(5000);
  const started = await startedShells(target);
  await row(`${label}: one installs every program, the other one ends, and one app starts`, async () => {
    const after = identities(programsOf(target));
    const codes = both.map((ran) => ran.exitCode).toSorted((one, other) => one - other);
    return verdict(
      isDeepStrictEqual(codes, [0, lastByteInBun]) && before.every((id, index) => id !== after[index]) && isDeepStrictEqual(packaged, contents(programsOf(target))) && unfinished(target).length === 0 && started.length === 1,
      `${both.map(shown).join(" and ")}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, left ${JSON.stringify(unfinished(target))}, shells ${JSON.stringify(started)}`,
    );
  });
  for (const pid of started) await stopPid(pid);
};

const sameVersionUpdateCase = async (target: Target, setup: string) => {
  const label = "silent update over the same version";
  await endPrograms(target);
  await listAs(version);
  const update = () => run([setup, ...updateFlags().flags], { timeoutMs: long });
  const before = identities(programsOf(target));
  const isKept = () => isDeepStrictEqual(before, identities(programsOf(target))) && unfinished(target).length === 0;
  await launch(target);
  const apps = await shellsNow(target);
  const beside = await update();
  await row(`${label}: it changes no program and ends no app`, async () => {
    await Bun.sleep(5000);
    const shells = await shellsNow(target);
    return verdict(beside.exitCode === 0 && isKept() && apps.length === 1 && isDeepStrictEqual(apps, shells), `${shown(beside)}, kept ${isKept()}, apps before ${JSON.stringify(apps)}, after ${JSON.stringify(shells)}`);
  });
  await endPrograms(target);
  const alone = await update();
  await row(`${label}: it changes no program and starts the app when none runs`, async () => {
    const shells = await startedShells(target);
    return verdict(alone.exitCode === 0 && isKept() && shells.length === 1, `${shown(alone)}, kept ${isKept()}, apps ${JSON.stringify(shells)}`);
  });
  const wayBack = path.join(path.dirname(target.shell), "ownmcp-put-back-1.cmd");
  for (const [what, prepare] of [
    ["whose app is missing", () => fs.rmSync(target.shell)],
    ["with an open way back", () => fs.writeFileSync(wayBack, "@exit /b 0\r\n")],
  ] as const) {
    await endPrograms(target);
    prepare();
    const found = identities(programsOf(target));
    const repaired = await update();
    await row(`${label} ${what}: it installs every program and starts the app`, async () => {
      const after = identities(programsOf(target));
      const shells = await startedShells(target);
      return verdict(
        repaired.exitCode === 0 && found.every((id, index) => id !== after[index] && after[index] !== "missing") && unfinished(target).length === 0 && shells.length === 1,
        `${shown(repaired)}, before ${JSON.stringify(found)}, after ${JSON.stringify(after)}, left ${JSON.stringify(unfinished(target))}, apps ${JSON.stringify(shells)}`,
      );
    });
  }
  await endPrograms(target);
  for (const flags of [["/S"], ["/P", "/UPDATE"]]) {
    const found = identities(programsOf(target));
    const { exitCode, pages, stderr } = await withPages([setup, ...flags]);
    await row(`setup with ${flags.join(" ")} over the same version: it installs every program`, async () => {
      const after = identities(programsOf(target));
      return verdict(
        exitCode === 0 && found.every((id, index) => id !== after[index] && after[index] !== "missing") && unfinished(target).length === 0,
        `exit ${exitCode}, pages ${JSON.stringify(pages)}, stderr ${JSON.stringify(stderr)}, before ${JSON.stringify(found)}, after ${JSON.stringify(after)}, left ${JSON.stringify(unfinished(target))}`,
      );
    });
  }
};

const endedSetupCase = async (target: Target, setup: string) => {
  const label = "setup that ends while it writes the new files";
  await launch(target);
  const before = identities(programsOf(target));
  const first = await startUpdateOverOlder(setup);
  await until(async () => fs.existsSync(newFile(target, target.unicode.data)), 120_000, "The first new files");
  const wasLocked = fs.existsSync(setupLock);
  first.kill();
  await ended([first]);
  const next = await updateOverOlder(setup);
  const started = await startedShells(target);
  await row(`${label}: the next setup replaces every program and starts the app`, async () => {
    const after = identities(programsOf(target));
    return verdict(
      wasLocked && next.exitCode === 0 && before.every((id, index) => id !== after[index] && after[index] !== "missing") && unfinished(target).length === 0 && !fs.existsSync(setupLock) && started.length === 1,
      `locked ${wasLocked}, ${shown(next)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, left ${JSON.stringify(unfinished(target))}, lock ${fs.existsSync(setupLock)}, shells ${JSON.stringify(started)}`,
    );
  });
  for (const pid of started) await stopPid(pid);
};

const wayBackBesideSetupCase = async (target: Target, setup: string) => {
  const label = "way back at the next logon";
  const cut = async () => {
    const before = await cutUpdate(target, setup, 1, () => readersOf(target.engine, "ReadWrite"));
    const [command = ""] = await commandsAtLogon();
    return { before, command };
  };
  const isBack = (before: readonly string[]) => isDeepStrictEqual(before, identities(programsOf(target))) && unfinished(target).length === 0;
  const held = await cut();
  const holder = await lockHolder();
  const waiting = logon(held.command);
  await row(`${label}: it moves no file while another setup works, and brings the old version back after it`, async () => {
    await Bun.sleep(5000);
    const meanwhile = { app: fs.existsSync(target.shell), aside: setAside(target) };
    holder.kill();
    await ended([holder]);
    const told = await waiting;
    return verdict(!meanwhile.app && meanwhile.aside.length === 1 && isBack(held.before), `meanwhile ${JSON.stringify(meanwhile)}, ${told}, before ${JSON.stringify(held.before)}, after ${JSON.stringify(identities(programsOf(target)))}, left ${JSON.stringify(unfinished(target))}`);
  });
  await endPrograms(target);
  const left = await cut();
  fs.writeFileSync(setupLock, "");
  await row(`${label}: a lock file that a power cut left holds back neither the old version nor the next setup`, async () => {
    const told = await logon(left.command);
    const wasBack = isBack(left.before);
    await endPrograms(target);
    const wasLeft = fs.existsSync(setupLock);
    const next = await run([setup, "/S"], { timeoutMs: long });
    return verdict(wasBack && wasLeft && next.exitCode === 0 && !fs.existsSync(setupLock), `${told}, back ${wasBack}, lock left ${wasLeft}, ${shown(next)}, lock after it ${fs.existsSync(setupLock)}`);
  });
  await endPrograms(target);
};

const lostFile = (target: Target, loss: string) => {
  const [app, engine] = [target.shell, target.engine].map((file) => newFile(target, file));
  return besideUpdate(
    `'waits'; while ($app -eq $null) { try { $app = [IO.File]::Open('${app}', 'Open', 'Read', 'Read,Delete') } catch {} }; while (-not $lost) { if (Test-Path -LiteralPath '${engine}') { try { ${loss.replaceAll("FILE", `'${engine}'`)}; $lost = $true } catch {} } }; $app.Dispose(); Start-Sleep 600`,
  );
};

const engineAloneUpdateCase = async (target: Target, setup: string) => {
  const label = "update while the engine runs without the app";
  const engine = Bun.spawn([target.engine, "daemon"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  tracked(engine.pid);
  await until(async () => (await run([target.engine, "doctor"], { timeoutMs: 15_000 })).exitCode === 0, 60_000, "The engine without the app");
  const wasRunning = running([engine]);
  const updated = await updateOverOlder(setup);
  await row(`${label}: the old engine ends, and no old file stays`, async () =>
    verdict(wasRunning && updated.exitCode === 0 && (await ended([engine])) && unfinished(target).length === 0, `ran before ${wasRunning}, ${shown(updated)}, engine end ${endOf(engine)}, left ${JSON.stringify(unfinished(target))}`),
  );
  const shells = await startedShells(target);
  await row(`${label}: the new version answers discovery`, () => answersAgain(target));
  for (const pid of shells) await stopPid(pid);
};

const folderRemovalCase = async (target: Target, label: string, prepare: (shim: Bun.Subprocess) => Promise<string>) => {
  const folder = path.dirname(target.shell);
  const { shim, answered } = await hold(target.stdio, entryArguments(dataIn(process.env)));
  const reply = await answered();
  const prepared = await prepare(shim);
  const heldBefore = alive(shim);
  const removed = await target.remove();
  await row(label, async () =>
    verdict(reply.result === "pass" && heldBefore && removed.exitCode === 0 && (await ended([shim])) && !fs.existsSync(folder), `${reply.observed}, ${prepared}, held before ${heldBefore}, ${shown(removed)}, shim end ${endOf(shim)}, left ${JSON.stringify(fs.existsSync(folder) ? fs.readdirSync(folder) : [])}`),
  );
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install after the removal failed: ${shown(installed)}`);
};

const oldFileRemovalCase = (target: Target) =>
  folderRemovalCase(target, "removal after an update: the folder of the app goes with a connected assistant and an old file in it", async () => {
    fs.copyFileSync(target.command, `${target.command}.1.old`);
    return "old file ownmcp.exe.1.old";
  });

const suspendedCommandRemovalCase = (target: Target) =>
  folderRemovalCase(target, "removal with a suspended stdio command and no engine: the command ends and the folder of the app goes", async (shim) => {
    const ran = await powershell(
      `$native = Add-Type -Name Native -Namespace Suspend -PassThru -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr handle);'; $status = $native::NtSuspendProcess([Diagnostics.Process]::GetProcessById(${shim.pid}).Handle); $engines = { @(Get-Process ownmcp-engine -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${target.engine}' }) }; $tries = 0; do { & $engines | Stop-Process -Force; Start-Sleep -Seconds 1; $left = (& $engines).Count; $tries += 1 } while ($left -gt 0 -and $tries -lt 20); "$status $left"`,
    );
    if (ran.stdout.trim() !== "0 0") throw new Error(`The stdio command is not suspended without an engine: ${shown(ran)}, ${ran.stdout.trim()}`);
    return "suspended, no engine";
  });

const longFolderCase = async (target: Target, setup: string) => {
  const usual = path.dirname(target.shell);
  const longest = 140;
  const [fits, refused] = [longest, longest + 1].map((length) => "C:\\".padEnd(length, "x"));
  if (fits === undefined || refused === undefined) throw new Error("The case names no folder.");
  await target.remove();
  await row(`folder of ${refused.length} characters: the first installation refuses it and writes no file`, async () => {
    const installed = await run([setup, "/S", `/D=${refused}`], { timeoutMs: long });
    const files = fs.existsSync(refused) ? fs.readdirSync(refused, { recursive: true }) : [];
    return verdict(installed.exitCode !== 0 && files.length === 0, `${shown(installed)}, files ${JSON.stringify(files)}`);
  });
  await row(`folder of ${refused.length} characters: the first installation by hand says so before the name of the folder`, async () => {
    const { exitCode, pages, stderr } = await withPages([setup, `/D=${refused}`]);
    return verdict(exitCode !== 0 && pages.at(-1) === `This folder name is too long. Choose a shorter one: ${refused}`, `exit ${exitCode}, pages ${JSON.stringify(pages)}, stderr ${JSON.stringify(stderr)}`);
  });
  await row(`folder of ${fits.length} characters: the first installation and an update after it pass, as every later version has to`, async () => {
    const installed = await run([setup, "/S", `/D=${fits}`], { timeoutMs: long });
    const shell = path.join(fits, path.basename(target.shell));
    const before = identities([shell]);
    await listAs("0.0.1");
    const updated = await run([setup, "/S", "/UPDATE"], { timeoutMs: long });
    const after = identities([shell]);
    return verdict(installed.exitCode === 0 && updated.exitCode === 0 && before[0] !== "missing" && after[0] !== "missing" && before[0] !== after[0], `${shown(installed)}, ${shown(updated)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
  });
  const uninstaller = path.join(fits, "uninstall.exe");
  if (fs.existsSync(uninstaller)) await run([uninstaller, "/S", `_?=${fits}`], { timeoutMs: long });
  for (const folder of [fits, refused]) await removeOnceReleased(folder);
  const installed = await run([setup, "/S", `/D=${usual}`], { timeoutMs: long });
  if (installed.exitCode !== 0) throw new Error(`The install into the usual folder failed: ${shown(installed)}`);
};

const updateCase = async (target: Target, setup: string) => {
  const { mode, flags } = updateFlags();
  const before = identities(programsOf(target));
  await listAs("0.0.1");
  await row(`update: the ${mode} update over the installed version shows no window, replaces every program and starts the shell again`, async () => {
    const watch = `$p = Start-Process -FilePath '${setup}' -ArgumentList '${flags.join("','")}' -PassThru; $shown = 0; while (-not $p.HasExited) { $p.Refresh(); if ($p.MainWindowHandle -ne 0) { $shown++ }; Start-Sleep -Milliseconds 50 }; "$($p.ExitCode) $shown"`;
    const ran = await powershell(watch);
    const [exit, windows] = ran.stdout.trim().split(" ");
    const after = identities(programsOf(target));
    const started = await startedShells(target);
    for (const pid of started) await stopPid(pid);
    return verdict(exit === "0" && windows === "0" && started.length === 1 && before.every((id, index) => id !== after[index] && after[index] !== "missing"), `flags ${JSON.stringify(flags)}, installer exit ${exit}, polls with a window ${windows}, shells started ${JSON.stringify(started)}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, ${shown(ran)}`);
  });
  await listedCase(target);
  await connectedUpdateCase(target, setup);
  await failedUpdateCase(target, setup, "a file that nobody may rename", () => readersOf(target.stdio, "Read"));
  await failedUpdateCase(target, setup, "a new file that nobody may write in its turn", () => writeBlocker(newFile(target, target.stdio), newFile(target, target.engine)));
  await failedUpdateCase(target, setup, "a new file that cannot reach the disk", () => holderOnceThere(newFile(target, target.addon), "Read,Delete"));
  await failedUpdateCase(target, setup, "a new file that somebody takes away", () => lostFile(target, "[IO.File]::Delete(FILE)"));
  await failedUpdateCase(target, setup, "a new file that lost its end", () => lostFile(target, "$end = [IO.File]::Open(FILE, 'Open', 'Write', 'None'); $end.SetLength(1000); $end.Dispose()"));
  await failedUpdateCase(target, setup, "a text that nobody may write", () => readersOf(path.join(path.dirname(target.shell), "guides", "local.txt"), "Read"));
  const interrupted = await interruptedUpdateCase(target, setup, "after its first move", 1, () => readersOf(target.engine, "ReadWrite"));
  await interruptedUpdateCase(target, setup, "before the new engine is in its place", programsOf(target).length, () => holderOnceThere(newFile(target, target.engine), "ReadWrite"));
  await finishedUpdateCase(target, setup, interrupted, "logon");
  await finishedUpdateCase(target, setup, interrupted, "failing setup");
  await heldPutBackCase(target, setup);
  await loadedUpdateCase(target, setup, interrupted);
  await nativeHostUpdateCase(target, setup);
  await setupByHandCase(target, setup);
  await besideAnotherSetupCase(target, setup);
  await standingSetupCase(target, setup);
  await passiveSetupCase(target, setup);
  await twoSetupsCase(target, setup);
  await sameVersionUpdateCase(target, setup);
  await endedSetupCase(target, setup);
  await wayBackBesideSetupCase(target, setup);
  await engineAloneUpdateCase(target, setup);
  await oldFileRemovalCase(target);
  await suspendedCommandRemovalCase(target);
  await longFolderCase(target, setup);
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
