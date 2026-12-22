import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { BunServices } from "@effect/platform-bun";
import { Duration, Effect, Option, PubSub, Schedule, Schema } from "effect";
import { locate } from "../locator.ts";
import { legacyLayout } from "../profile.ts";
import { type Generation, generation } from "../supervisor.ts";

const { values } = parseArgs({
  options: {
    option: { type: "string" },
    label: { type: "string" },
    fault: { type: "boolean", default: false },
    reference: { type: "string" },
    out: { type: "string" },
    flag: { type: "string", multiple: true, default: [] },
    env: { type: "string", multiple: true, default: [] },
    wrap: { type: "string" },
    after: { type: "string" },
    executable: { type: "string" },
    wait: { type: "string", default: "25" },
    deadline: { type: "string", default: "150" },
    restart: { type: "boolean", default: false },
    stub: { type: "boolean", default: false },
    desktop: { type: "string" },
    "desktop-tool": { type: "string" },
    xvfb: { type: "string" },
  },
});

type Mode = "plain" | "pipe";
type Fault = "covered" | "unfocused";

const option = values.option ?? "R0";
const label = values.label ?? option;
const out = path.resolve(values.out ?? "d7-out");
mkdirSync(out, { recursive: true });
const started = performance.now();
setTimeout(() => {
  console.info(`D7-MATRIX ${JSON.stringify({ option, label, fault: values.fault, platform: process.platform, arch: process.arch, result: { failed: `no result within ${values.deadline} s` } })}`);
  process.exit(2);
}, Number(values.deadline) * 1000).unref();
const elapsed = () => Math.round(performance.now() - started);

const reports: Record<string, { readonly at: number; readonly body: unknown }> = {};
const headers: Record<string, { readonly at: number; readonly headers: Record<string, string> }> = {};
const record = (name: string, request: Request) => {
  headers[name] ??= { at: elapsed(), headers: Object.fromEntries(request.headers) };
};

const acceptCh = "Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch, Sec-CH-UA-Model, Sec-CH-UA-Bitness, Sec-CH-UA-WoW64, Sec-CH-UA-Form-Factors";

const identityScript = `
const highEntropy = ["architecture", "bitness", "model", "platformVersion", "fullVersionList", "uaFullVersion", "wow64", "formFactors"];
const identity = async () => {
  const data = navigator.userAgentData;
  return {
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    brands: data ? data.brands.map(({ brand, version }) => ({ brand, version })) : null,
    mobile: data ? data.mobile : null,
    uaPlatform: data ? data.platform : null,
    high: data ? await data.getHighEntropyValues(highEntropy).catch((error) => String(error)) : null,
    webdriver: navigator.webdriver,
    languages: navigator.languages,
    hardwareConcurrency: navigator.hardwareConcurrency,
  };
};
const report = (name, body) => fetch("/report/" + name, { method: "POST", body: JSON.stringify(body) });
`;

const workerScript = `${identityScript}
(async () => {
  try {
    await fetch("/worker-ping");
    await report("worker", { identity: await identity() });
  } catch (error) {
    await report("worker", { error: String(error) });
  }
})();
`;

const serviceWorkerScript = `${identityScript}
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  try {
    await fetch("/sw-ping");
    await report("sw", { identity: await identity() });
  } catch (error) {
    await report("sw", { error: String(error) });
  }
})()));
`;

