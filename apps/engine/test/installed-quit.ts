import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onFinish, row, run, script, stopPid, tracked, until, verdict } from "./harness.ts";
import { shown, type Target, targets } from "./installed-targets.ts";

const trash = path.join(os.homedir(), ".Trash");
const statusItem = "menu bar item 1 of menu bar 2";

const clicker = `import CoreGraphics
import Foundation
let point = CGPoint(x: Double(CommandLine.arguments[1])!, y: Double(CommandLine.arguments[2])!)
for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
  CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
  usleep(150_000)
}
`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const processes = async (name: string) => {
  const found = await run(["pgrep", "-x", name]);
  if (found.exitCode > 1) throw new Error(`The process lookup failed: ${shown(found)}`);
  return found.stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : [Number(line.trim())]));
};

type Shell = { readonly child: Bun.Subprocess<"ignore", "ignore", "pipe">; readonly lines: readonly string[]; readonly engine: number };

const launch = async (target: Target): Promise<Shell> => {
  const earlier = await processes(path.basename(target.engine));
  const child = Bun.spawn([target.shell], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  tracked(child.pid);
  const lines: string[] = [];
  void (async () => {
    let rest = "";
    for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop() ?? "";
      lines.push(...parts);
    }
  })();
  await until(async () => lines.includes("started"), 120_000, `The started line of the installed shell (stderr ${JSON.stringify(lines)})`);
  await until(async () => (await run([target.engine, "doctor"], { timeoutMs: 10_000 })).exitCode === 0, 60_000, "The answer of the installed engine");
  const engines = (await processes(path.basename(target.engine))).filter((pid) => !earlier.includes(pid));
  const [engine] = engines;
  if (engine === undefined || engines.length !== 1) throw new Error(`The shell started the engines ${JSON.stringify(engines)}, and the check needs exactly one.`);
  tracked(engine);
  return { child, lines, engine };
};

const ui = async (pid: number, query: string) => {
  const ran = await run(["osascript", "-e", `tell application "System Events" to tell (first process whose unix id is ${pid}) to ${query}`], { timeoutMs: 15_000 });
  if (ran.exitCode !== 0) throw new Error(`System Events refused "${query}": ${shown(ran)}`);
  return ran.stdout.trim();
};

const centre = async (pid: number, element: string) => {
  const [x, y, width, height] = (await ui(pid, `get {position, size} of ${element}`)).split(",").map((part) => Number(part.trim()));
  if (x === undefined || y === undefined || width === undefined || height === undefined || [x, y, width, height].some(Number.isNaN)) throw new Error(`${element} has no frame.`);
  return [Math.round(x + width / 2), Math.round(y + height / 2)] as const;
};

const pointer = async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-click-"));
  fs.writeFileSync(path.join(directory, "click.swift"), clicker);
  const built = await run(["swiftc", "-O", "-o", path.join(directory, "click"), path.join(directory, "click.swift")], { timeoutMs: 180_000 });
  if (built.exitCode !== 0) throw new Error(`The pointer helper does not build: ${shown(built)}`);
  return async (pid: number, element: string) => {
    const clicked = await run([path.join(directory, "click"), ...(await centre(pid, element)).map(String)]);
    if (clicked.exitCode !== 0) throw new Error(`The click on ${element} failed: ${shown(clicked)}`);
  };
};

type Click = Awaited<ReturnType<typeof pointer>>;

const quitFromTray = async (click: Click, shell: Shell) => {
  await click(shell.child.pid, statusItem);
  const menu = `menu 1 of ${statusItem}`;
  await until(async () => (await ui(shell.child.pid, `get name of every menu item of ${menu}`).catch(() => "")).includes("Quit"), 10_000, "The open tray menu");
  await click(shell.child.pid, `menu item "Quit" of ${menu}`);
};

type Receipt = { readonly exit: Shell["child"]["exitCode"]; readonly signal: Shell["child"]["signalCode"]; readonly retired: readonly string[]; readonly shell: boolean; readonly engine: boolean };

const receipt = (shell: Shell): Receipt => ({
  exit: shell.child.exitCode,
  signal: shell.child.signalCode,
  retired: shell.lines.filter((line) => line.startsWith("engine retired ")),
  shell: alive(shell.child.pid),
  engine: alive(shell.engine),
});

