import { dlopen, FFIType, ptr } from "bun:ffi";

const { FindWindowExW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, PostMessageW } = dlopen("user32.dll", {
  FindWindowExW: { args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
  GetWindowRect: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
  GetWindowTextW: { args: [FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  GetWindowThreadProcessId: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.u32 },
  IsWindowVisible: { args: [FFIType.u64], returns: FFIType.i32 },
  PostMessageW: { args: [FFIType.u64, FFIType.u32, FFIType.u64, FFIType.i64], returns: FFIType.i32 },
}).symbols;

const { CloseHandle, GetProcessTimes, OpenProcess } = dlopen("kernel32.dll", {
  CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  GetProcessTimes: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
}).symbols;

const { NtQueryInformationProcess } = dlopen("ntdll.dll", {
  NtQueryInformationProcess: { args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
}).symbols;

const queryLimited = 0x1000;
const exitField = 0;
const parentField = 5;
const stillActive = 259n;
const closeMessage = 0x0010;

const originOf = (pid: number) => {
  const handle = OpenProcess(queryLimited, 0, pid);
  if (handle === 0n) return undefined;
  const basic = new BigUint64Array(6);
  const created = new BigUint64Array(1);
  const unused = new BigUint64Array(1);
  const read = NtQueryInformationProcess(handle, 0, ptr(basic), basic.byteLength, null) === 0 && GetProcessTimes(handle, ptr(created), ptr(unused), ptr(unused), ptr(unused)) !== 0;
  CloseHandle(handle);
  return read ? { parent: Number(basic[parentField]), created: created[0] ?? 0n, running: BigInt.asUintN(32, basic[exitField] ?? 0n) === stillActive } : undefined;
};

export const parentOf = (pid: number) => {
  const child = originOf(pid);
  if (child === undefined) return undefined;
  const parent = originOf(child.parent);
  return parent?.running === true && parent.created < child.created ? child.parent : undefined;
};

const owned = () => {
  const found: Array<{ readonly window: bigint; readonly owner: number }> = [];
  for (let window = FindWindowExW(0n, 0n, null, null); window !== 0n; window = FindWindowExW(0n, window, null, null)) {
    if (!IsWindowVisible(window)) continue;
    const owner = Uint32Array.of(0);
    GetWindowThreadProcessId(window, ptr(owner));
    found.push({ window, owner: owner[0] ?? 0 });
  }
  return found;
};

const detailsOf = (window: bigint) => {
  const text = new Uint16Array(256);
  const length = GetWindowTextW(window, ptr(text), text.length);
  const corners = new Int32Array(4);
  GetWindowRect(window, ptr(corners));
  const [left = 0, top = 0, right = 0, bottom = 0] = corners;
  return { title: String.fromCharCode(...text.subarray(0, length)), width: right - left, height: bottom - top };
};

export const shownWindows = () => owned().map(({ window, owner }) => ({ number: Number(window), owner, details: () => detailsOf(window) }));

const tallerThanAStatusBubble = 100;

export const showsMenu = (pid: number, before: ReadonlySet<number>) => shownWindows().some(({ number, owner, details }) => owner === pid && !before.has(number) && details().height > tallerThanAStatusBubble);

export const closeWindowsOf = (pid: number) => {
  for (const { window, owner } of owned()) if (owner === pid) PostMessageW(window, closeMessage, 0n, 0n);
};
