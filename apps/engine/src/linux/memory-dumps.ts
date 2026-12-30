import { readFileSync, writeFileSync } from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { Effect } from "effect";

const filterFile = "/proc/self/coredump_filter";
const coreFile = 4;

const { i32, ptr: pointer } = FFIType;

interface Dumps {
  readonly limit: bigint;
  readonly filter: string;
}

const none: Dumps = { limit: 0n, filter: "0" };

let atStart: Dumps | undefined;

const open = () => dlopen("libc.so.6", { getrlimit: { args: [i32, pointer], returns: i32 }, setrlimit: { args: [i32, pointer], returns: i32 } }).symbols;

let opened: ReturnType<typeof open> | undefined;

const take = ({ limit, filter }: Dumps): Dumps => {
  const libc = (opened ??= open());
  const limits = new BigUint64Array(2);
  if (libc.getrlimit(coreFile, ptr(limits)) !== 0) throw new Error("getrlimit failed for the core file.");
  const before = { limit: limits[0] ?? 0n, filter: `0x${readFileSync(filterFile, "utf8").trim()}` };
  limits[0] = limit;
  if (libc.setrlimit(coreFile, ptr(limits)) !== 0) throw new Error("setrlimit failed for the core file.");
  writeFileSync(filterFile, filter);
  return before;
};

export const keepMemoryOutOfDumps = () => {
  if (process.platform !== "linux" || atStart !== undefined) return;
  try {
    atStart = take(none);
  } catch (error) {
    console.error(`A crash report of this computer can hold the memory of this process: ${error instanceof Error ? error.message : String(error)}`);
  }
};

export const withDumpsAsAtStart = <A, E, R>(start: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const before = atStart;
    if (before === undefined) return start;
    return Effect.acquireUseRelease(Effect.sync(() => take(before)), () => start, () => Effect.sync(() => take(none)));
  });