const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><title>d7 probe</title></head><body><p>d7 probe</p><script>${identityScript}
const graphics = (kind) => {
  try {
    const context = document.createElement("canvas").getContext(kind);
    if (!context) return null;
    const info = context.getExtension("WEBGL_debug_renderer_info");
    return info ? { vendor: context.getParameter(info.UNMASKED_VENDOR_WEBGL), renderer: context.getParameter(info.UNMASKED_RENDERER_WEBGL) } : { vendor: context.getParameter(context.VENDOR), renderer: context.getParameter(context.RENDERER), masked: true };
  } catch (error) {
    return String(error);
  }
};
(async () => {
  try {
    if (document.readyState !== "complete") await new Promise((resolve) => addEventListener("load", resolve, { once: true }));
    const frame = await new Promise((resolve) => { requestAnimationFrame(() => resolve(true)); setTimeout(() => resolve(false), 1500); });
    const d7 = { visibility: document.visibilityState, focus: document.hasFocus(), inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight], sized: [innerWidth, innerHeight, outerWidth, outerHeight].every((size) => size > 0), frame };
    const coherence = { screen: [screen.width, screen.height], avail: [screen.availWidth, screen.availHeight], availOrigin: [screen.availLeft, screen.availTop], dpr: devicePixelRatio, colorDepth: screen.colorDepth, position: [screenX, screenY] };
    await fetch("/page-ping");
    new Worker("/worker.js");
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js" + location.search).catch((error) => report("sw", { error: String(error) }));
    else report("sw", { error: "no navigator.serviceWorker" });
    await report("page", { d7, coherence, identity: await identity(), webgl: { webgl1: graphics("webgl"), webgl2: graphics("webgl2") } });
  } catch (error) {
    await report("page", { error: String(error) });
  }
})();
</script></body></html>`;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname.startsWith("/report/")) {
      const name = pathname.slice("/report/".length);
      reports[name] ??= { at: elapsed(), body: await request.json() };
      return new Response(null, { status: 204 });
    }
    const javascript = { "content-type": "text/javascript", "cache-control": "no-store" };
    if (pathname === "/page") {
      record("document", request);
      return new Response(pageHtml, { headers: { "content-type": "text/html; charset=utf-8", "accept-ch": acceptCh, "cache-control": "no-store" } });
    }
    if (pathname === "/cover") return new Response("<!doctype html><title>cover</title><p>cover</p>", { headers: { "content-type": "text/html" } });
    if (pathname === "/worker.js") return (record("workerScript", request), new Response(workerScript, { headers: javascript }));
    if (pathname === "/sw.js") return (record("serviceWorkerScript", request), new Response(serviceWorkerScript, { headers: javascript }));
    if (pathname === "/page-ping" || pathname === "/worker-ping" || pathname === "/sw-ping") return (record(pathname.slice(1), request), new Response("ok"));
    return new Response(null, { status: 404 });
  },
});
const origin = `http://127.0.0.1:${server.port}`;
const pageUrl = `${origin}/page`;
const coverUrl = `${origin}/cover`;

