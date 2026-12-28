import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { foreground, requiresTheScreen } from "./foreground.ts";

const samplerScript = `ObjC.import("CoreGraphics");
ObjC.import("Foundation");
function run([stop, within, started, spawned, leaving]) {
  const files = $.NSFileManager.defaultManager;
  const deadline = Date.now() + Number(within);
  const sampled = { samples: 0 };
  const most = {};
  const windows = {};
  let left = false;
  while (!left && !files.fileExistsAtPath(stop) && Date.now() < deadline) {
    const at = Date.now() - Number(spawned);
    const shown = {};
    const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID));
    for (let index = 0; index < list.count; index++) {
      const window = list.objectAtIndex(index);
      const layer = window.objectForKey("kCGWindowLayer").intValue;
      if (layer !== 0) continue;
      const bounds = window.objectForKey("kCGWindowBounds");
      const [width, height] = ["Width", "Height"].map((side) => bounds.objectForKey(side).doubleValue);
      if (width < 50 || height < 50) continue;
      const pid = window.objectForKey("kCGWindowOwnerPID").intValue;
      const number = window.objectForKey("kCGWindowNumber").intValue;
      shown[pid] = (shown[pid] || 0) + 1;
      windows[number] = windows[number] || { pids: [pid], number, title: ObjC.unwrap(window.objectForKey("kCGWindowName")), width, height, layer, onScreen: ObjC.unwrap(window.objectForKey("kCGWindowIsOnscreen")), seen: { from: at, samples: 0 } };
      windows[number].seen.until = at;
      windows[number].seen.samples++;
    }
    for (const pid in shown) most[pid] = Math.max(most[pid] || 0, shown[pid]);
    if (sampled.samples === 0) sampled.from = at;
    sampled.until = at;
    sampled.samples++;
    if (sampled.samples === 1) files.createFileAtPathContentsAttributes(started, $(), $());
    left = leaving !== undefined && !shown[leaving];
  }
  return JSON.stringify({ sampled, most, windows: Object.values(windows), left });
}`;

const frontScript = `ObjC.import("CoreGraphics");
const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID));
let front = "";
for (let index = 0; index < list.count && front === ""; index++) {
  const window = list.objectAtIndex(index);
  if (window.objectForKey("kCGWindowLayer").intValue === 0) front = window.objectForKey("kCGWindowNumber").intValue + ":" + window.objectForKey("kCGWindowOwnerPID").intValue;
}
front`;

export const frontWindow = async (): Promise<() => string> => {
  requiresTheScreen();
  return process.platform === "darwin" ? () => Bun.spawnSync(["osascript", "-l", "JavaScript", "-e", frontScript], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim() : foreground();
};

const sampler = process.platform === "darwin" ? ["osascript", "-l", "JavaScript", "-e", samplerScript] : [process.execPath, path.join(import.meta.dir, "user-windows.ts")];

type Span = { readonly from: number; readonly until: number; readonly samples: number };

type Seen = { readonly number: number; readonly title?: string; readonly width?: number; readonly height?: number; readonly layer?: number; readonly onScreen?: boolean; readonly seen: Span };

type Sampled = { readonly sampled: Span; readonly most: Readonly<Record<string, number>>; readonly windows: ReadonlyArray<Seen & { readonly pids: ReadonlyArray<number> }>; readonly left: boolean };

type ShownWindow = Seen & { readonly sampled: Span };

type Screen = {
  readonly windowsOf: (pid: number) => Promise<ReadonlyArray<ShownWindow>>;
  readonly mostOf: (pid: number) => Promise<number>;
};

const startSampler = (within: number, leaving?: number) => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-windows-"));
  const stop = path.join(directory, "stop");
  const started = path.join(directory, "started");
  const sampling = Bun.spawn([...sampler, stop, String(within), started, String(Date.now()), ...(leaving === undefined ? [] : [String(leaving)])], { stdout: "pipe", stderr: "pipe" });
  const result = async () => {
    const [text] = await Promise.all([new Response(sampling.stdout).text(), sampling.exited]);
    const sampled: Sampled = JSON.parse(text);
    if (sampled.sampled.samples === 0) throw new Error("The window sampler took no sample.");
    return sampled;
  };
  return {
    started: async () => {
      while (!existsSync(started) && sampling.exitCode === null) await Bun.sleep(10);
    },
    stop: () => writeFileSync(stop, ""),
    result,
    remove: async () => {
      sampling.kill();
      await sampling.exited;
      rmSync(directory, { recursive: true, force: true });
    },
  };
};

const shownBy = (pid: number, { sampled, windows }: Sampled): ReadonlyArray<ShownWindow> => windows.flatMap(({ pids, ...window }) => (pids.includes(pid) ? [{ ...window, sampled }] : []));

const leavesWithin = 2_000;

export const leavesScreen = async (pid: number) => {
  const sampling = startSampler(leavesWithin, pid);
  try {
    const result = await sampling.result();
    const { sampled, left } = result;
    const shown = shownBy(pid, result);
    if (!left || (shown.length > 0 && sampled.until > leavesWithin)) throw new Error(`Chrome ${pid} still shows a window ${leavesWithin} ms after close() returned: ${JSON.stringify(shown)}`);
    console.log(
      shown.length === 0
        ? `window of Chrome ${pid}: gone before the first sample at ${sampled.from} ms after close() returned`
        : `window of Chrome ${pid}: gone between the last sample with it at ${Math.max(...shown.map(({ seen }) => seen.until))} ms and the first without it at ${sampled.until} ms after close() returned`,
    );
  } finally {
    await sampling.remove();
  }
};

export const onScreen = async <A>(use: (screen: Screen) => Promise<A>) => {
  const sampling = startSampler(60_000);
  let ended: Promise<Sampled> | undefined;
  const end = () => {
    sampling.stop();
    return sampling.result();
  };
  const windowsOf = async (pid: number) => shownBy(pid, await (ended ??= end()));
  const mostOf = async (pid: number) => (await (ended ??= end())).most[String(pid)] ?? 0;
  try {
    await sampling.started();
    return await use({ windowsOf, mostOf });
  } finally {
    await sampling.remove();
  }
};
