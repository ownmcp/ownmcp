import { execFileSync } from "node:child_process";

export const sharesTheScreen = "OWNMCP_TEST_SHARES_THE_SCREEN";

export const requiresTheScreen = () => {
  if (process.env[sharesTheScreen] !== undefined) throw new Error("Another test may open a window beside this one. Add the name of this test to `inFront` in apps/engine/test/fixture-run.ts.");
};

const quiet = (command: string, args: ReadonlyArray<string>) => {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

const windowsForeground = async () => {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const user = dlopen("user32.dll", {
    GetForegroundWindow: { args: [], returns: FFIType.ptr },
    GetWindowThreadProcessId: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
  }).symbols;
  return () => {
    const window = user.GetForegroundWindow();
    if (!window) return "";
    const pid = Uint32Array.of(0);
    user.GetWindowThreadProcessId(window, ptr(pid));
    return `${Number(window)}:${pid[0]}`;
  };
};

export const foreground = async (): Promise<() => string> => {
  requiresTheScreen();
  if (process.platform === "win32") return windowsForeground();
  if (process.platform === "darwin") return () => quiet("osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier']);
  return () => {
    const value = /0x[a-f\d]+$/.exec(quiet("xprop", ["-root", "_NET_ACTIVE_WINDOW"]))?.[0];
    return value === undefined || value === "0x0" ? "" : value;
  };
};
