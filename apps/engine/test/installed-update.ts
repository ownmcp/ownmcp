import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onFinish, type Outcome, requestLines, row, run, script, stopPid, tracked, until, verdict } from "./harness.ts";
import { engineIds, processIds, type Target, targets } from "./installed-targets.ts";
import { unlockedKeyring } from "./login-keyring.ts";

const port = Number(process.env["DRILL_PORT"] ?? "47811");
const installed = process.env["DRILL_FROM"] ?? "0.1.0";
const next = process.env["DRILL_NEXT"] ?? "0.1.1";
const starts = Number(process.env["DRILL_STARTS"] ?? "3");
const minute = 60_000;

const systems = { darwin: "darwin-aarch64-app", win32: "windows-x86_64-nsis", linux: "linux-x86_64-deb" } as const;

type Line = { readonly pid: number; readonly kind: string; readonly text: string };
type Page = { readonly path: string; readonly words: readonly string[]; readonly button: string | null };
type Shown = { readonly pid: number; readonly visible: boolean; readonly page: Page };
type Feed = "offered" | "foreign" | "stopped" | "closed";

const drill = path.join(os.homedir(), "ownmcp-update-drill");
const log = path.join(drill, "log");

const lines = (): readonly Line[] =>
  (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "").split("\n").flatMap((line) => {
    const [, pid, kind, text] = /^(\d+) (\w+) (.*)$/u.exec(line) ?? [];
    return pid === undefined || kind === undefined || text === undefined ? [] : [{ pid: Number(pid), kind, text }];
  });

const pages = (): readonly Shown[] =>
  lines().flatMap(({ pid, kind, text }) => {
    const [, visible, page] = kind === "page" ? (/^(true|false) (\{.*\})$/u.exec(text) ?? []) : [];
    return page === undefined ? [] : [{ pid, visible: visible === "true", page: JSON.parse(page) }];
  });

const states = (pid?: number) =>
  lines().flatMap((line) => (line.kind === "state" && (pid === undefined || line.pid === pid) ? [JSON.parse(line.text).update] : [])) as readonly { readonly kind: string; readonly version?: string; readonly at?: string; readonly unreached?: boolean }[];

const reaches = async (what: string, condition: () => boolean | Promise<boolean>, ms = 3 * minute) => {
  try {
    await until(async () => condition(), ms, what);
    return true;
  } catch {
    return false;
  }
};

const observed = () => JSON.stringify(lines().filter(({ kind }) => kind !== "log").slice(-12).map(({ pid, kind, text }) => `${pid} ${kind} ${text}`));

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const versionsOf = () => lines().flatMap(({ pid, kind, text }) => (kind === "version" ? [{ pid, version: text }] : []));
const successor = () => versionsOf().find(({ version, pid }) => version === next && running(pid));

const endApps = async (target: Target) => {
  const told = versionsOf().map(({ pid }) => pid);
  for (const pid of await processIds(target.shell)) if (told.includes(pid)) await stopPid(tracked(pid));
};

const wanted = (press: string | null, window: { readonly minimize?: boolean; readonly hide?: boolean } = {}) => {
  fs.mkdirSync(drill, { recursive: true });
  fs.writeFileSync(path.join(drill, "request.json"), JSON.stringify({ from: installed, press, ...window }));
};

