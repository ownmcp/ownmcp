import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const samplerScript = `ObjC.import("CoreGraphics");
ObjC.import("Foundation");
function run(argv) {
  const files = $.NSFileManager.defaultManager;
  const seen = {};
  const deadline = Date.now() + Number(argv[1]);
  let samples = 0;
  while (!files.fileExistsAtPath(argv[0]) && Date.now() < deadline) {
    const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID));
    for (let index = 0; index < list.count; index++) {
      const window = list.objectAtIndex(index);
      const bounds = window.objectForKey("kCGWindowBounds");
      if (window.objectForKey("kCGWindowLayer").intValue !== 0 || bounds.objectForKey("Width").doubleValue < 50 || bounds.objectForKey("Height").doubleValue < 50) continue;
      const pid = String(window.objectForKey("kCGWindowOwnerPID").intValue);
      seen[pid] = (seen[pid] || 0) + 1;
    }
    samples++;
  }
  return JSON.stringify({ samples, seen });
}`;

export const onScreen = async <A>(use: (windowsOf: (pid: number) => Promise<number>) => Promise<A>) => {
  if (process.platform !== "darwin") return use(async () => 0);
  const directory = mkdtempSync("/tmp/ownmcp-windows-");
  const stop = path.join(directory, "stop");
  const sampler = Bun.spawn(["osascript", "-l", "JavaScript", "-e", samplerScript, stop, "60000"], { stdout: "pipe", stderr: "pipe" });
  try {
    return await use(async (pid) => {
      writeFileSync(stop, "");
      const [text] = await Promise.all([new Response(sampler.stdout).text(), sampler.exited]);
      const { samples, seen }: { readonly samples: number; readonly seen: Readonly<Record<string, number>> } = JSON.parse(text);
      if (samples === 0) throw new Error("The window sampler took no sample.");
      return seen[String(pid)] ?? 0;
    });
  } finally {
    sampler.kill();
    await sampler.exited;
    rmSync(directory, { recursive: true, force: true });
  }
};
