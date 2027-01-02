import { dlopen, FFIType as T, ptr } from "bun:ffi";
import { check, commandLine, handleAt, lastError, view, wide } from "./win32.ts";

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
  GetOverlappedResult: { args: [T.u64, T.ptr, T.ptr, T.i32], returns: T.i32 },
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

const userenv = dlopen("userenv.dll", {
  CreateAppContainerProfile: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.u32, T.ptr], returns: T.i32 },
  DeriveAppContainerSidFromAppContainerName: { args: [T.ptr, T.ptr], returns: T.i32 },
}).symbols;
const sids = dlopen("advapi32.dll", {
  ConvertSidToStringSidW: { args: [T.u64, T.ptr], returns: T.i32 },
  ConvertStringSidToSidW: { args: [T.ptr, T.ptr], returns: T.i32 },
}).symbols;
const memory = dlopen("kernel32.dll", { RtlMoveMemory: { args: [T.ptr, T.u64, T.u64], returns: T.void }, lstrlenW: { args: [T.u64], returns: T.i32 } }).symbols;

const containerFor = (text: string | undefined) => {
  if (text === undefined || text === "") return undefined;
  const { engine, tree, account, assets, working } = JSON.parse(text) as Record<"engine" | "tree" | "account" | "assets" | "working", string>;
  const name = wide("ownmcp.probe.bridge");
  const sid = view(8);
  const made = userenv.CreateAppContainerProfile(ptr(name), ptr(name), ptr(name), null, 0, ptr(sid));
  const derived = made < 0 ? userenv.DeriveAppContainerSidFromAppContainerName(ptr(name), ptr(sid)) : 0;
  if (derived < 0) throw new Error(`AppContainer ${made} ${derived}`);
  const held = view(8);
  check(sids.ConvertSidToStringSidW(handleAt(sid), ptr(held)), "ConvertSidToStringSidW");
  const characters = Buffer.alloc(memory.lstrlenW(handleAt(held)) * 2);
  memory.RtlMoveMemory(ptr(characters), handleAt(held), BigInt(characters.byteLength));
  const named = characters.toString("utf16le");
  for (const [place, rights] of [[engine, "RX"], [tree, "(OI)(CI)RX"], [assets, "(OI)(CI)RX"], [account, "(OI)(CI)M"], [working, "(OI)(CI)M"]] as const) {
    const granted = Bun.spawnSync(["C:\\Windows\\System32\\icacls.exe", place, "/grant", `*${named}:${rights.replace(/(RX|M)$/u, "($1)")}`, "/Q"]);
    if (granted.exitCode !== 0) throw new Error(`icacls ${place}: ${granted.stdout.toString()}${granted.stderr.toString()}`);
  }
  const internet = view(8);
  check(sids.ConvertStringSidToSidW(ptr(wide("S-1-15-3-1")), ptr(internet)), "ConvertStringSidToSidW");
  const capability = view(16);
  capability.setBigUint64(0, handleAt(internet), true);
  capability.setUint32(8, 4, true);
  const security = view(24);
  security.setBigUint64(0, handleAt(sid), true);
  security.setBigUint64(8, BigInt(ptr(capability)), true);
  security.setUint32(16, 1, true);
  return { security, capability };
};

const handleList = 0x00020002n;
const jobList = 0x0002000dn;
const killOnJobClose = 0x00002000;
const waitTimeout = 258;
const pipeEnded = new Set([109, 232, 233]);
const creationFlags = 0x00080000 | 0x00000004 | 0x00000400;
const watchAccess = 0x00100000 | 0x00001000;
const newProcess = 6;
const listCapacity = 1024;
const invalidHandle = 0xffff_ffff_ffff_ffffn;
const pipeAccessOutbound = 0x00000002;
const overlappedIo = 0x40000000;
const firstPipeInstance = 0x00080000;
const rejectRemoteClients = 0x00000008;
const genericRead = 0x80000000;
const openExisting = 3;
const pipeBuffer = 65536;
const ioPending = 997;
const ioIncomplete = 996;
const genericWrite = 0x40000000;
const shareReadWrite = 0x00000001 | 0x00000002;
const useStandardHandles = 0x00000100;
const createNoWindow = 0x08000000;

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
  const name = wide(`\\\\.\\pipe\\ownmcp-job-${crypto.randomUUID()}`);
  const descriptor = ownerOnly();
  const attributes = view(24);
  attributes.setUint32(0, 24, true);
  attributes.setBigUint64(8, descriptor, true);
  const server = kernel.CreateNamedPipeW(ptr(name), pipeAccessOutbound | overlappedIo | firstPipeInstance, rejectRemoteClients, 1, pipeBuffer, 0, 0, ptr(attributes));
  const created = server === invalidHandle ? lastError() : 0;
  kernel.LocalFree(descriptor);
  if (server === invalidHandle) throw new Error(`CreateNamedPipeW failed with error ${created}`);
  const security = inheritable();
  const client = kernel.CreateFileW(ptr(name), genericRead, 0, ptr(security), openExisting, 0, 0n);
  if (client === invalidHandle) {
    const error = lastError();
    kernel.CloseHandle(server);
    throw new Error(`CreateFileW failed with error ${error}`);
  }
  return [client, server] as const;
};

const makeNowhere = () => {
  const name = wide("NUL");
  const security = inheritable();
  const nowhere = kernel.CreateFileW(ptr(name), genericWrite, shareReadWrite, ptr(security), openExisting, 0, 0n);
  if (nowhere === invalidHandle) throw new Error(`CreateFileW failed with error ${lastError()}`);
  return nowhere;
};

