import { dlopen, FFIType as T, ptr } from "bun:ffi";

const user = dlopen("user32.dll", {
  AllowSetForegroundWindow: { args: [T.u32], returns: T.i32 },
  CreateWindowExW: { args: [T.u32, T.ptr, T.ptr, T.u32, T.i32, T.i32, T.i32, T.i32, T.u64, T.u64, T.u64, T.u64], returns: T.u64 },
  DispatchMessageW: { args: [T.ptr], returns: T.i64 },
  GetForegroundWindow: { args: [], returns: T.u64 },
  PeekMessageW: { args: [T.ptr, T.u64, T.u32, T.u32, T.u32], returns: T.i32 },
  SendInput: { args: [T.u32, T.ptr, T.i32], returns: T.u32 },
  SetCursorPos: { args: [T.i32, T.i32], returns: T.i32 },
  SetWindowPos: { args: [T.u64, T.i64, T.i32, T.i32, T.i32, T.i32, T.u32], returns: T.i32 },
}).symbols;

const [heir] = process.argv.slice(2);
const topmost = 0x00000008;
const visibleFrame = 0x10cf0000;
const notifying = 0x00000100;
const notTopmost = -2n;
const samePlaceAndFocus = 0x0013;
const [leftDown, leftUp] = [0x0002, 0x0004];
const leftReleased = 0x0202;
const inputSize = 40;

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

const window = user.CreateWindowExW(topmost, ptr(wide("STATIC")), ptr(wide("Another app")), visibleFrame | notifying, 60, 60, 420, 320, 0n, 0n, 0n, 0n);
if (window === 0n) throw new Error("The other app has no window.");

const press = (flags: number) => {
  const input = new DataView(new ArrayBuffer(inputSize));
  input.setUint32(20, flags, true);
  if (user.SendInput(1, ptr(input), inputSize) !== 1) throw new Error("Windows took no input.");
};

const clicked = () => {
  user.SetWindowPos(window, notTopmost, 0, 0, 0, 0, samePlaceAndFocus);
  const front = user.GetForegroundWindow() === window;
  const allowed = heir !== undefined && user.AllowSetForegroundWindow(Number(heir)) !== 0;
  console.log(JSON.stringify({ front, allowed }));
};

setTimeout(() => process.exit(1), 100_000);

const message = new DataView(new ArrayBuffer(48));
setInterval(() => {
  while (user.PeekMessageW(ptr(message), 0n, 0, 0, 1)) {
    const released = message.getBigUint64(0, true) === window && message.getUint32(8, true) === leftReleased;
    user.DispatchMessageW(ptr(message));
    if (released) clicked();
  }
}, 10);

await Bun.sleep(300);
user.SetCursorPos(270, 260);
await Bun.sleep(100);
press(leftDown);
press(leftUp);