const start = async (target: Target, { press = null, minimize = false, hide = false, args = [], keepLog = false }: { readonly press?: string | null; readonly minimize?: boolean; readonly hide?: boolean; readonly args?: readonly string[]; readonly keepLog?: boolean } = {}) => {
  if (!keepLog) fs.rmSync(log, { force: true });
  wanted(press, { minimize, hide });
  const child = Bun.spawn([target.shell, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  tracked(child.pid);
  return child;
};

const serve = (packageFile: string, trusted: string, foreign: string, repository: string) => {
  let feed: Feed = "offered";
  const asked: { readonly pathname: string; readonly search: string; readonly headers: Readonly<Record<string, string>> }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: (request) => {
      const { pathname, search } = new URL(request.url);
      asked.push({ pathname, search, headers: Object.fromEntries(request.headers) });
      if (feed === "closed") return new Response(null, { status: 503 });
      if (pathname === "/feed") {
        if (feed === "stopped") return new Response(null, { status: 204 });
        const signature = fs.readFileSync(feed === "foreign" ? foreign : trusted, "utf8").trim();
        const system = systems[process.platform as keyof typeof systems];
        return Response.json({ version: next, pub_date: "2026-01-01T00:00:00Z", platforms: { [system]: { url: `http://127.0.0.1:${port}/feed/${path.basename(packageFile)}`, signature } } });
      }
      const file = path.join(repository, ...pathname.split("/").slice(2));
      if (pathname.startsWith("/tuf/") && file.startsWith(`${repository}${path.sep}`) && fs.existsSync(file)) return new Response(Bun.file(file));
      return new Response(null, { status: 404 });
    },
  });
  onFinish(async () => server.stop(true));
  return {
    turn: (wanted: Feed) => {
      feed = wanted;
    },
    downloads: () => asked.filter(({ pathname }) => pathname.includes("/releases/")).length,
    asked: () => asked,
  };
};

const named = new Set(["accept", "accept-encoding", "connection", "host", "range", "user-agent"]);

const nothingOfThePerson = (feed: ReturnType<typeof serve>) =>
  row("a check names no account, no device and no installed version", async () => {
    const told = feed.asked().filter(({ search, headers }) => search !== "" || Object.keys(headers).some((name) => !named.has(name)) || Object.values(headers).some((value) => value.includes(installed)));
    const agents = [...new Set(feed.asked().map(({ headers }) => headers["user-agent"] ?? "none"))];
    return verdict(feed.asked().length > 0 && told.length === 0, `${feed.asked().length} requests, the programs ${JSON.stringify(agents)}, ${JSON.stringify(told.slice(0, 3))}`);
  });

const store = path.join(drill, "kept.db");
const kept = async (target: Target, mode: "create" | "read" | "remove") => {
  fs.mkdirSync(drill, { recursive: true });
  if (mode === "create") for (const end of ["", "-wal", "-shm"]) fs.rmSync(`${store}${end}`, { force: true });
  return run([target.engine, "probe", "store", "system", store, mode], { env: { ...(process.env as Record<string, string>), OWNMCP_PROBE: "1" }, timeoutMs: minute });
};
const readsBack = async (target: Target) => {
  const read = await kept(target, "read");
  return { passed: read.exitCode === 0 && read.stdout.includes(`kept by drill-${installed}`), text: `${read.exitCode} ${read.stdout.trim()} ${read.stderr.trim().slice(-200)}` };
};

