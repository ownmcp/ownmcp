import { dlopen, FFIType as T, ptr } from "bun:ffi";

const user = dlopen("user32.dll", {
  CreateWindowExW: { args: [T.u32, T.ptr, T.ptr, T.u32, T.i32, T.i32, T.i32, T.i32, T.u64, T.u64, T.u64, T.u64], returns: T.u64 },
  SetForegroundWindow: { args: [T.u64], returns: T.i32 },
}).symbols;

const visibleFrame = 0x10cf0000;

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

const window = user.CreateWindowExW(0, ptr(wide("STATIC")), ptr(wide("Asking app")), visibleFrame, 500, 60, 420, 320, 0n, 0n, 0n, 0n);
if (window === 0n) throw new Error("The asking app has no window.");

setTimeout(() => process.exit(1), 100_000);

console.log("ready");
for await (const _ of console) console.log(user.SetForegroundWindow(window) === 0 ? "refused" : "granted");