const Reference = Schema.Struct({
  page: Schema.Struct({
    d7: Schema.Struct({ outer: Schema.Tuple([Schema.Number, Schema.Number]) }),
    coherence: Schema.Struct({
      screen: Schema.Tuple([Schema.Number, Schema.Number]),
      avail: Schema.Tuple([Schema.Number, Schema.Number]),
      availOrigin: Schema.Tuple([Schema.Number, Schema.Number]),
      dpr: Schema.Number,
    }),
    identity: Schema.Struct({
      userAgent: Schema.String,
      platform: Schema.String,
      brands: Schema.Array(Schema.Struct({ brand: Schema.String, version: Schema.String })),
      mobile: Schema.Boolean,
      uaPlatform: Schema.String,
      languages: Schema.Array(Schema.String),
      high: Schema.Struct({
        architecture: Schema.String,
        bitness: Schema.String,
        model: Schema.String,
        platformVersion: Schema.String,
        uaFullVersion: Schema.String,
        wow64: Schema.Boolean,
        fullVersionList: Schema.Array(Schema.Struct({ brand: Schema.String, version: Schema.String })),
        formFactors: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    }),
  }),
  headers: Schema.Struct({ document: Schema.Struct({ headers: Schema.Record(Schema.String, Schema.String) }) }),
});
type Reference = typeof Reference.Type;

const reference = (): Reference | undefined => {
  if (values.reference === undefined) return undefined;
  const line = readFileSync(values.reference, "utf8").trim();
  return Schema.decodeUnknownSync(Reference)(JSON.parse(line));
};

const machineFlags = (known: Reference) => {
  const { screen, avail, availOrigin, dpr } = known.page.coherence;
  const physical = (size: number) => Math.round(size * dpr);
  const [width, height] = known.page.d7.outer;
  return [
    `--window-size=${width},${height}`,
    `--screen-info={0,0 ${physical(screen[0])}x${physical(screen[1])} devicePixelRatio=${dpr} workAreaLeft=${physical(availOrigin[0])} workAreaTop=${physical(availOrigin[1])} workAreaRight=${physical(screen[0] - availOrigin[0] - avail[0])} workAreaBottom=${physical(screen[1] - availOrigin[1] - avail[1])}}`,
  ];
};

const overrideOf = (known: Reference) => {
  const { identity } = known.page;
  const { high } = identity;
  return {
    userAgent: identity.userAgent.replace("HeadlessChrome/", "Chrome/"),
    acceptLanguage: identity.languages.join(","),
    platform: identity.platform,
    userAgentMetadata: {
      brands: identity.brands,
      fullVersionList: high.fullVersionList,
      fullVersion: high.uaFullVersion,
      platform: identity.uaPlatform,
      platformVersion: high.platformVersion,
      architecture: high.architecture,
      model: high.model,
      mobile: identity.mobile,
      bitness: high.bitness,
      wow64: high.wow64,
      ...(high.formFactors === undefined ? {} : { formFactors: high.formFactors }),
    },
  };
};

type Setup = {
  readonly mode: Mode;
  readonly fault: Fault;
  readonly flags: (known: Reference | undefined) => ReadonlyArray<string>;
  readonly create?: Readonly<Record<string, boolean | string>>;
  readonly window?: Readonly<Record<string, number | string>>;
  readonly hidden?: boolean;
  readonly override?: boolean;
  readonly atUrl?: boolean;
};

const setups: Readonly<Record<string, Setup>> = {
  R0: { mode: "plain", fault: "covered", flags: () => [] },
  HEADED: { mode: "plain", fault: "covered", flags: () => [] },
  PB: { mode: "pipe", fault: "covered", flags: () => [], create: { background: true }, atUrl: true },
  PF: { mode: "pipe", fault: "covered", flags: () => [], create: { background: false }, atUrl: true },
  PH: { mode: "pipe", fault: "unfocused", flags: () => [], create: { background: true, hidden: true }, hidden: true, atUrl: true },
  R1: { mode: "pipe", fault: "covered", flags: () => [], create: { background: true } },
  O1: { mode: "pipe", fault: "unfocused", flags: () => [], create: { background: true, hidden: true }, hidden: true },
  O2: { mode: "pipe", fault: "covered", flags: () => ["--headless=new"], create: {} },
  O3: {
    mode: "pipe",
    fault: "covered",
    flags: (known) => {
      if (known === undefined) throw new Error("O3 needs --reference with the R0 line of this machine.");
      return ["--headless=new", ...machineFlags(known)];
    },
    create: {},
    override: true,
  },
  O3F: {
    mode: "pipe",
    fault: "covered",
    flags: (known) => {
      if (known === undefined) throw new Error("O3F needs --reference with the R0 line of this machine.");
      return ["--headless=new", ...machineFlags(known), `--user-agent=${overrideOf(known).userAgent}`];
    },
    create: {},
    override: true,
  },
  O7: { mode: "pipe", fault: "covered", flags: () => ["--window-position=-32000,-32000"], create: { newWindow: true, background: false }, window: { left: -32000, top: -32000, windowState: "normal" } },
  O8: { mode: "pipe", fault: "covered", flags: () => [], create: { newWindow: true, background: false }, window: { windowState: "minimized" } },
};

const setup = setups[option];
if (setup === undefined) throw new Error(`Unknown option ${option}; known: ${Object.keys(setups).join(", ")}.`);

const run = (command: ReadonlyArray<string>, timeout = 30_000) => {
  const done = Bun.spawnSync([...command], { stdout: "pipe", stderr: "pipe", timeout });
  return { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString() };
};

type Process = { readonly pid: number; readonly ppid: number; readonly command: string; readonly cpu: number };

const seconds = (text: string) => text.split(":").reduce((total, part) => total * 60 + Number(part), 0);

const processes = (): ReadonlyArray<Process> => {
  if (process.platform === "win32") {
    const listed = run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,KernelModeTime,UserModeTime | ConvertTo-Json -Compress"], 60_000);
    const rows: ReadonlyArray<{ ProcessId: number; ParentProcessId: number; CommandLine: string | null; KernelModeTime: number; UserModeTime: number }> = JSON.parse(listed.stdout);
    return rows.map((row) => ({ pid: row.ProcessId, ppid: row.ParentProcessId, command: row.CommandLine ?? "", cpu: (row.KernelModeTime + row.UserModeTime) / 1e7 }));
  }
  const listed = run(["ps", "-A", "-ww", "-o", "pid=,ppid=,time=,command="]);
  return listed.stdout
    .split("\n")
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (match === null) return [];
      const [, pid = "0", ppid = "0", time = "0", command = ""] = match;
      if (process.platform === "linux") {
        try {
          const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ") ?? [];
          return [{ pid: Number(pid), ppid: Number(ppid), command, cpu: (Number(fields[11]) + Number(fields[12])) / 100 }];
        } catch {
          return [];
        }
      }
      return [{ pid: Number(pid), ppid: Number(ppid), command, cpu: seconds(time) }];
    });
};