const assistant = (target: Target) => {
  const child = Bun.spawn([target.stdio], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  tracked(child.pid);
  void child.stdin.write(requestLines(["server/discover"]));
  void child.stdin.flush();
  let text = "";
  void (async () => {
    for await (const part of child.stdout.pipeThrough(new TextDecoderStream())) text += part;
  })();
  return {
    answered: () => text.includes('"id":1'),
    ended: () => child.exitCode !== null || child.signalCode !== null,
    end: () => child.kill(),
  };
};

const programsOf = ({ shell, engine, command, stdio, addon, unicode }: Target) => [shell, engine, command, stdio, addon, unicode.library, unicode.data];
const digests = (target: Target) =>
  Object.fromEntries(programsOf(target).map((file) => [path.basename(file), fs.existsSync(file) ? new Bun.CryptoHasher("sha256").update(fs.readFileSync(file)).digest("hex") : "missing"]));
type Digests = ReturnType<typeof digests>;
const strangers = (target: Target, packaged: Digests) =>
  Object.entries(digests(target)).flatMap(([name, digest]) => (packaged[name] === digest ? [] : [name]));

const updateFolder = (target: Target) => path.join(target.dataRoots[0] ?? "", "update");

const removed = async (target: Target) => {
  if (fs.existsSync(target.shell)) await target.remove();
};

const again = async (target: Target) => {
  await endApps(target);
  await removed(target);
  fs.rmSync(updateFolder(target), { recursive: true, force: true });
  const put = await target.install();
  if (put.exitCode !== 0) throw new Error(`${installed} did not install: ${put.stderr}`);
};

const restarted = (press: { readonly pid: number }) => successor() !== undefined && successor()?.pid !== press.pid;

const settingsOf = (version: string) => ({ page, visible }: Shown) => visible && page.path === "/settings" && page.words[0] === `OwnMCP ${version}` && page.button === null;

const nothingLeft = (target: Target) =>
  row(`the install of ${next} leaves no old file and no start entry of its own`, async () => {
    const files = fs.readdirSync(path.dirname(target.shell)).filter((name) => /^ownmcp-new$|\.\d+\.old$|^ownmcp-put-back-\d+\.cmd$/u.test(name));
    const entries = await run(["reg.exe", "query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"]);
    return verdict(entries.exitCode === 0 && files.length === 0 && !entries.stdout.includes("ownmcp-put-back-"), `${JSON.stringify(files)} ${entries.stdout.trim()} ${entries.stderr.trim()}`);
  });

const click = async (target: Target, feed: ReturnType<typeof serve>, connected: boolean) => {
  await again(target);
  feed.turn("offered");
  const created = await kept(target, "create");
  const pressing = await start(target, { press: "Restart to update" });
  const stdio = connected ? assistant(target) : undefined;
  const heard = stdio === undefined || (await reaches("The answer to the assistant", stdio.answered, minute));
  const name = connected ? " while an assistant is connected" : "";
  await row(`a click installs ${next}${name}, and the window returns to Settings`, async () => {
    const replaced = await reaches("The start of the new version", () => restarted(pressing), 6 * minute);
    const back = await reaches("The window at Settings", () => pages().some((shown) => shown.pid === successor()?.pid && settingsOf(next)(shown)), minute);
    return verdict(created.exitCode === 0 && heard && replaced && back && !(await processIds(target.shell)).includes(pressing.pid), observed());
  });
  await row(`the engine of ${next} opens the data of ${installed}${name}`, async () => {
    const read = await readsBack(target);
    await kept(target, "remove");
    return verdict(read.passed, read.text);
  });
  if (stdio !== undefined)
    await row("the old connection of the assistant ends, and a new one answers", async () => {
      const ended = await reaches("The end of the old connection", stdio.ended, minute);
      const fresh = assistant(target);
      const answered = await reaches("The answer to a new connection", fresh.answered, minute);
      fresh.end();
      return verdict(ended && answered, `ended ${ended}, answered ${answered}`);
    });
};

const calledMeanwhile = async (target: Target, feed: ReturnType<typeof serve>, packaged: Digests | undefined, clicks: "once" | "in every app") => {
  await again(target);
  feed.turn("offered");
  const pressing = await start(target, { press: "Restart to update" });
  await row(`assistants that start during the install leave ${next} running, with a click ${clicks}`, async () => {
    await reaches("The click", () => states(pressing.pid).some(({ kind }) => kind === "installing"));
    if (clicks === "once") wanted(null);
    const deadline = Date.now() + 6 * minute;
    let calls = 0;
    let absent = 0;
    while (Date.now() < deadline && !restarted(pressing)) {
      try {
        const called = assistant(target);
        calls += 1;
        await Bun.sleep(500);
        called.end();
      } catch {
        absent += 1;
        await Bun.sleep(50);
      }
    }
    const finished = await reaches("The end of the setup", async () => (await processIds(`OwnMCP-${next}-installer.exe`)).length === 0);
    await Bun.sleep(5_000);
    const open = await processIds(target.shell);
    const shells = open.flatMap((open) => versionsOf().filter(({ pid }) => pid === open).slice(-1));
    const last = assistant(target);
    const answered = await reaches("The answer after the install", last.answered, minute);
    last.end();
    const back = pages().some((shown) => shown.pid === successor()?.pid && settingsOf(next)(shown));
    const wrong = pages().filter(({ page }) => page.words.some((words) => words.includes("did not install")));
    const mixed = packaged === undefined ? [] : strangers(target, packaged);
    return verdict(calls > 0 && finished && answered && back && wrong.length === 0 && mixed.length === 0 && shells.length === 1 && shells[0]?.version === next, `setup ended ${finished}, open ${JSON.stringify(shells)}, other files ${JSON.stringify(mixed)}, back ${back}, ${wrong.length} times "did not install", ${calls} starts, ${absent} times without a program, answered ${answered}, ${observed()}`);
  });
};

const freshly = async (target: Target, newer: Target) => {
  await again(newer);
  const packaged = digests(newer);
  await again(target);
  const changed = strangers(target, packaged);
  if (!changed.includes(path.basename(target.shell)) || !changed.includes(path.basename(target.engine))) throw new Error(`Both versions share the app or the engine: ${JSON.stringify(changed)}`);
  return packaged;
};

const anotherSetupRuns = 1618;
const longestWait = 4_000;

type Setup = { readonly code: number; readonly started: number; readonly ended: number };

const setupRuns = async (file: string, held?: string): Promise<Setup> => {
  const started = Date.now();
  const [holds, inherits, lets] = held === undefined ? ["", "", ""] : [`$held = [IO.File]::Open('${held}', 'Open', 'Read', 'ReadWrite,Delete,Inheritable'); `, " -NoNewWindow", " $held.Dispose();"];
  const ran = await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `${holds}$setup = Start-Process -FilePath '${file}' -ArgumentList '/S','/UPDATE','/R','/ARGS' -PassThru${inherits};${lets} $null = $setup.Handle; $setup.WaitForExit(); $setup.ExitCode`], { timeoutMs: 3 * minute });
  return { code: Number.parseInt(ran.stdout.trim().split("\n").at(-1) ?? "", 10), started, ended: Date.now() };
};

