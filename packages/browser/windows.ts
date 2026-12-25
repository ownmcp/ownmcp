import { dlopen, FFIType as T, ptr } from "bun:ffi";
import type { Place } from "./launch.ts";

const kernel = dlopen("kernel32.dll", {
  CancelIoEx: { args: [T.u64, T.ptr], returns: T.i32 },
  CloseHandle: { args: [T.ptr], returns: T.i32 },
  CreateEventW: { args: [T.ptr, T.i32, T.i32, T.ptr], returns: T.u64 },
  CreateFileW: { args: [T.ptr, T.u32, T.u32, T.ptr, T.u32, T.u32, T.u64], returns: T.u64 },
  CreateNamedPipeW: { args: [T.ptr, T.u32, T.u32, T.u32, T.u32, T.u32, T.u32, T.ptr], returns: T.u64 },
  CreateIoCompletionPort: { args: [T.i64, T.ptr, T.u64, T.u32], returns: T.ptr },
  CreateJobObjectW: { args: [T.ptr, T.ptr], returns: T.ptr },
  CreatePipe: { args: [T.ptr, T.ptr, T.ptr, T.u32], returns: T.i32 },
  CreateProcessW: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.i32, T.u32, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
  DeleteProcThreadAttributeList: { args: [T.ptr], returns: T.void },
  GetLastError: { args: [], returns: T.u32 },
  GetOverlappedResult: { args: [T.u64, T.ptr, T.ptr, T.i32], returns: T.i32 },
  GetProcessTimes: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
  GetQueuedCompletionStatus: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.u32], returns: T.i32 },
  InitializeProcThreadAttributeList: { args: [T.ptr, T.u32, T.u32, T.ptr], returns: T.i32 },
  IsProcessInJob: { args: [T.ptr, T.ptr, T.ptr], returns: T.i32 },
  OpenProcess: { args: [T.u32, T.i32, T.u32], returns: T.ptr },
  PeekNamedPipe: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr, T.ptr], returns: T.i32 },
  QueryInformationJobObject: { args: [T.ptr, T.u32, T.ptr, T.u32, T.ptr], returns: T.i32 },
  ReadFile: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
  ResumeThread: { args: [T.ptr], returns: T.u32 },
  SetHandleInformation: { args: [T.ptr, T.u32, T.u32], returns: T.i32 },
  SetInformationJobObject: { args: [T.ptr, T.u32, T.ptr, T.u32], returns: T.i32 },
  TerminateJobObject: { args: [T.ptr, T.u32], returns: T.i32 },
  TerminateProcess: { args: [T.ptr, T.u32], returns: T.i32 },
  UpdateProcThreadAttribute: { args: [T.ptr, T.u32, T.u64, T.ptr, T.u64, T.ptr, T.ptr], returns: T.i32 },
  WaitForSingleObject: { args: [T.ptr, T.u32], returns: T.u32 },
  LocalFree: { args: [T.u64], returns: T.u64 },
  WriteFile: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
}).symbols;