const treeOf = (listed: ReadonlyArray<Process>, roots: ReadonlyArray<number>, profile: string) => {
  const members = new Set([...roots, ...listed.filter(({ command }) => command.includes(profile)).map(({ pid }) => pid)]);
  for (let grown = true; grown; ) {
    grown = false;
    for (const { pid, ppid } of listed) {
      if (!members.has(pid) && members.has(ppid)) {
        members.add(pid);
        grown = true;
      }
    }
  }
  return listed.filter(({ pid }) => members.has(pid));
};

const cpuOf = (roots: ReadonlyArray<number>, profile: string) => new Map(treeOf(processes(), roots, profile).map(({ pid, cpu }) => [pid, cpu]));

const macWindows = `ObjC.import("CoreGraphics");
function run(argv) {
  const pids = argv[0].split(",").map(Number);
  const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID));
  const found = [];
  for (let index = 0; index < list.count; index++) {
    const window = list.objectAtIndex(index);
    const pid = window.objectForKey("kCGWindowOwnerPID").intValue;
    if (!pids.includes(pid)) continue;
    const bounds = window.objectForKey("kCGWindowBounds");
    const onscreen = window.objectForKey("kCGWindowIsOnscreen");
    found.push({ pid, layer: window.objectForKey("kCGWindowLayer").intValue, onscreen: onscreen ? onscreen.boolValue : false, bounds: [bounds.objectForKey("X").doubleValue, bounds.objectForKey("Y").doubleValue, bounds.objectForKey("Width").doubleValue, bounds.objectForKey("Height").doubleValue] });
  }
  return JSON.stringify(found);
}`;

const windowsScript = String.raw`param([string]$Pids, [string]$Shot)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class D7Windows {
  public delegate bool EnumProc(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr data);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr window, int index);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out RECT rect);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static List<string> List(HashSet<uint> pids) {
    var found = new List<string>();
    EnumWindows((window, data) => {
      uint pid; GetWindowThreadProcessId(window, out pid);
      if (!pids.Contains(pid)) return true;
      RECT rect; GetWindowRect(window, out rect);
      int cloaked; DwmGetWindowAttribute(window, 14, out cloaked, 4);
      int style = GetWindowLong(window, -20);
      bool owned = GetWindow(window, 4) != IntPtr.Zero;
      bool visible = IsWindowVisible(window);
      bool taskbar = visible && cloaked == 0 && ((style & 0x40000) != 0 || (!owned && (style & 0x80) == 0));
      var text = new StringBuilder(256); GetWindowText(window, text, 256);
      found.Add(String.Format("{{\"pid\":{0},\"visible\":{1},\"iconic\":{2},\"cloaked\":{3},\"taskbar\":{4},\"bounds\":[{5},{6},{7},{8}],\"title\":\"{9}\"}}", pid, visible ? "true" : "false", IsIconic(window) ? "true" : "false", cloaked, taskbar ? "true" : "false", rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top, text.ToString().Replace("\\", "\\\\").Replace("\"", "'")));
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$set = New-Object 'System.Collections.Generic.HashSet[uint32]'
foreach ($id in $Pids.Split(',')) { [void]$set.Add([uint32]$id) }
$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bitmap.Size)
$bitmap.Save($Shot, [System.Drawing.Imaging.ImageFormat]::Png)
"[" + ([D7Windows]::List($set) -join ",") + "]"
`;

const desktop = (pids: ReadonlyArray<number>, name: string) => {
  const shot = path.join(out, `${name}-desktop.png`);
  const list = pids.join(",");
  if (process.platform === "darwin") {
    const capture = run(["screencapture", "-x", shot, path.join(out, `${name}-desktop-2.png`)]);
    const windows = run(["osascript", "-l", "JavaScript", "-e", macWindows, list]);
    const dock = run(["lsappinfo", "list"])
      .stdout.split(/\n\s*\d+\) /)
      .flatMap((block) => {
        const pid = Number(/pid = (\d+)/.exec(block)?.[1]);
        return pids.includes(pid) ? [{ pid, name: /^"([^"]*)"/.exec(block)?.[1] ?? null, type: /type="([^"]*)"/.exec(block)?.[1] ?? null }] : [];
      });
    return { screenshot: capture.code === 0 ? path.basename(shot) : `failed: ${capture.stderr.trim()}`, windows: windows.code === 0 ? JSON.parse(windows.stdout) : `failed: ${windows.stderr.trim()}`, dock };
  }
  if (process.platform === "linux") {
    const capture = run(["import", "-window", "root", shot]);
    const windows = run(["wmctrl", "-lpG"]);
    const owned = windows.code === 0 ? windows.stdout.split("\n").filter((line) => pids.includes(Number(line.split(/\s+/)[2]))) : `failed: ${windows.stderr.trim()}`;
    return { screenshot: capture.code === 0 ? path.basename(shot) : `failed: ${capture.stderr.trim()}`, windows: owned, display: process.env["DISPLAY"] ?? null };
  }
  const script = path.join(out, "d7-windows.ps1");
  writeFileSync(script, windowsScript);
  const listed = run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Pids", list, "-Shot", shot], 60_000);
  rmSync(script, { force: true });
  let windows: unknown;
  try {
    windows = JSON.parse(listed.stdout);
  } catch {
    windows = `failed: ${listed.stderr.trim() || listed.stdout.trim()}`;
  }
  return { screenshot: existsSync(shot) ? path.basename(shot) : `failed: ${listed.stderr.trim()}`, windows };
};