const oneAtATime = (first: Setup, second: Setup) => {
  const [refused, done] = first.code === 0 ? [second, first] : [first, second];
  if (refused.code === 0) return Math.min(first.ended, second.ended) - second.started < longestWait;
  return done.code === 0 && refused.code === anotherSetupRuns && refused.ended < done.ended;
};

const twoSetups = (target: Target, newer: Target, packaged: Digests) =>
  row(`two setups at the same time leave each file of ${next} and start no ${installed}`, async () => {
    const outcomes: Outcome[] = [];
    for (const later of [0, 2_000, 5_000]) {
      await again(target);
      fs.rmSync(log, { force: true });
      wanted(null);
      const [first, second] = await Promise.all([setupRuns(newer.setup ?? ""), Bun.sleep(later).then(() => setupRuns(newer.setup ?? ""))]);
      const opened = await reaches("The start of the new version", () => successor() !== undefined, minute);
      const mixed = strangers(target, packaged);
      const versions = versionsOf().map(({ version }) => version);
      const times = [first, second].map(({ code, started, ended }) => `${code} after ${ended - started} ms`);
      outcomes.push(
        verdict(oneAtATime(first, second) && opened && mixed.length === 0 && versions.every((version) => version === next), `${later} ms later: codes ${JSON.stringify(times)}, other files ${JSON.stringify(mixed)}, started ${JSON.stringify(versions)}`),
      );
    }
    return verdict(
      outcomes.every(({ result }) => result === "pass"),
      outcomes.map(({ observed }) => observed).join(" | "),
    );
  });

const overOpenApp = (target: Target, newer: Target, feed: ReturnType<typeof serve>, packaged: Digests, closes: boolean) =>
  row(closes ? `a silent setup lets an open app end by itself and installs ${next}` : `a silent setup installs ${next} over an app that Windows does not close, and no old engine stays`, async () => {
    await again(target);
    feed.turn("stopped");
    const created = await kept(target, "create");
    const app = await start(target);
    const worked = await reaches("The engine", async () => (await processIds(target.engine)).length > 0, minute);
    const setup = await setupRuns(newer.setup ?? "", closes ? undefined : target.shell);
    const opened = await reaches("The start of the new version", () => successor() !== undefined, minute);
    const alone = await reaches("The end of the old programs", async () => {
      const [shells, engines] = [await processIds(target.shell), await engineIds(target)];
      return shells.length === 1 && shells[0] === successor()?.pid && engines.length === 1;
    }, minute);
    const read = await readsBack(target);
    await kept(target, "remove");
    const mixed = strangers(target, packaged);
    return verdict(
      created.exitCode === 0 && worked && setup.code === 0 && opened && alone && (!closes || app.exitCode === 0) && read.passed && mixed.length === 0,
      `setup ${setup.code} after ${setup.ended - setup.started} ms, app ${app.exitCode}, alone ${alone}, data ${read.text}, other files ${JSON.stringify(mixed)}, ${observed()}`,
    );
  });