const advapi = dlopen("advapi32.dll", {
  ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: [T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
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

const handleList = 0x00020002n;
const jobList = 0x0002000dn;
const killOnJobClose = 0x00002000;
const waitTimeout = 258;
const pipeEnded = new Set([109, 232, 233]);
const creationFlags = 0x00080000 | 0x00000004 | 0x00000400;
const detachedProcess = 0x00000008;
const newProcessGroup = 0x00000200;
const watchAccess = 0x00100000 | 0x00001000;
const newProcess = 6;
const listCapacity = 1024;
const moreData = 234;
const processInfoSize = 668;
const invalidHandle = 0xffff_ffff_ffff_ffffn;
const pipeAccessOutbound = 0x00000002;
const overlappedIo = 0x40000000;
const firstPipeInstance = 0x00080000;
const rejectRemoteClients = 0x00000008;
const genericRead = 0x80000000;
const genericAll = 0x10000000;
const openExisting = 3;
const pipeBuffer = 65536;
const ioPending = 997;
const ioIncomplete = 996;

const check = <A>(value: A, operation: string): NonNullable<A> => {
  if (!value) throw new Error(`${operation} failed with error ${kernel.GetLastError()}`);
  return value;
};

const view = (size: number) => new DataView(new ArrayBuffer(size));

const handleAt = (buffer: DataView, offset = 0) => buffer.getBigUint64(offset, true);

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

const quote = (argument: string) => `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`;

const environmentBlock = (environment: Readonly<Record<string, string>>) =>
  Buffer.from(
    `${Object.entries(environment)
      .sort(([left], [right]) => (left.toUpperCase() < right.toUpperCase() ? -1 : left.toUpperCase() > right.toUpperCase() ? 1 : 0))
      .map(([key, value]) => `${key}=${value}\0`)
      .join("")}\0`,
    "utf16le",
  );

const inheritable = () => {
  const security = view(24);
  security.setUint32(0, 24, true);
  security.setUint32(16, 1, true);
  return security;
};

const makePipe = () => {
  const security = inheritable();
  const read = view(8);
  const write = view(8);
  check(kernel.CreatePipe(ptr(read), ptr(write), ptr(security), pipeBuffer), "CreatePipe");
  return [handleAt(read), handleAt(write)] as const;
};

const ownerOnly = () => {
  const descriptor = view(8);
  check(advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(wide("D:P(A;;GA;;;OW)(A;;GA;;;SY)")), 1, ptr(descriptor), null), "ConvertStringSecurityDescriptorToSecurityDescriptorW");
  return handleAt(descriptor);
};

const makeRequestPipe = () => {
  const name = wide(`\\\\.\\pipe\\ownmcp-chrome-${crypto.randomUUID()}`);
  const descriptor = ownerOnly();
  const attributes = view(24);
  attributes.setUint32(0, 24, true);
  attributes.setBigUint64(8, descriptor, true);
  const server = kernel.CreateNamedPipeW(ptr(name), pipeAccessOutbound | overlappedIo | firstPipeInstance, rejectRemoteClients, 1, pipeBuffer, 0, 0, ptr(attributes));
  const created = server === invalidHandle ? kernel.GetLastError() : 0;
  kernel.LocalFree(descriptor);
  if (server === invalidHandle) throw new Error(`CreateNamedPipeW failed with error ${created}`);
  const security = inheritable();
  const client = kernel.CreateFileW(ptr(name), genericRead, 0, ptr(security), openExisting, 0, 0n);
  if (client === invalidHandle) {
    const error = kernel.GetLastError();
    kernel.CloseHandle(server);
    throw new Error(`CreateFileW failed with error ${error}`);
  }
  return [client, server] as const;
};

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

export type Writing = { readonly finished: () => boolean; readonly cancel: () => void };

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

const makeJob = () => {
  const job = BigInt(check(kernel.CreateJobObjectW(null, null), "CreateJobObjectW"));
  const limits = view(144);
  limits.setUint32(16, killOnJobClose, true);
  if (!kernel.SetInformationJobObject(job, 9, ptr(limits), 144)) {
    const error = kernel.GetLastError();
    kernel.CloseHandle(job);
    throw new Error(`SetInformationJobObject failed with error ${error}`);
  }
  return job;
};

export const allowForeground = (pid: number) => user.AllowSetForegroundWindow(pid) !== 0;

export const startWithoutHandles = (executable: string, args: ReadonlyArray<string>, directory: string) => {
  const application = wide(executable);
  const command = wide([executable, ...args].map(quote).join(" "));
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

export type NativeChrome = {
  readonly pid: number;
  readonly alive: () => boolean;
  readonly active: () => number;
  readonly startWrite: (data: Uint8Array) => Writing;
  readonly read: () => Uint8Array | null | undefined;
  readonly closePipes: () => void;
  readonly terminate: () => void;
  readonly dispose: () => void;
};

export const launchNative = (executable: string, args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>, place: Place): NativeChrome => {
  const desktop = place === "ownDesktop" ? makeDesktop() : undefined;
  const owned = new Set<bigint>();
  const own = (value: bigint) => {
    owned.add(value);
    return value;
  };
  const release = (value: bigint) => {
    if (owned.delete(value)) kernel.CloseHandle(value);
  };
  try {
    const job = own(makeJob());
    const port = own(BigInt(check(kernel.CreateIoCompletionPort(-1n, null, 0n, 1), "CreateIoCompletionPort")));
    const association = view(16);
    association.setBigUint64(8, port, true);
    check(kernel.SetInformationJobObject(job, 7, ptr(association), 16), "SetInformationJobObject completion port");
    const [readRequest, writeRequest] = makeRequestPipe().map(own) as [bigint, bigint];
    const [readReply, writeReply] = makePipe().map(own) as [bigint, bigint];
    check(kernel.SetHandleInformation(readReply, 1, 0), "SetHandleInformation reply reader");
    const handles = BigUint64Array.from([readRequest, writeReply]);
    const jobs = BigUint64Array.from([job]);
    const size = view(8);
    kernel.InitializeProcThreadAttributeList(null, 2, 0, ptr(size));
    const attributes = Buffer.alloc(Number(handleAt(size)));
    check(kernel.InitializeProcThreadAttributeList(ptr(attributes), 2, 0, ptr(size)), "InitializeProcThreadAttributeList");
    const info = view(24);
    const startup = view(112);
    startup.setUint32(0, 112, true);
    if (desktop !== undefined) startup.setBigUint64(16, BigInt(ptr(desktop.name)), true);
    startup.setBigUint64(104, BigInt(ptr(attributes)), true);
    const application = wide(executable);
    const command = wide([executable, ...args, `--remote-debugging-io-pipes=${readRequest},${writeReply}`].map(quote).join(" "));
    const block = environmentBlock(environment);
    try {
      check(kernel.UpdateProcThreadAttribute(ptr(attributes), 0, handleList, ptr(handles), BigInt(handles.byteLength), null, null), "UpdateProcThreadAttribute handle list");
      check(kernel.UpdateProcThreadAttribute(ptr(attributes), 0, jobList, ptr(jobs), BigInt(jobs.byteLength), null, null), "UpdateProcThreadAttribute job list");
      check(kernel.CreateProcessW(ptr(application), ptr(command), null, null, 1, creationFlags, ptr(block), null, ptr(startup), ptr(info)), "CreateProcessW");
    } finally {
      kernel.DeleteProcThreadAttributeList(ptr(attributes));
    }
    const process = own(handleAt(info));
    const thread = own(handleAt(info, 8));
    const pid = info.getUint32(16, true);
    const member = view(4);
    check(kernel.IsProcessInJob(process, job, ptr(member)), "IsProcessInJob");
    if (member.getUint32(0, true) !== 1) {
      kernel.TerminateProcess(process, 1);
      throw new Error("the new process is outside its job");
    }
    release(readRequest);
    release(writeReply);
    if (kernel.ResumeThread(thread) === 0xffffffff) {
      kernel.TerminateJobObject(job, 1);
      throw new Error(`ResumeThread failed with error ${kernel.GetLastError()}`);
    }
    release(thread);
    let ended = false;
    const writes = new Set<Writing>();
    const cancelWrites = () => {
      for (const writing of writes) writing.cancel();
    };
    const members = new Map<number, bigint>();
    const join = (member: number) => {
      if (members.has(member)) return;
      const opened = kernel.OpenProcess(watchAccess, 0, member);
      if (!opened) return;
      const handle = BigInt(opened);
      const inside = view(4);
      if (kernel.IsProcessInJob(handle, job, ptr(inside)) && inside.getUint32(0, true) === 1) members.set(member, handle);
      else kernel.CloseHandle(handle);
    };
    return {
      pid,
      alive: () => kernel.WaitForSingleObject(process, 0) === waitTimeout,
      active: () => {
        const message = view(4);
        const key = view(8);
        const detail = view(8);
        while (kernel.GetQueuedCompletionStatus(port, ptr(message), ptr(key), ptr(detail), 0)) {
          if (message.getUint32(0, true) === newProcess) join(Number(handleAt(detail)));
        }
        const listed = view(8 + listCapacity * 8);
        check(kernel.QueryInformationJobObject(job, 3, ptr(listed), listed.byteLength, null), "QueryInformationJobObject process list");
        for (let index = 0; index < listed.getUint32(4, true); index++) join(Number(handleAt(listed, 8 + index * 8)));
        for (const [member, handle] of members) {
          if (kernel.WaitForSingleObject(handle, 0) === waitTimeout) continue;
          kernel.CloseHandle(handle);
          members.delete(member);
        }
        const accounting = view(48);
        check(kernel.QueryInformationJobObject(job, 1, ptr(accounting), 48, null), "QueryInformationJobObject");
        return Math.max(accounting.getUint32(40, true), members.size);
      },
      startWrite: (data) => {
        if (!owned.has(writeRequest)) throw new Error("the request pipe is closed");
        const event = kernel.CreateEventW(null, 1, 0, null);
        if (event === 0n) throw new Error(`CreateEventW failed with error ${kernel.GetLastError()}`);
        const overlapped = view(32);
        overlapped.setBigUint64(24, event, true);
        const transferred = Uint32Array.of(0);
        if (!kernel.WriteFile(writeRequest, ptr(data), data.length, null, ptr(overlapped))) {
          const error = kernel.GetLastError();
          if (error !== ioPending) {
            kernel.CloseHandle(event);
            throw new Error(`WriteFile failed with error ${error}`);
          }
        }
        let complete = false;
        let cancelled = false;
        const finish = () => {
          complete = true;
          kernel.CloseHandle(event);
          writes.delete(writing);
        };
        const writing: Writing = {
          finished: () => {
            if (cancelled) throw new Error("the write was cancelled");
            if (complete) return true;
            if (!kernel.GetOverlappedResult(writeRequest, ptr(overlapped), ptr(transferred), 0)) {
              const error = kernel.GetLastError();
              if (error === ioIncomplete) return false;
              finish();
              throw new Error(`WriteFile failed with error ${error}`);
            }
            finish();
            if (transferred[0] !== data.length) throw new Error(`short write of ${transferred[0]} of ${data.length} bytes`);
            return true;
          },
          cancel: () => {
            if (complete) return;
            cancelled = true;
            kernel.CancelIoEx(writeRequest, ptr(overlapped));
            kernel.GetOverlappedResult(writeRequest, ptr(overlapped), ptr(transferred), 1);
            finish();
          },
        };
        writes.add(writing);
        return writing;
      },
      read: () => {
        if (!owned.has(readReply) || ended) return null;
        const pending = Uint32Array.of(0);
        if (!kernel.PeekNamedPipe(readReply, null, 0, null, ptr(pending), null)) {
          const error = kernel.GetLastError();
          if (!pipeEnded.has(error)) throw new Error(`PeekNamedPipe failed with error ${error}`);
          ended = true;
          return null;
        }
        if (!pending[0]) return undefined;
        const data = Buffer.alloc(Math.min(pending[0], 65536));
        const received = Uint32Array.of(0);
        check(kernel.ReadFile(readReply, ptr(data), data.length, ptr(received), null), "ReadFile");
        return data.subarray(0, received[0]);
      },
      closePipes: () => {
        cancelWrites();
        release(writeRequest);
        release(readReply);
      },
      terminate: () => {
        kernel.TerminateJobObject(job, 1);
      },
      dispose: () => {
        cancelWrites();
        for (const handle of members.values()) kernel.CloseHandle(handle);
        members.clear();
        for (const value of owned) release(value);
        desktop?.close();
      },
    };
  } catch (error) {
    for (const value of owned) release(value);
    desktop?.close();
    throw error;
  }
};
