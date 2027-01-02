import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onFinish, row, run, script, stopPid, tracked, until, verdict } from "./harness.ts";
import { shown, type Target, targets } from "./installed-targets.ts";

const trash = path.join(os.homedir(), ".Trash");
const statusItem = "menu bar item 1 of menu bar 2";

const helperSource = `import CoreGraphics
import Foundation
let arguments = CommandLine.arguments
if arguments[1] == "click" {
  let point = CGPoint(x: Double(arguments[2])!, y: Double(arguments[3])!)
  for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
    CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(150_000)
  }
} else {
  let owner = Int(arguments[2])!
  let level = Int(CGWindowLevelForKey(arguments[1] == "menu" ? .popUpMenuWindow : .normalWindow))
  for window in CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [] {
    guard window[kCGWindowOwnerPID as String] as? Int == owner, window[kCGWindowLayer as String] as? Int == level, (window[kCGWindowAlpha as String] as? Double ?? 0) > 0,
      let bounds = window[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds) else { continue }
    print(frame.minX, frame.minY, frame.maxX, frame.maxY)
  }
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

const processes = async (program: string, ...options: readonly string[]) => {
  const found = await run(["pgrep", ...options, "-x", path.basename(program)]);
  if (found.exitCode > 1) throw new Error(`The process lookup failed: ${shown(found)}`);
  return found.stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : [Number(line.trim())]));
};

type Shell = { readonly child: Bun.Subprocess<"ignore", "ignore", "pipe">; readonly lines: readonly string[]; readonly engine: number; readonly helpers: () => Promise<readonly number[]>; readonly left: () => Promise<readonly number[]> };

const launch = async (target: Target, ...options: readonly string[]): Promise<Shell> => {
  const earlier = await processes(target.engine);
  const child = Bun.spawn([target.shell, ...options], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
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
  const engines = await processes(target.engine, "-P", String(child.pid));
  const [engine] = engines;
  if (engine === undefined || engines.length !== 1) throw new Error(`The shell started the engines ${JSON.stringify(engines)}, and the check needs exactly one.`);
  tracked(engine);
  return {
    child,
    lines,
    engine,
    helpers: () => processes(target.engine, "-P", String(engine)),
    left: async () => (await processes(target.engine)).filter((pid) => !earlier.includes(pid)),
  };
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

const screen = async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-screen-"));
  const helper = path.join(directory, "screen");
  fs.writeFileSync(`${helper}.swift`, helperSource);
  const built = await run(["swiftc", "-O", "-o", helper, `${helper}.swift`], { timeoutMs: 180_000 });
  if (built.exitCode !== 0) throw new Error(`The screen helper does not build: ${shown(built)}`);
  const frames = async (kind: "menu" | "window", pid: number) => {
    const listed = await run([helper, kind, String(pid)]);
    if (listed.exitCode !== 0) throw new Error(`The window list failed: ${shown(listed)}`);
    return listed.stdout.split("\n").flatMap((line) => {
      const [left, top, right, bottom] = line.trim().split(" ").map(Number);
      return left === undefined || top === undefined || right === undefined || bottom === undefined ? [] : [{ left, top, right, bottom }];
    });
  };
  const click = async ([x, y]: readonly [number, number]) => {
    const clicked = await run([helper, "click", String(x), String(y)]);
    if (clicked.exitCode !== 0) throw new Error(`The click at ${x}, ${y} failed: ${shown(clicked)}`);
  };
  return { menus: (pid: number) => frames("menu", pid), windows: (pid: number) => frames("window", pid), click };
};

type Screen = Awaited<ReturnType<typeof screen>>;

type Frame = Awaited<ReturnType<Screen["menus"]>>[number];

const drawnMenu = async (on: Screen, pid: number) => {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; await Bun.sleep(50)) {
    const [menu] = await on.menus(pid);
    if (menu !== undefined) return menu;
  }
  return undefined;
};

const inside = ([x, y]: readonly [number, number], frame: Frame) => frame.left <= x && x < frame.right && frame.top <= y && y < frame.bottom;

const quitFromTray = async (on: Screen, shell: Shell) => {
  const pid = shell.child.pid;
  const quit = `menu item "Quit" of menu 1 of ${statusItem}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    await on.click(await centre(pid, statusItem));
    const menu = await drawnMenu(on, pid);
    if (menu === undefined) {
      await run(["osascript", "-e", 'tell application "System Events" to key code 53']);
      continue;
    }
    const target = await centre(pid, quit);
    if (!inside(target, menu)) throw new Error(`The Quit item at ${target.join(", ")} lies outside the drawn tray menu ${JSON.stringify(menu)}.`);
    return on.click(target);
  }
  throw new Error("Three clicks on the menu bar item drew no tray menu.");
};