const brokenEngine = async (target: Target, feed: ReturnType<typeof serve>) => {
  await again(target);
  feed.turn("offered");
  fs.writeFileSync(target.engine, "broken");
  const pressing = await start(target, { press: "Restart to update" });
  await row(`${next} arrives although the engine of ${installed} does not start`, async () => {
    const replaced = await reaches("The start of the new version", () => restarted(pressing), 6 * minute);
    const fresh = assistant(target);
    const answered = await reaches("The answer of the new engine", fresh.answered, minute);
    fresh.end();
    return verdict(replaced && answered, observed());
  });
};

const refusals = async (target: Target, feed: ReturnType<typeof serve>) => {
  await again(target);
  feed.turn("foreign");
  const app = await start(target);
  await row(`a package signed with a foreign key installs nothing, and ${installed} keeps running`, async () => {
    const failed = await reaches("The refusal", () => states().some(({ kind, at }) => kind === "failed" && at === "integrity"));
    return verdict(failed && running(app.pid) && versionsOf().every(({ version }) => version === installed), observed());
  });
  await again(target);
  feed.turn("offered");
  await start(target);
  const waits = await reaches("A package that waits", () => states().some(({ kind }) => kind === "ready"));
  await endApps(target);
  feed.turn("closed");
  const offline = await start(target, { press: "Restart to update" });
  await row("a start and a click without internet keep the version, and the row says so", async () => {
    const clicked = await reaches("The click", () => states().some(({ kind }) => kind === "installing"));
    const refused = await reaches("The end of the try", () => {
      const last = states().at(-1);
      return last?.kind === "ready" && last.unreached === true;
    });
    await Bun.sleep(2_000);
    const said = pages().at(-1)?.page.words.some((words) => words.includes("could not reach ownmcp.dev")) === true;
    return verdict(waits && clicked && refused && said && running(offline.pid) && versionsOf().every(({ version }) => version === installed), observed());
  });
};

const waitingPackage = async (target: Target, feed: ReturnType<typeof serve>) => {
  await again(target);
  feed.turn("offered");
  await start(target);
  if (!(await reaches("A package that waits", () => states().some(({ kind }) => kind === "ready")))) throw new Error(`No package waits: ${observed()}`);
  await endApps(target);
  const folder = updateFolder(target);
  const saved = path.join(drill, "waiting");
  fs.rmSync(saved, { recursive: true, force: true });
  fs.cpSync(folder, saved, { recursive: true });
  return async () => {
    await again(target);
    fs.cpSync(saved, folder, { recursive: true });
  };
};

