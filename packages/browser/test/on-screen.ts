import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { foreground } from "./foreground.ts";

const samplerScript = `ObjC.import("CoreGraphics");
ObjC.import("Foundation");
function run(argv) {
  const files = $.NSFileManager.defaultManager;
  const seen = {};
  const deadline = Date.now() + Number(argv[1]);
  let samples = 0;
  while (!files.fileExistsAtPath(argv[0]) && Date.now() < deadline) {
    const shown = {};
    const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID));
    for (let index = 0; index < list.count; index++) {
      const window = list.objectAtIndex(index);
      const bounds = window.objectForKey("kCGWindowBounds");
      if (window.objectForKey("kCGWindowLayer").intValue !== 0 || bounds.objectForKey("Width").doubleValue < 50 || bounds.objectForKey("Height").doubleValue < 50) continue;
      const pid = String(window.objectForKey("kCGWindowOwnerPID").intValue);
      shown[pid] = (shown[pid] || 0) + 1;
    }
    for (const pid in shown) seen[pid] = Math.max(seen[pid] || 0, shown[pid]);
    samples++;
    if (samples === 1) files.createFileAtPathContentsAttributes(argv[2], $(), $());
  }
  return JSON.stringify({ samples, seen });
}`;

const frontScript = `ObjC.import("CoreGraphics");
const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID));
let front = "";
for (let index = 0; index < list.count && front === ""; index++) {
  const window = list.objectAtIndex(index);
  if (window.objectForKey("kCGWindowLayer").intValue === 0) front = window.objectForKey("kCGWindowNumber").intValue + ":" + window.objectForKey("kCGWindowOwnerPID").intValue;
}
front`;

export const frontWindow = async (): Promise<() => string> =>
  process.platform === "darwin" ? () => Bun.spawnSync(["osascript", "-l", "JavaScript", "-e", frontScript], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim() : foreground();

const sampler = process.platform === "darwin" ? ["osascript", "-l", "JavaScript", "-e", samplerScript] : [process.execPath, path.join(import.meta.dir, "user-windows.ts")];

export const onScreen = async <A>(use: (windowsOf: (pid: number) => Promise<number>) => Promise<A>) => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-windows-"));
  const stop = path.join(directory, "stop");
  const started = path.join(directory, "started");
  const sampling = Bun.spawn([...sampler, stop, "60000", started], { stdout: "pipe", stderr: "pipe" });
  let sampled: Promise<Readonly<Record<string, number>>> | undefined;
  const sample = async () => {
    writeFileSync(stop, "");
    const [text] = await Promise.all([new Response(sampling.stdout).text(), sampling.exited]);
    const { samples, seen }: { readonly samples: number; readonly seen: Readonly<Record<string, number>> } = JSON.parse(text);
    if (samples === 0) throw new Error("The window sampler took no sample.");
    return seen;
  };
  try {
    while (!existsSync(started) && sampling.exitCode === null) await Bun.sleep(10);
    return await use(async (pid) => (await (sampled ??= sample()))[String(pid)] ?? 0);
  } finally {
    sampling.kill();
    await sampling.exited;
    rmSync(directory, { recursive: true, force: true });
  }
};