const quitted = (shell: Shell, seen: Receipt) => seen.exit === 0 && seen.signal === null && !seen.shell && !seen.engine && seen.retired.length === 1 && seen.retired[0] === `engine retired ${shell.engine}`;

const listed = () => new Set(fs.existsSync(trash) ? fs.readdirSync(trash) : []);

const finderScript = (bundle: string) => `tell application "Finder"
  set moved to delete (POSIX file ${JSON.stringify(bundle)})
  try
    return URL of moved
  on error
    return moved as text
  end try
end tell`;

const finderTrash = async (bundle: string) => {
  const before = listed();
  const moved = await run(["osascript", "-e", finderScript(bundle)], { timeoutMs: 60_000 });
  const added = [...listed()].filter((name) => !before.has(name));
  const reply = moved.stdout.trim();
  const named = (() => {
    try {
      return decodeURIComponent(reply);
    } catch {
      return reply;
    }
  })();
  const [name] = added;
  const finder = moved.exitCode === 0 && name !== undefined && added.length === 1 && named.includes(".Trash") && named.replace(/[/:]+$/, "").endsWith(name);
  return { moved, added, reply, finder };
};

const created: string[] = [];

const quitCase = async (target: Target, click: Click) => {
  const [bundle = ""] = target.payload;
  const shell = await launch(target);
  await quitFromTray(click, shell);
  await until(async () => shell.child.exitCode !== null || shell.child.signalCode !== null, 30_000, "The exit of the shell").catch(() => undefined);
  await until(async () => !alive(shell.engine), 10_000, "The exit of the engine").catch(() => undefined);
  const seen = receipt(shell);
  await row("quit: a click on the menu bar item and on Quit ends the shell with exit 0 and no signal, and the shell retires its engine", async () =>
    verdict(quitted(shell, seen), `${JSON.stringify(seen)}, engine pid ${shell.engine}`),
  );
  const atMove = receipt(shell);
  const moved = await finderTrash(bundle);
  created.push(...moved.added);
  await row("quit: the bundle goes to the Trash only after the Quit receipt", async () =>
    verdict(quitted(shell, atMove) && !fs.existsSync(bundle) && moved.added.length === 1, `at the move ${JSON.stringify(atMove)}, bundle left ${fs.existsSync(bundle)}, new in the Trash ${JSON.stringify(moved.added)}`),
  );
  await row("quit: Finder moves the bundle and names its item in the Trash", async () => verdict(moved.finder, `Finder ${shown(moved.moved)}, reply ${JSON.stringify(moved.reply)}, new in the Trash ${JSON.stringify(moved.added)}`));
};

const liveCase = async (target: Target) => {
  const [bundle = ""] = target.payload;
  const shell = await launch(target);
  const moved = await finderTrash(bundle);
  created.push(...moved.added);
  await row("live move: Finder moves the bundle of the running app and names its item in the Trash", async () =>
    verdict(moved.finder && !fs.existsSync(bundle), `Finder ${shown(moved.moved)}, reply ${JSON.stringify(moved.reply)}, bundle left ${fs.existsSync(bundle)}, new in the Trash ${JSON.stringify(moved.added)}`),
  );
  await Bun.sleep(5_000);
  const seen = receipt(shell);
  await row("live move: the moved app keeps its shell and engine and gives no exit receipt", async () =>
    verdict(seen.shell && seen.engine && seen.exit === null && seen.retired.length === 0, JSON.stringify(seen)),
  );
  await stopPid(shell.child.pid);
  await stopPid(shell.engine);
};

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The check installs the app, quits it and moves it to the Trash, so it runs only on a disposable CI runner (CI=true).");
  if (process.platform !== "darwin") throw new Error("The Quit and Trash check needs the macOS menu bar and Finder.");
  const factory = targets.darwin;
  if (factory === undefined) throw new Error("No installed target exists for darwin.");
  const target = await factory(path.resolve(process.argv[2] ?? "apps/desktop/target/release/bundle"));
  onFinish(async () => {
    for (const name of created) fs.rmSync(path.join(trash, name), { recursive: true, force: true });
  });
  const click = await pointer();
  for (const caseBody of [() => quitCase(target, click), () => liveCase(target)]) {
    const installed = await target.install();
    if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
    await caseBody();
  }
});