const settled = async (deadline: number) => {
  while (elapsed() < deadline && (reports["page"] === undefined || reports["worker"] === undefined || reports["sw"] === undefined)) await Bun.sleep(100);
};

const measure = async (roots: ReadonlyArray<number>, profile: string) => {
  await settled(elapsed() + Number(values.wait) * 1000);
  const firstRead = reports["page"]?.at ?? null;
  const before = cpuOf(roots, profile);
  await Bun.sleep(10_000);
  const cpu = [...cpuOf(roots, profile)].reduce((sum, [pid, now]) => sum + now - (before.get(pid) ?? 0), 0);
  const tree = treeOf(processes(), roots, profile).map(({ pid }) => pid);
  const seen = desktop(tree, `${label}${values.fault ? "-fault" : ""}`);
  return { firstReadMs: firstRead, documentMs: headers["document"]?.at ?? null, cpuSecondsOver10s: Math.round(cpu * 100) / 100, processes: tree.length, desktop: seen };
};

const environment = Object.fromEntries(values.env.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
const wrapper: ReadonlyArray<string> = values.wrap === undefined ? [] : JSON.parse(values.wrap);

const executableOf = () => (values.executable === undefined ? Effect.map(locate, ({ executable }) => executable) : Effect.succeed(values.executable));

const plain = (executable: string, flags: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "d7-plain-"));
    const profile = path.join(directory, "profile");
    const urls = values.fault ? [coverUrl, pageUrl] : [pageUrl];
    const child = Bun.spawn([...wrapper, executable, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", ...flags, ...urls], { env: { ...process.env, ...environment }, stdout: "ignore", stderr: "pipe" });
    const after = values.after === undefined ? undefined : Bun.spawn(JSON.parse(values.after.replaceAll("{pid}", String(child.pid)).replaceAll("{profile}", profile.replaceAll("\\", "\\\\"))), { stdout: "pipe", stderr: "pipe" });
    try {
      const measured = await measure([child.pid], profile);
      return { chrome: { pid: child.pid, version: null }, setup: { after: after === undefined ? null : `pid ${after.pid}` }, measured };
    } finally {
      after?.kill();
      child.kill();
      await Promise.race([child.exited, Bun.sleep(10_000)]);
      for (const { pid } of treeOf(processes(), [], profile)) {
        try {
          process.kill(pid);
        } catch {
          continue;
        }
      }
      await Bun.sleep(1000);
      rmSync(directory, { recursive: true, force: true });
    }
  });

const Created = Schema.Struct({ targetId: Schema.String });
const Attached = Schema.Struct({ sessionId: Schema.String });
const WindowOf = Schema.Struct({ windowId: Schema.Number, bounds: Schema.Unknown });
const AttachedEvent = Schema.Struct({ sessionId: Schema.String, targetInfo: Schema.Struct({ type: Schema.String, url: Schema.String }), waitingForDebugger: Schema.Boolean });

const outcome = <A, R>(effect: Effect.Effect<A, unknown, R>) => Effect.match(effect, { onSuccess: (value) => ({ ok: value }), onFailure: (failure) => ({ failed: `${String(failure)} ${JSON.stringify(failure)}` }) });

