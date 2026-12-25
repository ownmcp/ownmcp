import { dlopen, FFIType, ptr } from "bun:ffi";

const { u32, i32, u64 } = FFIType;
const stdOutputHandle = 0xffff_fff5;
const sameAccess = 2;

const kernel = dlopen("kernel32.dll", {
  DuplicateHandle: { args: [u64, u64, u64, FFIType.ptr, u32, i32, u32], returns: i32 },
  GetCurrentProcess: { args: [], returns: u64 },
  GetStdHandle: { args: [u32], returns: u64 },
}).symbols;

const own = kernel.GetCurrentProcess();
if (!kernel.DuplicateHandle(own, kernel.GetStdHandle(stdOutputHandle), own, ptr(new BigUint64Array(1)), 0, 1, sameAccess)) throw new Error("The parent could not copy the handle of its output.");
process.exit(await Bun.spawn(process.argv.slice(2), { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited);
