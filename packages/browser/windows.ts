import { dlopen, FFIType as T, ptr } from "bun:ffi";
import { type JobProcess, launchInJob } from "./job.ts";
import type { Place } from "./launch.ts";
import { check, commandLine, handleAt, view, wide } from "./win32.ts";

const kernel = dlopen("kernel32.dll", {
  CloseHandle: { args: [T.ptr], returns: T.i32 },
  CreateProcessW: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.i32, T.u32, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
  GetProcessTimes: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
  OpenProcess: { args: [T.u32, T.i32, T.u32], returns: T.ptr },
  TerminateProcess: { args: [T.ptr, T.u32], returns: T.i32 },
}).symbols;

const user = dlopen("user32.dll", {
  AllowSetForegroundWindow: { args: [T.u32], returns: T.i32 },
  CloseDesktop: { args: [T.u64], returns: T.i32 },
  CreateDesktopW: { args: [T.ptr, T.ptr, T.ptr, T.u32, T.u32, T.ptr], returns: T.u64 },
}).symbols;

const manager = dlopen("rstrtmgr.dll", {
  RmEndSession: { args: [T.u32], returns: T.u32 },
  RmGetList: { args: [T.u32, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.u32 },
  RmRegisterResources: { args: [T.u32, T.u32, T.ptr, T.u32, T.ptr, T.u32, T.ptr], returns: T.u32 },
  RmStartSession: { args: [T.ptr, T.u32, T.ptr], returns: T.u32 },
}).symbols;

const detachedProcess = 0x00000008;
const newProcessGroup = 0x00000200;
const moreData = 234;
const processInfoSize = 668;
const genericAll = 0x10000000;

const terminateAccess = 0x00000001 | 0x00001000;

export const terminateCreated = (pid: number, created: string) => {
  const opened = kernel.OpenProcess(terminateAccess, 0, pid);
  if (!opened) return false;
  const handle = BigInt(opened);
  try {
    const [creation, exit, system, user] = [view(8), view(8), view(8), view(8)];
    if (!kernel.GetProcessTimes(handle, ptr(creation), ptr(exit), ptr(system), ptr(user))) return false;
    if (creation.getBigUint64(0, true) / 10n !== BigInt(created) / 10n) return false;
    return kernel.TerminateProcess(handle, 1) !== 0;
  } finally {
    kernel.CloseHandle(handle);
  }
};

const managed = (result: number, operation: string) => {
  if (result !== 0) throw new Error(`${operation} failed with error ${result}`);
};

export const holdersOfFile = (file: string): ReadonlyArray<number> => {
  const session = view(4);
  const key = Buffer.alloc(66);
  managed(manager.RmStartSession(ptr(session), 0, ptr(key)), "RmStartSession");
  const handle = session.getUint32(0, true);
  try {
    const name = wide(file);
    const names = BigUint64Array.of(BigInt(ptr(name)));
    managed(manager.RmRegisterResources(handle, 1, ptr(names), 0, null, 0, null), "RmRegisterResources");
    let capacity = 16;
    for (;;) {
      const needed = view(4);
      const count = view(4);
      count.setUint32(0, capacity, true);
      const infos = view(capacity * processInfoSize);
      const reasons = view(4);
      const result = manager.RmGetList(handle, ptr(needed), ptr(count), ptr(infos), ptr(reasons));
      if (result === moreData) {
        capacity = needed.getUint32(0, true);
        continue;
      }
      managed(result, "RmGetList");
      return Array.from({ length: count.getUint32(0, true) }, (_, index) => infos.getUint32(index * processInfoSize, true));
    }
  } finally {
    manager.RmEndSession(handle);
  }
};

export const allowForeground = (pid: number) => user.AllowSetForegroundWindow(pid) !== 0;

export const startWithoutHandles = (executable: string, args: ReadonlyArray<string>, directory: string) => {
  const application = wide(executable);
  const command = commandLine(executable, args);
  const folder = wide(directory);
  const startup = view(104);
  startup.setUint32(0, 104, true);
  const info = view(24);
  check(kernel.CreateProcessW(ptr(application), ptr(command), null, null, 0, detachedProcess | newProcessGroup, null, ptr(folder), ptr(startup), ptr(info)), "CreateProcessW");
  kernel.CloseHandle(handleAt(info));
  kernel.CloseHandle(handleAt(info, 8));
};

const makeDesktop = () => {
  const name = wide(`ownmcp-${crypto.randomUUID()}`);
  const handle = check(user.CreateDesktopW(ptr(name), null, null, 0, genericAll, null), "CreateDesktopW");
  return { name, close: () => user.CloseDesktop(handle) };
};

export const launchNative = (executable: string, args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>, place: Place): JobProcess => {
  const desktop = place === "ownDesktop" ? makeDesktop() : undefined;
  try {
    const chrome = launchInJob({ executable, args, environment, pipes: (input, output) => `--remote-debugging-io-pipes=${input},${output}`, ...(desktop === undefined ? {} : { desktop: desktop.name }) });
    return {
      ...chrome,
      dispose: () => {
        chrome.dispose();
        desktop?.close();
      },
    };
  } catch (error) {
    desktop?.close();
    throw error;
  }
};