const overridden = (chrome: Generation, override: ReturnType<typeof overrideOf>, applied: Array<unknown>) =>
  Effect.gen(function* () {
    const events = yield* chrome.events;
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          const event = yield* PubSub.take(events);
          if (event.method !== "Target.attachedToTarget") return;
          const attached = Schema.decodeUnknownOption(AttachedEvent)(event.params);
          if (Option.isNone(attached)) return;
          const { sessionId, targetInfo } = attached.value;
          const page = targetInfo.type === "page";
          const [network, emulation, nested, resumed] = yield* Effect.all(
            [
              outcome(chrome.call("Network.setUserAgentOverride", override, sessionId)),
              page ? outcome(chrome.call("Emulation.setUserAgentOverride", override, sessionId)) : Effect.succeed(null),
              page ? outcome(chrome.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId)) : Effect.succeed(null),
              outcome(chrome.call("Runtime.runIfWaitingForDebugger", undefined, sessionId)),
            ],
            { concurrency: "unbounded" },
          );
          applied.push({ type: targetInfo.type, url: targetInfo.url, network, emulation, nested, resumed });
        }),
      ),
    );
    return yield* outcome(chrome.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }));
  });

const piped = (executable: string, flags: ReadonlyArray<string>, known: Reference | undefined) =>
  Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(path.join(tmpdir(), "d7-pipe-"))),
        (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true })),
      );
      const layout = legacyLayout(directory);
      const chrome = yield* generation({ executable, layout, admission: Effect.void, flags });
      const version = yield* outcome(chrome.call("Browser.getVersion"));
      const steps: Record<string, unknown> = {};
      const applied: Array<unknown> = [];
      if (setup.override === true && known !== undefined) steps["autoAttach"] = yield* overridden(chrome, overrideOf(known), applied);
      const created = yield* chrome.call("Target.createTarget", { url: "about:blank", ...setup.create }).pipe(
        Effect.retry({ while: (failure) => failure._tag === "Refused" && failure.detail.includes("remote debugging"), schedule: Schedule.spaced(Duration.millis(25)) }),
        Effect.timeout(Duration.seconds(5)),
        Effect.flatMap(Schema.decodeUnknownEffect(Created)),
      );
      const { sessionId } = yield* Effect.flatMap(chrome.call("Target.attachToTarget", { targetId: created.targetId, flatten: true }), Schema.decodeUnknownEffect(Attached));
      if (setup.hidden === true) {
        if (!(values.fault && setup.fault === "unfocused")) steps["focus"] = yield* outcome(chrome.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId));
        steps["metrics"] = yield* outcome(chrome.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 0, mobile: false }, sessionId));
      }
      if (setup.window !== undefined) {
        const window = yield* Effect.flatMap(chrome.call("Browser.getWindowForTarget", { targetId: created.targetId }), Schema.decodeUnknownEffect(WindowOf));
        steps["window"] = yield* outcome(chrome.call("Browser.setWindowBounds", { windowId: window.windowId, bounds: setup.window }));
      }
      if (values.fault && setup.fault === "covered") steps["cover"] = yield* outcome(chrome.call("Target.createTarget", { url: coverUrl, background: false }));
      steps["navigate"] = yield* outcome(Effect.andThen(chrome.call("Page.enable", undefined, sessionId), chrome.call("Page.navigate", { url: pageUrl }, sessionId)));
      const measured = yield* Effect.promise(() => measure([chrome.pid], layout.profile));
      steps["windowAfter"] = yield* outcome(chrome.call("Browser.getWindowForTarget", { targetId: created.targetId }));
      steps["targets"] = yield* outcome(chrome.call("Target.getTargets", { filter: [{}] }));
      steps["overrides"] = applied;
      return { chrome: { pid: chrome.pid, version }, setup: steps, measured };
    }),
  );

const forget = () => {
  for (const key of Object.keys(reports)) delete reports[key];
  for (const key of Object.keys(headers)) delete headers[key];
};

const privateDesktop = (name: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const { dlopen, FFIType, ptr } = await import("bun:ffi");
      const user32 = dlopen("user32.dll", {
        CreateDesktopW: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.ptr },
        CloseDesktop: { args: [FFIType.ptr], returns: FFIType.i32 },
      }).symbols;
      const kernel32 = dlopen("kernel32.dll", { GetLastError: { args: [], returns: FFIType.u32 } }).symbols;
      const wideName = Buffer.from(`${name}\0`, "utf16le");
      const handle = user32.CreateDesktopW(ptr(wideName), null, null, 0, 0x10000000, null);
      if (handle === null) throw new Error(`CreateDesktopW failed with error ${kernel32.GetLastError()}`);
      return { close: () => user32.CloseDesktop(handle) };
    }),
    (made) => Effect.sync(made.close),
  );