type Receipt = { readonly exit: Shell["child"]["exitCode"]; readonly signal: Shell["child"]["signalCode"]; readonly retired: readonly string[]; readonly shell: boolean; readonly engine: boolean; readonly left: readonly number[] };

const receipt = async (shell: Shell): Promise<Receipt> => ({
  exit: shell.child.exitCode,
  signal: shell.child.signalCode,
  retired: shell.lines.filter((line) => line.startsWith("engine retired ")),
  shell: alive(shell.child.pid),
  engine: alive(shell.engine),
  left: await shell.left(),
});

const quitted = (shell: Shell, seen: Receipt) => seen.exit === 0 && seen.signal === null && !seen.shell && !seen.engine && seen.left.length === 0 && seen.retired.length === 1 && seen.retired[0] === `engine retired ${shell.engine}`;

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

const firstPage = (shell: Shell) =>
  until(async () => shell.lines.some((line) => line.startsWith("shown ")), 60_000, `The first shown page of the installed shell (stderr ${JSON.stringify(shell.lines)})`);

const reopenCase = async (target: Target, on: Screen) => {
  const [bundle = ""] = target.payload;
  const shell = await launch(target, "--background");
  await firstPage(shell);
  const before = await on.windows(shell.child.pid);
  const opened = await run(["open", "-a", bundle]);
  await until(async () => (await on.windows(shell.child.pid)).length > 0, 10_000, "The window of the opened app").catch(() => undefined);
  const after = await on.windows(shell.child.pid);
  await row("reopen: an app that started in the background shows its window when a person opens it again", async () =>
    verdict(before.length === 0 && opened.exitCode === 0 && after.length === 1, `windows before ${JSON.stringify(before)}, open ${shown(opened)}, windows after ${JSON.stringify(after)}, stderr ${JSON.stringify(shell.lines)}`),
  );
  await stopPid(shell.child.pid);
  await stopPid(shell.engine);
};

const quitCase = async (target: Target, on: Screen) => {
  const [bundle = ""] = target.payload;
  const shell = await launch(target);
  await firstPage(shell);
  await until(async () => (await shell.helpers()).length > 0, 30_000, "The file check of the engine");
  const helpers = await shell.helpers();
  await quitFromTray(on, shell);
  await until(async () => shell.child.exitCode !== null || shell.child.signalCode !== null, 30_000, "The exit of the shell").catch(() => undefined);
  await until(async () => (await shell.left()).length === 0, 10_000, "The exit of the engine and its file check").catch(() => undefined);
  const seen = await receipt(shell);
  await row("quit: a click on the menu bar item and on Quit ends the shell with exit 0 and no signal, the shell retires its engine, and the file check of the engine ends", async () =>
    verdict(quitted(shell, seen), `${JSON.stringify(seen)}, engine pid ${shell.engine}, file check before ${JSON.stringify(helpers)}`),
  );
  const atMove = await receipt(shell);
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
  const seen = await receipt(shell);
  await row("live move: the moved app keeps its shell and engine and gives no exit receipt", async () =>
    verdict(seen.shell && seen.engine && seen.exit === null && seen.retired.length === 0, JSON.stringify(seen)),
  );
  await stopPid(shell.child.pid);
  await stopPid(shell.engine);
};

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The check installs the app, quits it and moves it to the Trash, so it runs only on a disposable CI runner (CI=true).");
  if (process.platform !== "darwin") throw new Error("The check needs the macOS menu bar and Finder.");
  const factory = targets.darwin;
  if (factory === undefined) throw new Error("No installed target exists for darwin.");
  const target = await factory(path.resolve(process.argv[2] ?? "apps/desktop/target/release/bundle"));
  onFinish(async () => {
    for (const name of created) fs.rmSync(path.join(trash, name), { recursive: true, force: true });
  });
  const on = await screen();
  for (const caseBody of [() => reopenCase(target, on), () => quitCase(target, on), () => liveCase(target)]) {
    const installed = await target.install();
    if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
    await caseBody();
  }
});