export type Writing = { readonly finished: () => boolean; readonly cancel: () => void };

const makeJob = () => {
  const job = BigInt(check(kernel.CreateJobObjectW(null, null), "CreateJobObjectW"));
  const limits = view(144);
  limits.setUint32(16, killOnJobClose, true);
  if (!kernel.SetInformationJobObject(job, 9, ptr(limits), 144)) {
    const error = lastError();
    kernel.CloseHandle(job);
    throw new Error(`SetInformationJobObject failed with error ${error}`);
  }
  return job;
};

export type JobStart = {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly environment: Readonly<Record<string, string>>;
  readonly pipes: "standard" | ((input: bigint, output: bigint) => string);
  readonly directory?: string;
  readonly desktop?: Uint8Array;
};

export type JobProcess = {
  readonly pid: number;
  readonly alive: () => boolean;
  readonly active: () => number;
  readonly startWrite: (data: Uint8Array) => Writing;
  readonly read: () => Uint8Array | null | undefined;
  readonly closePipes: () => void;
  readonly terminate: () => void;
  readonly dispose: () => void;
};

export const launchInJob = ({ executable, args, environment, pipes, directory, desktop }: JobStart): JobProcess => {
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
    const nowhere = pipes === "standard" ? own(makeNowhere()) : undefined;
    const handles = BigUint64Array.from([readRequest, writeReply, ...(nowhere === undefined ? [] : [nowhere])]);
    const jobs = BigUint64Array.from([job]);
    const size = view(8);
    const container = (() => {
      try {
        return containerFor(process.env["OWNMCP_PROBE_CONTAINER"]);
      } catch (error) {
        console.log(`CONTAINER ${String(error)}`);
        throw error;
      }
    })();
    const count = container === undefined ? 2 : 3;
    kernel.InitializeProcThreadAttributeList(null, count, 0, ptr(size));
    const attributes = Buffer.alloc(Number(handleAt(size)));
    check(kernel.InitializeProcThreadAttributeList(ptr(attributes), count, 0, ptr(size)), "InitializeProcThreadAttributeList");
    const info = view(24);
    const startup = view(112);
    startup.setUint32(0, 112, true);
    if (desktop !== undefined) startup.setBigUint64(16, BigInt(ptr(desktop)), true);
    if (nowhere !== undefined) {
      startup.setUint32(60, useStandardHandles, true);
      for (const [index, handle] of [readRequest, writeReply, nowhere].entries()) startup.setBigUint64(80 + index * 8, handle, true);
    }
    startup.setBigUint64(104, BigInt(ptr(attributes)), true);
    const application = wide(executable);
    const command = commandLine(executable, pipes === "standard" ? args : [...args, pipes(readRequest, writeReply)]);
    const folder = directory === undefined ? null : wide(directory);
    const needed = container === undefined ? [] : ["LOCALAPPDATA", "TEMP", "TMP", "USERPROFILE", "SystemRoot", "SystemDrive"].filter((name) => !Object.keys(environment).some((held) => held.toUpperCase() === name.toUpperCase()));
    if (container !== undefined) console.log(`ENVIRONMENT ${Object.keys(environment).join(" ")} | added ${needed.join(" ")}`);
    const block = environmentBlock({ ...environment, ...Object.fromEntries(needed.map((name) => [name, process.env[name] ?? ""])) });
    try {
      check(kernel.UpdateProcThreadAttribute(ptr(attributes), 0, handleList, ptr(handles), BigInt(handles.byteLength), null, null), "UpdateProcThreadAttribute handle list");
      check(kernel.UpdateProcThreadAttribute(ptr(attributes), 0, jobList, ptr(jobs), BigInt(jobs.byteLength), null, null), "UpdateProcThreadAttribute job list");
      if (container !== undefined) check(kernel.UpdateProcThreadAttribute(ptr(attributes), 0, 0x00020009n, ptr(container.security), 24n, null, null), "UpdateProcThreadAttribute security capabilities");
      check(kernel.CreateProcessW(ptr(application), ptr(command), null, null, 1, creationFlags | (pipes === "standard" ? createNoWindow : 0), ptr(block), folder === null ? null : ptr(folder), ptr(startup), ptr(info)), "CreateProcessW");
    } catch (error) {
      console.log(`CREATE ${String(error)}`);
      throw error;
    } finally {
      kernel.DeleteProcThreadAttributeList(ptr(attributes));
    }
    const started = own(handleAt(info));
    const thread = own(handleAt(info, 8));
    const pid = info.getUint32(16, true);
    const member = view(4);
    check(kernel.IsProcessInJob(started, job, ptr(member)), "IsProcessInJob");
    if (member.getUint32(0, true) !== 1) {
      kernel.TerminateProcess(started, 1);
      throw new Error("the new process is outside its job");
    }
    release(readRequest);
    release(writeReply);
    if (nowhere !== undefined) release(nowhere);
    if (kernel.ResumeThread(thread) === 0xffffffff) {
      kernel.TerminateJobObject(job, 1);
      throw new Error(`ResumeThread failed with error ${lastError()}`);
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
      alive: () => kernel.WaitForSingleObject(started, 0) === waitTimeout,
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
        if (event === 0n) throw new Error(`CreateEventW failed with error ${lastError()}`);
        const overlapped = view(32);
        overlapped.setBigUint64(24, event, true);
        const transferred = Uint32Array.of(0);
        if (!kernel.WriteFile(writeRequest, ptr(data), data.length, null, ptr(overlapped))) {
          const error = lastError();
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
              const error = lastError();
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
          const error = lastError();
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
      },
    };
  } catch (error) {
    for (const value of owned) release(value);
    throw error;
  }
};
