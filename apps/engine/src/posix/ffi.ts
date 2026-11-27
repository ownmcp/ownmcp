import os from "node:os";
import { dlopen, FFIType, read } from "bun:ffi";

const flock = { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } as const;
const errnoLocation = { args: [], returns: FFIType.u64 } as const;

const open = () => {
  if (process.platform === "darwin") {
    const symbols = dlopen("/usr/lib/libSystem.B.dylib", { flock, __error: errnoLocation }).symbols;
    return { flock: symbols.flock, errno: symbols.__error() };
  }
  const symbols = dlopen("libc.so.6", { flock, __errno_location: errnoLocation }).symbols;
  return { flock: symbols.flock, errno: symbols.__errno_location() };
};

let opened: ReturnType<typeof open> | undefined;

const libc = () => (opened ??= open());

const exclusive = 2;
const nonBlocking = 4;

export const lockError = (descriptor: number) => {
  const api = libc();
  for (;;) {
    if (api.flock(descriptor, exclusive | nonBlocking) === 0) return undefined;
    const error = read.i32(api.errno, 0);
    if (error !== os.constants.errno.EINTR) return error;
  }
};