const nextStarts = async (target: Target, feed: ReturnType<typeof serve>) => {
  const waits = await waitingPackage(target, feed);
  await waits();
  await row("a start by an assistant installs nothing", async () => {
    await start(target, { args: ["--background", "--by-assistant"] });
    await reaches("The start", () => versionsOf().length > 0, minute);
    await Bun.sleep(5_000);
    return verdict(versionsOf().length === 1 && versionsOf()[0]?.version === installed, observed());
  });
  for (const args of [[], ["--background"]]) {
    const hidden = args.length > 0;
    await waits();
    await row(`the next start${hidden ? " in the background" : ""} opens ${next}, ${starts} times out of ${starts}`, async () => {
      const outcomes: Outcome[] = [];
      for (let count = 0; count < starts; count += 1) {
        if (count > 0) await waits();
        await start(target, { args });
        const opened = await reaches("The new version", () => successor() !== undefined && pages().some(({ pid }) => pid === successor()?.pid), 2 * minute);
        await Bun.sleep(2_000);
        const shown = pages().filter(({ pid }) => pid === successor()?.pid);
        const right = hidden ? shown.every(({ visible }) => !visible) : shown.some(({ visible }) => visible);
        outcomes.push(verdict(opened && right && versionsOf().length === 1, `${count + 1}: ${observed()}`));
      }
      const failed = outcomes.filter(({ result }) => result !== "pass");
      return verdict(failed.length === 0, failed.length === 0 ? `${outcomes.length} starts` : failed.map((outcome) => outcome.observed).join(" | "));
    });
  }
  await waits();
  await row('a start with "Update automatically" off leaves the version to a click', async () => {
    fs.writeFileSync(path.join(updateFolder(target), "automatic.json"), "false");
    const app = await start(target);
    const offered = await reaches("The row with the version", () => states(app.pid).some(({ kind }) => kind === "ready"));
    await Bun.sleep(5_000);
    const tried = fs.existsSync(path.join(updateFolder(target), "attempts.json"));
    return verdict(offered && !tried && running(app.pid) && versionsOf().every(({ version }) => version === installed), `tried ${tried}, ${observed()}`);
  });
  await waits();
  await row("a version that was stopped after the download is not installed", async () => {
    feed.turn("stopped");
    await start(target);
    const gone = await reaches("The row without a version", () => states().some(({ kind }) => kind === "none"));
    return verdict(gone && versionsOf().every(({ version }) => version === installed), observed());
  });
};

const foreground = "Add-Type -Namespace Drill -Name Windows -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();'; [Drill.Windows]::GetForegroundWindow()";

const inFront = async () => {
  const { exitCode, stdout } = await run(process.platform === "darwin" ? ["lsappinfo", "front"] : ["powershell", "-NoProfile", "-Command", foreground], { timeoutMs: minute });
  return `${exitCode} ${stdout.trim()}`;
};

const whileIdle = async (target: Target, feed: ReturnType<typeof serve>) => {
  feed.turn("offered");
  await again(target);
  await row(`${next} installs by itself while OwnMCP is idle, no window appears, and the focus stays`, async () => {
    const before = await inFront();
    const old = await start(target, { args: ["--background"] });
    const replaced = await reaches("The start of the new version", () => restarted(old), 6 * minute);
    const opened = await reaches("The page of the new version", () => pages().some(({ pid }) => pid === successor()?.pid), minute);
    await Bun.sleep(3_000);
    const hidden = pages().every(({ visible }) => !visible);
    const after = await inFront();
    const apps = await processIds(target.shell);
    const alone = apps.length === 1 && apps[0] === successor()?.pid;
    return verdict(replaced && opened && hidden && alone && before === after, `apps ${apps.join(" ")}, hidden ${hidden}, ${before} and ${after}, ${observed()}`);
  });
  await again(target);
  await row("a connected assistant holds the idle restart back until it leaves", async () => {
    const old = await start(target, { args: ["--background"] });
    const stdio = assistant(target);
    const answered = await reaches("The answer to the assistant", stdio.answered, minute);
    const ready = await reaches("A package that waits", () => states(old.pid).some(({ kind }) => kind === "ready"));
    await Bun.sleep(2.5 * minute);
    const held = versionsOf().every(({ version }) => version === installed) && !stdio.ended();
    stdio.end();
    const replaced = await reaches("The start of the new version", () => restarted(old), 6 * minute);
    return verdict(answered && ready && held && replaced, `answered ${answered}, ready ${ready}, held ${held}, ${observed()}`);
  });
  await again(target);
  await row("a minimized window holds the idle restart back", async () => {
    const old = await start(target, { minimize: true });
    const ready = await reaches("A package that waits", () => states(old.pid).some(({ kind }) => kind === "ready"));
    await Bun.sleep(2.5 * minute);
    return verdict(ready && running(old.pid) && versionsOf().every(({ version }) => version === installed), observed());
  });
  if (process.platform !== "darwin") return;
  await again(target);
  await row("Hide OwnMCP holds the idle restart back", async () => {
    const old = await start(target, { hide: true });
    const ready = await reaches("A package that waits", () => states(old.pid).some(({ kind }) => kind === "ready"));
    await Bun.sleep(2.5 * minute);
    const visible = pages().at(-1)?.visible;
    return verdict(ready && visible === false && running(old.pid) && versionsOf().every(({ version }) => version === installed), `visible ${visible}, ${observed()}`);
  });
};

