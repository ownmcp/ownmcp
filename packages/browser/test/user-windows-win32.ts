import { dlopen, FFIType, ptr } from "bun:ffi";

const { FindWindowExW, GetWindowThreadProcessId, IsWindowVisible } = dlopen("user32.dll", {
  FindWindowExW: { args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
  GetWindowThreadProcessId: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.u32 },
  IsWindowVisible: { args: [FFIType.u64], returns: FFIType.i32 },
}).symbols;

const { CloseHandle, OpenProcess } = dlopen("kernel32.dll", {
  CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
}).symbols;

const { NtQueryInformationProcess } = dlopen("ntdll.dll", {
  NtQueryInformationProcess: { args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
}).symbols;

const queryLimited = 0x1000;
const parentField = 5;

export const parentOf = (pid: number) => {
  const handle = OpenProcess(queryLimited, 0, pid);
  if (handle === 0n) return undefined;
  const basic = new BigUint64Array(6);
  const status = NtQueryInformationProcess(handle, 0, ptr(basic), basic.byteLength, null);
  CloseHandle(handle);
  return status === 0 ? Number(basic[parentField]) : undefined;
};

export const owners = () => {
  const found: Array<number> = [];
  for (let window = FindWindowExW(0n, 0n, null, null); window !== 0n; window = FindWindowExW(0n, window, null, null)) {
    if (!IsWindowVisible(window)) continue;
    const owner = Uint32Array.of(0);
    GetWindowThreadProcessId(window, ptr(owner));
    found.push(owner[0] ?? 0);
  }
  return found;
};