const privateDisplay = (script: string, folder: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      mkdirSync(folder, { recursive: true });
      const child = Bun.spawn([script], { env: { ...process.env, ...environment, D7_OUT: folder }, stdout: "pipe", stderr: Bun.file(path.join(folder, "helper.err")) });
      const reader = child.stdout.getReader();
      let text = "";
      while (!text.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`the display helper ended: ${text}`);
        text += new TextDecoder().decode(value);
      }
      const [, display = "", authority = ""] = text.trim().split(" ");
      return { child, env: { DISPLAY: display, XAUTHORITY: authority } };
    }),
    ({ child }) =>
      Effect.promise(async () => {
        child.kill("SIGTERM");
        await Promise.race([child.exited, Bun.sleep(15_000)]);
      }),
  );

const stubExtension = (directory: string) => {
  const stub = path.join(directory, "stub");
  mkdirSync(stub, { recursive: true });
  writeFileSync(path.join(stub, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "probe stub", version: "1", background: { service_worker: "worker.js" } }));
  writeFileSync(path.join(stub, "worker.js"), "self.addEventListener('install', () => {});\n");
  return stub;
};

const rowed = (executable: string, flags: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(path.join(tmpdir(), "p8-row-"))),
        (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true })),
      );
      const layout = legacyLayout(path.join(directory, "account"));
      const env: Record<string, string> = { ...environment };
      if (values.desktop !== undefined) {
        yield* privateDesktop(values.desktop);
        env["D7_DESKTOP"] = values.desktop;
      }
      if (values.xvfb !== undefined) Object.assign(env, (yield* privateDisplay(values.xvfb, path.join(out, `${label}${values.fault ? "-fault" : ""}-private`))).env);
      const stub = values.stub ? stubExtension(directory) : undefined;
      const rounds = values.restart ? 2 : 1;
      const steps: Record<string, unknown> = { env: Object.keys(env) };
      const opened = (chrome: Generation, round: number) =>
        Effect.gen(function* () {
          const last = round === rounds;
          const url = `${pageUrl}?round=${round}`;
          const covered = last && values.fault && setup.fault === "covered";
          if (stub !== undefined) steps[`stub${round}`] = yield* outcome(chrome.call("Extensions.loadUnpacked", { path: stub }));
          steps[`targetsBefore${round}`] = yield* outcome(chrome.call("Target.getTargets", { filter: [{}] }));
          const tries = { count: 0, last: "", firstMs: 0, acceptedMs: 0 };
          tries.firstMs = elapsed();
          const created = yield* Effect.suspend(() => {
            tries.count++;
            return chrome.call("Target.createTarget", { url: covered ? "about:blank" : url, ...setup.create });
          }).pipe(
            Effect.tapError((failure) => Effect.sync(() => (tries.last = "detail" in failure ? String(failure.detail) : failure._tag))),
            Effect.retry({ while: (failure) => failure._tag === "Refused", schedule: Schedule.spaced(Duration.millis(25)) }),
            Effect.timeoutOption(Duration.seconds(5)),
          );
          tries.acceptedMs = elapsed();
          steps[`create${round}`] = { ...tries, accepted: Option.isSome(created) };
          if (Option.isNone(created)) return yield* Effect.fail(`round ${round}: Target.createTarget refused for 5 s after ${tries.count} attempts: ${tries.last}`);
          const { targetId } = yield* Schema.decodeUnknownEffect(Created)(created.value);
          const { sessionId } = yield* Effect.flatMap(chrome.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Attached));
          if (setup.hidden === true) {
            if (!(last && values.fault && setup.fault === "unfocused")) steps[`focus${round}`] = yield* outcome(chrome.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId));
            steps[`metrics${round}`] = yield* outcome(chrome.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 0, mobile: false }, sessionId));
          }
          if (covered) {
            steps["cover"] = yield* outcome(chrome.call("Target.createTarget", { url: coverUrl, background: false }));
            steps["navigate"] = yield* outcome(Effect.andThen(chrome.call("Page.enable", undefined, sessionId), chrome.call("Page.navigate", { url }, sessionId)));
          }
          return targetId;
        });
      for (let round = 1; round < rounds; round++) {
        forget();
        const earlier = yield* Effect.scoped(
          Effect.gen(function* () {
            const chrome = yield* generation({ executable, layout, admission: Effect.void, flags, env });
            yield* opened(chrome, round);
            yield* Effect.promise(() => settled(elapsed() + 25_000));
            steps[`round${round}`] = { pid: chrome.pid, page: reports["page"]?.body ?? null, sw: reports["sw"]?.body ?? null };
            const closing = elapsed();
            steps[`close${round}`] = yield* outcome(chrome.call("Browser.close", undefined, undefined, Duration.seconds(30)));
            const ended = yield* Effect.timeoutOption(chrome.ended, Duration.seconds(30));
            steps[`pipeEnded${round}`] = { afterMs: elapsed() - closing, ended: Option.isSome(ended) };
            const exited = yield* Effect.promise(async () => {
              while (elapsed() - closing < 60_000) {
                try {
                  process.kill(chrome.pid, 0);
                } catch {
                  return elapsed() - closing;
                }
                await Bun.sleep(50);
              }
              return null;
            });
            steps[`exited${round}`] = { afterMs: exited, remaining: treeOf(processes(), [], layout.profile).map(({ pid, command }) => ({ pid, command: command.slice(0, 160) })) };
            return chrome;
          }),
        );
        steps[`stopped${round}`] = yield* earlier.stopped;
      }
      forget();
      const chrome = yield* generation({ executable, layout, admission: Effect.void, flags, env });
      const version = yield* outcome(chrome.call("Browser.getVersion"));
      const reached = yield* Effect.result(opened(chrome, rounds));
      if (reached._tag === "Failure") {
        steps["targets"] = yield* outcome(chrome.call("Target.getTargets", { filter: [{}] }));
        const measured = yield* Effect.promise(() => measure([chrome.pid], layout.profile));
        return { chrome: { pid: chrome.pid, version }, setup: steps, measured, refused: String(reached.failure) };
      }
      const targetId = reached.success;
      const measured = yield* Effect.promise(() => measure([chrome.pid], layout.profile));
      steps["windowAfter"] = yield* outcome(chrome.call("Browser.getWindowForTarget", { targetId }));
      steps["targets"] = yield* outcome(chrome.call("Target.getTargets", { filter: [{}] }));
      if (values.desktop !== undefined && values["desktop-tool"] !== undefined) {
        const listed = run([values["desktop-tool"], "list", values.desktop, path.join(out, `${label}${values.fault ? "-fault" : ""}-probe-desktop.png`)], 60_000);
        steps["probeDesktop"] = listed.code === 0 ? JSON.parse(listed.stdout) : `failed: ${listed.stdout} ${listed.stderr}`;
      }
      if (values.xvfb !== undefined) {
        const onDisplay = (command: ReadonlyArray<string>) => {
          const done = Bun.spawnSync([...command], { env: { ...process.env, DISPLAY: env["DISPLAY"], XAUTHORITY: env["XAUTHORITY"] }, timeout: 30_000 });
          return { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString().slice(0, 400) };
        };
        const shot = path.join(out, `${label}${values.fault ? "-fault" : ""}-private-display.png`);
        steps["probeDisplay"] = { display: env["DISPLAY"], windows: onDisplay(["wmctrl", "-lpG"]), shot: onDisplay(["import", "-window", "root", shot]).code === 0 ? path.basename(shot) : null };
      }
      return { chrome: { pid: chrome.pid, version }, setup: steps, measured };
    }),
  );