const byHand = async (target: Target, newer: Target, feed: ReturnType<typeof serve>) => {
  await again(target);
  feed.turn("offered");
  const created = await kept(target, "create");
  await start(target, { press: "" });
  await row(`${next} is out, and nothing is downloaded`, async () => {
    const words = [`OwnMCP ${next} is out`, "Get it at ownmcp.dev and install it over this version."];
    const named = await reaches("The row", () => pages().some(({ page }) => page.button === "Copy link" && JSON.stringify(page.words) === JSON.stringify(words)));
    return verdict(named && feed.downloads() === 0, `${feed.downloads()} downloads, ${observed()}`);
  });
  await row(`${next} installs over ${installed} and opens its data`, async () => {
    await endApps(target);
    const put = await newer.install();
    await start(newer);
    const opened = await reaches("The start of the new version", () => successor() !== undefined, 2 * minute);
    const read = await readsBack(newer);
    return verdict(created.exitCode === 0 && put.exitCode === 0 && opened && read.passed, `${put.exitCode}, ${read.text}, ${observed()}`);
  });
};

const signature = async (target: Target) => {
  const app = target.tree[0] ?? "";
  await row("the replaced app has a valid signature and no quarantine mark", async () => {
    const [verified, marks] = [await run(["codesign", "--verify", "--strict", "--deep", app]), await run(["xattr", "-l", app])];
    return verdict(verified.exitCode === 0 && marks.exitCode === 0 && !marks.stdout.includes("com.apple.quarantine"), `${verified.stderr.trim()} ${marks.stdout.trim()}`);
  });
  await row("the updater asks for no password", async () => {
    const updater = lines().filter(({ kind }) => kind === "log");
    const asked = updater.filter(({ text }) => text.includes("admin privileges"));
    return verdict(updater.length > 0 && asked.length === 0, `${updater.length} lines of the updater, ${JSON.stringify(asked)}`);
  });
};

if (import.meta.main)
  await script(async () => {
    const [older, newer, packageFile, trusted, foreign, repository] = process.argv.slice(2).map((file) => path.resolve(file));
    const read = targets[process.platform];
    if (older === undefined || newer === undefined || packageFile === undefined || trusted === undefined || foreign === undefined || repository === undefined || read === undefined)
      throw new Error("Usage: bun apps/engine/test/installed-update.ts <bundles of the older version> <bundles of the newer version> <package> <trusted .sig> <foreign .sig> <signed repository>");
    const target = await read(older);
    onFinish(async () => {
      await endApps(target);
      await removed(target);
      fs.rmSync(drill, { recursive: true, force: true });
    });
    const feed = serve(packageFile, trusted, foreign, repository);
    if (process.platform === "linux") {
      await unlockedKeyring(process.env as Record<string, string>, path.join(drill, "keyring"));
      await byHand(target, await read(newer), feed);
      return nothingOfThePerson(feed);
    }
    const packaged = process.platform === "win32" ? await freshly(target, await read(newer)) : undefined;
    await click(target, feed, false);
    if (process.platform === "win32") await nothingLeft(target);
    if (process.platform === "darwin") await signature(target);
    await click(target, feed, true);
    await calledMeanwhile(target, feed, packaged, "once");
    await calledMeanwhile(target, feed, packaged, "in every app");
    if (packaged !== undefined) await twoSetups(target, await read(newer), packaged);
    if (packaged !== undefined) for (const closes of [true, false]) await overOpenApp(target, await read(newer), feed, packaged, closes);
    await brokenEngine(target, feed);
    await refusals(target, feed);
    await nextStarts(target, feed);
    await whileIdle(target, feed);
    await nothingOfThePerson(feed);
  });
