import { dlopen, FFIType as T, ptr } from "bun:ffi";
import path from "node:path";

const { GetConsoleProcessList: listConsole, GetConsoleWindow: consoleWindow } = dlopen("kernel32.dll", {
  GetConsoleProcessList: { args: [T.ptr, T.u32], returns: T.u32 },
  GetConsoleWindow: { args: [], returns: T.u64 },
}).symbols;

const sharers = new Uint32Array(64);
const shared = [...sharers.subarray(0, listConsole(ptr(sharers), sharers.length))];

const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "idle.ts")], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });

console.error("said on stderr");
console.log(JSON.stringify({ pid: process.pid, child: child.pid, directory: process.cwd(), given: process.argv.slice(2), marker: process.env["JOB_MARKER"], window: consoleWindow() !== 0n, console: shared }));

for await (const line of console) console.log(line.toUpperCase());