const main = Effect.gen(function* () {
  const known = reference();
  const executable = yield* executableOf();
  const flags = [...setup.flags(known), ...values.flag];
  const result = setup.atUrl === true ? yield* rowed(executable, flags) : setup.mode === "plain" ? yield* plain(executable, flags) : yield* piped(executable, flags, known);
  return { executable, flags, ...result };
});

const result = await Effect.runPromise(Effect.provide(Effect.result(main), BunServices.layer));
const line = {
  option,
  label,
  fault: values.fault ? (setup.fault ?? "none") : null,
  platform: process.platform,
  arch: process.arch,
  runner: { name: process.env["RUNNER_NAME"] ?? null, os: process.env["ImageOS"] ?? null, version: process.env["ImageVersion"] ?? null },
  result: result._tag === "Success" ? result.success : { failed: `${String(result.failure)} ${JSON.stringify(result.failure)}` },
  page: reports["page"]?.body ?? null,
  worker: reports["worker"]?.body ?? null,
  sw: reports["sw"]?.body ?? null,
  headers,
};
const text = JSON.stringify(line);
writeFileSync(path.join(out, `${label}${values.fault ? "-fault" : ""}.json`), `${text}\n`);
console.info(`D7-MATRIX ${text}`);
await server.stop(true);
process.exit(0);
