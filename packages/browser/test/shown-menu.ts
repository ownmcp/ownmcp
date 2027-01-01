const popUpMenuLevel = 101;

const menuScript = `ObjC.import("CoreGraphics");
function run([pid]) {
  const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID));
  for (let index = 0; index < list.count; index++) {
    const window = list.objectAtIndex(index);
    if (window.objectForKey("kCGWindowLayer").intValue === ${popUpMenuLevel} && window.objectForKey("kCGWindowOwnerPID").intValue === Number(pid)) return "shown";
  }
  return "";
}`;

const looksFor = async (pid: number): Promise<() => boolean> => {
  if (process.platform === "darwin") return () => Bun.spawnSync(["osascript", "-l", "JavaScript", "-e", menuScript, String(pid)], { stdout: "pipe", stderr: "inherit" }).stdout.toString().trim() === "shown";
  if (process.platform === "win32") {
    const { showsMenu, shownWindows } = await import("./user-windows-win32.ts");
    const before = new Set(shownWindows().map(({ number }) => number));
    return () => showsMenu(pid, before);
  }
  const { showsMenu } = await import("./user-windows-linux.ts");
  return () => showsMenu(pid);
};

export const menuOf = async (pid: number) => {
  const shown = await looksFor(pid);
  return async () => {
    for (const deadline = Date.now() + 30_000; !shown(); await Bun.sleep(50)) if (Date.now() > deadline) throw new Error(`Chrome ${pid} never showed its menu`);
  };
};
