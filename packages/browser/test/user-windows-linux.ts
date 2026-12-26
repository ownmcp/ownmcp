import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync } from "node:fs";

const { XCloseDisplay, XDefaultRootWindow, XInternAtom, XOpenDisplay, XSendEvent } = dlopen("libX11.so.6", {
  XCloseDisplay: { args: [FFIType.ptr], returns: FFIType.i32 },
  XDefaultRootWindow: { args: [FFIType.ptr], returns: FFIType.u64 },
  XInternAtom: { args: [FFIType.ptr, FFIType.cstring, FFIType.i32], returns: FFIType.u64 },
  XOpenDisplay: { args: [FFIType.ptr], returns: FFIType.ptr },
  XSendEvent: { args: [FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.i64, FFIType.ptr], returns: FFIType.i32 },
}).symbols;

const clientMessage = 33n;
const toWindowManager = 0x180000;
const fromUser = 2n;

const output = (...command: Array<string>) => Bun.spawnSync(command, { stdout: "pipe", stderr: "ignore" }).stdout.toString();

const property = (...args: ReadonlyArray<string>) => output("xprop", ...args);

export const parentOf = (pid: number) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  } catch {
    return undefined;
  }
};

const owned = () => {
  const managed = /window id #(.*)/.exec(property("-root", "_NET_CLIENT_LIST"))?.[1];
  if (managed === undefined) throw new Error("No window manager lists the windows of the user display.");
  return (managed.match(/0x[0-9a-f]+/g) ?? []).flatMap((window) => {
    const owner = /= (\d+)/.exec(property("-id", window, "_NET_WM_PID"))?.[1];
    return owner === undefined ? [] : [{ window, owner: Number(owner) }];
  });
};

const detailsOf = (window: string) => {
  const info = output("xwininfo", "-id", window);
  const side = (name: string) => {
    const value = new RegExp(`${name}: (\\d+)`).exec(info)?.[1];
    return value === undefined ? undefined : Number(value);
  };
  return { title: / = "(.*)"/.exec(property("-id", window, "_NET_WM_NAME"))?.[1], width: side("Width"), height: side("Height") };
};

export const shownWindows = () => owned().map(({ window, owner }) => ({ number: Number(window), owner, details: () => detailsOf(window) }));

const askToClose = (window: string) => {
  const display = XOpenDisplay(null);
  if (display === null) throw new Error("The user display does not open.");
  const event = new BigUint64Array(24);
  event.set([clientMessage, 0n, 0n, 0n, BigInt(window), BigInt(XInternAtom(display, ptr(Buffer.from("_NET_CLOSE_WINDOW\0")), 0)), 32n, 0n, fromUser]);
  XSendEvent(display, XDefaultRootWindow(display), 0, toWindowManager, ptr(event));
  XCloseDisplay(display);
};

export const closeWindowsOf = async (pid: number) => {
  let asked = false;
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await Bun.sleep(250)) {
    const windows = owned().filter(({ owner }) => owner === pid);
    if (asked && windows.length === 0) return;
    for (const { window } of windows) askToClose(window);
    asked ||= windows.length > 0;
  }
  throw new Error(`The process ${pid} ${asked ? "still shows a window" : "showed no window"} after 15 s of requests to close.`);
};
