import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync } from "node:fs";
import path from "node:path";
import { windowsListing } from "../processes.ts";

const readAttributes = 0x80;
const shareAll = 7;
const openExisting = 3;
const backupSemantics = 0x02000000;
const invalidHandle = 0xffff_ffff_ffff_ffffn;
const processIdsUsingFile = 47;

const kernel = dlopen("kernel32.dll", {
  CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u64], returns: FFIType.u64 },
}).symbols;

const native = dlopen("ntdll.dll", { NtQueryInformationFile: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.u32 } }).symbols;

const usersOf = (place: string) => {
  const handle = kernel.CreateFileW(ptr(Buffer.from(`${path.toNamespacedPath(place)}\0`, "utf16le")), readAttributes, shareAll, null, openExisting, backupSemantics, 0n);
  if (handle === invalidHandle) return [];
  const found = Buffer.alloc(8192);
  const status = native.NtQueryInformationFile(handle, ptr(Buffer.alloc(16)), ptr(found), found.length, processIdsUsingFile);
  kernel.CloseHandle(handle);
  return status === 0 ? Array.from({ length: found.readUInt32LE(0) }, (_, index) => Number(found.readBigUInt64LE(8 + 8 * index))) : [];
};

const directory = path.resolve(process.argv[2] ?? "");
const places = [directory, ...readdirSync(directory, { recursive: true, encoding: "utf8" }).map((name) => path.join(directory, name))];
const holders = new Map<number, string>();
for (const place of places) for (const pid of usersOf(place)) if (pid !== process.pid && !holders.has(pid)) holders.set(pid, place);
const names = new Map(windowsListing().map(({ pid, name }) => [pid, name]));
console.log([...holders].map(([pid, place]) => `${names.get(pid) ?? "ended"} ${pid} in ${place}`).join(", "));
