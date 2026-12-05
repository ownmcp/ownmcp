import { dlopen, FFIType as T, ptr } from "bun:ffi";

const kernel = dlopen("kernel32.dll", {
  CloseHandle: { args: [T.ptr], returns: T.i32 },
  CreateEventW: { args: [T.ptr, T.i32, T.i32, T.ptr], returns: T.ptr },
  CreateJobObjectW: { args: [T.ptr, T.ptr], returns: T.ptr },
  CreatePipe: { args: [T.ptr, T.ptr, T.ptr, T.u32], returns: T.i32 },
  CreateProcessW: {
    args: [T.ptr, T.ptr, T.ptr, T.ptr, T.i32, T.u32, T.ptr, T.ptr, T.ptr, T.ptr],
    returns: T.i32,
  },
  DeleteProcThreadAttributeList: { args: [T.ptr], returns: T.void },
  DuplicateHandle: { args: [T.i64, T.ptr, T.i64, T.ptr, T.u32, T.i32, T.u32], returns: T.i32 },
  GetExitCodeProcess: { args: [T.ptr, T.ptr], returns: T.i32 },
  GetFileType: { args: [T.ptr], returns: T.u32 },
  GetLastError: { args: [], returns: T.u32 },
  InitializeProcThreadAttributeList: { args: [T.ptr, T.u32, T.u32, T.ptr], returns: T.i32 },
  IsProcessInJob: { args: [T.i64, T.ptr, T.ptr], returns: T.i32 },
  OpenProcess: { args: [T.u32, T.i32, T.u32], returns: T.ptr },
  PeekNamedPipe: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr, T.ptr], returns: T.i32 },
  ProcessIdToSessionId: { args: [T.u32, T.ptr], returns: T.i32 },
  QueryInformationJobObject: { args: [T.ptr, T.u32, T.ptr, T.u32, T.ptr], returns: T.i32 },
  ReadFile: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
  ResumeThread: { args: [T.ptr], returns: T.u32 },
  SetHandleInformation: { args: [T.ptr, T.u32, T.u32], returns: T.i32 },
  SetInformationJobObject: { args: [T.ptr, T.u32, T.ptr, T.u32], returns: T.i32 },
  Sleep: { args: [T.u32], returns: T.void },
  TerminateJobObject: { args: [T.ptr, T.u32], returns: T.i32 },
  TerminateProcess: { args: [T.ptr, T.u32], returns: T.i32 },
  UpdateProcThreadAttribute: {
    args: [T.ptr, T.u32, T.u64, T.ptr, T.u64, T.ptr, T.ptr],
    returns: T.i32,
  },
  WaitForSingleObject: { args: [T.ptr, T.u32], returns: T.u32 },
  WriteFile: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
}).symbols;

const user = dlopen("user32.dll", {
  GetForegroundWindow: { args: [], returns: T.ptr },
  GetShellWindow: { args: [], returns: T.ptr },
  GetWindowThreadProcessId: { args: [T.ptr, T.ptr], returns: T.u32 },
}).symbols;

const HANDLE_LIST = 0x00020002n;
const JOB_LIST = 0x0002000dn;
const KILL_ON_JOB_CLOSE = 0x00002000;
const WAIT_TIMEOUT = 258;
const currentProcess = -1n;
const PIPE_ENDED = new Set([109, 232, 233]);

function check<T>(value: T, operation: string): NonNullable<T> {
  if (!value) throw new Error(`${operation} error ${kernel.GetLastError()}`);
  return value;
}

function view(size: number) {
  return new DataView(new ArrayBuffer(size));
}

function handle(buffer: DataView, offset = 0) {
  return buffer.getBigUint64(offset, true);
}

function close(value: bigint | null) {
  if (value) check(kernel.CloseHandle(value), "CloseHandle");
}

function makePipe() {
  const security = view(24);
  security.setUint32(0, 24, true);
  security.setUint32(16, 1, true);
  const read = view(8);
  const write = view(8);
  check(kernel.CreatePipe(ptr(read), ptr(write), ptr(security), 65536), "CreatePipe");
  return [handle(read), handle(write)] as const;
}

function makeJob() {
  const job = BigInt(check(kernel.CreateJobObjectW(null, null), "CreateJobObjectW"));
  const limits = view(144);
  limits.setUint32(16, KILL_ON_JOB_CLOSE, true);
  try {
    check(kernel.SetInformationJobObject(job, 9, ptr(limits), 144), "SetInformationJobObject limits");
  } catch (error) {
    close(job);
    throw error;
  }
  return job;
}

function jobCounts(job: bigint) {
  const accounting = view(48);
  check(kernel.QueryInformationJobObject(job, 1, ptr(accounting), 48, null), "QueryInformationJobObject");
  return { total: accounting.getUint32(36, true), active: accounting.getUint32(40, true), terminated: accounting.getUint32(44, true) };
}

function jobPids(job: bigint) {
  const pids = view(8 + 4096 * 8);
  check(kernel.QueryInformationJobObject(job, 3, ptr(pids), pids.byteLength, null), "QueryInformationJobObject process list");
  const count = pids.getUint32(4, true);
  return Array.from({ length: count }, (_, index) => Number(handle(pids, 8 + index * 8)));
}

function wide(argument: string) {
  return Buffer.from(argument + "\0", "utf16le");
}

function quote(argument: string) {
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`;
}

function inspectInherited(process: bigint, value: bigint) {
  const copy = view(8);
  const duplicated = kernel.DuplicateHandle(process, value, currentProcess, ptr(copy), 0, 0, 2);
  if (!duplicated) return { present: false, error: kernel.GetLastError() };
  try {
    return { present: true, type: kernel.GetFileType(handle(copy)) };
  } finally {
    close(handle(copy));
  }
}

type JobCounts = ReturnType<typeof jobCounts>;

type WindowsLaunch = {
  kind: "rejected";
  rejection: string;
  accounting: JobCounts;
  nestedControl?: Record<string, unknown>;
  fd3Closed: boolean;
  fd4Closed: boolean;
  parentInJob: boolean;
} | {
  kind: "process";
  pid: number;
  job: bigint;
  belongsTo(job: bigint): boolean;
  membershipAtCreation: boolean;
  accountingAtCreation: JobCounts;
  parentInJob: boolean;
  inherited: Record<string, ReturnType<typeof inspectInherited>>;
  counts(): JobCounts;
  memberPids(): number[];
  alive(): boolean;
  status(): number;
  write(data: Uint8Array): void;
  read(): Uint8Array | null | undefined;
  closePipes(): void;
  closeInput(): void;
  pipeState(): { fd3Closed: boolean; fd4Closed: boolean; eof: boolean };
  force(): number;
  dispose(): void;
};

export function launchWindows(
  executable: string,
  args: string[],
  options: { oneEnd?: boolean; suspended?: boolean; assignment?: "invalid" | "incompatible" } = {},
): WindowsLaunch {
  const owned = new Set<bigint>();
  const fixtures: Array<() => void> = [];
  function own(value: bigint) {
    owned.add(value);
    return value;
  }
  function release(value: bigint) {
    if (owned.delete(value)) close(value);
  }
  const job = own(makeJob());
  const parentJob = view(4);
  let nestedControl: Record<string, unknown> | undefined;
  const fixturePids = new Set<number>();
  let rejection: string | undefined;
  try {
    check(kernel.IsProcessInJob(currentProcess, null, ptr(parentJob)), "IsProcessInJob parent");
    const [readRequest, writeRequest] = makePipe().map(own);
    const [readReply, writeReply] = makePipe().map(own);
    check(kernel.SetHandleInformation(writeRequest, 1, 0), "non-inheritable request writer");
    check(kernel.SetHandleInformation(readReply, 1, 0), "non-inheritable reply reader");
    const security = view(24);
    security.setUint32(0, 24, true);
    security.setUint32(16, 1, true);
    const sentinel = own(BigInt(check(kernel.CreateEventW(ptr(security), 1, 0, null), "CreateEventW")));
    const handles = BigUint64Array.from(options.oneEnd ? [readRequest] : [readRequest, writeReply]);
    let jobs = [job];
    if (options.assignment === "invalid") jobs = [0n];
    if (options.assignment === "incompatible") {
      const left = launchWindows(executable, args, { suspended: true });
      if (left.kind !== "process") throw new Error(left.rejection);
      fixtures.push(left.dispose);
      const right = launchWindows(executable, args, { suspended: true });
      if (right.kind !== "process") throw new Error(right.rejection);
      fixtures.push(right.dispose);
      const leftInRight = left.belongsTo(right.job);
      const rightInLeft = right.belongsTo(left.job);
      fixturePids.add(left.pid);
      fixturePids.add(right.pid);
      nestedControl = {
        left: left.counts(), right: right.counts(),
        leftInRight, rightInLeft,
        fixturePids: [...fixturePids],
      };
      if (leftInRight || rightInLeft) throw new Error("Fixture jobs already share a nested branch");
      jobs = [left.job, right.job];
    }
    const jobList = BigUint64Array.from(jobs);
    const size = view(8);
    kernel.InitializeProcThreadAttributeList(null, 2, 0, ptr(size));
    const attributes = Buffer.alloc(Number(handle(size)));
    check(kernel.InitializeProcThreadAttributeList(ptr(attributes), 2, 0, ptr(size)), "InitializeProcThreadAttributeList");
    const info = view(24);
    const startup = view(112);
    startup.setUint32(0, 112, true);
    startup.setBigUint64(104, BigInt(ptr(attributes)), true);
    try {
      check(kernel.UpdateProcThreadAttribute(ptr(attributes), 0, HANDLE_LIST, ptr(handles), BigInt(handles.byteLength), null, null), "Update handle list");
      check(kernel.UpdateProcThreadAttribute(ptr(attributes), 0, JOB_LIST, ptr(jobList), BigInt(jobList.byteLength), null, null), "Update job list");
      const command = wide([executable, ...args, `--remote-debugging-io-pipes=${readRequest},${options.oneEnd ? 0 : writeReply}`].map(quote).join(" "));
      const image = wide(executable);
      const created = kernel.CreateProcessW(ptr(image), ptr(command), null, null, 1, 0x00080004, null, null, ptr(startup), ptr(info));
      if (!created) {
        rejection = `CreateProcessW error ${kernel.GetLastError()}`;
        if (!options.assignment) throw new Error(rejection);
      }
    } finally {
      kernel.DeleteProcThreadAttributeList(ptr(attributes));
    }
    if (rejection) {
      const accounting = jobCounts(job);
      if (nestedControl) {
        const started = performance.now();
        nestedControl.after = jobs.map(jobCounts);
        const unexpectedPids = [...new Set(jobs.flatMap(jobPids))].filter((pid) => !fixturePids.has(pid));
        nestedControl.unexpectedPids = unexpectedPids;
        const rollbackDeadline = started + 500;
        while (unexpectedPids.some(processAliveWindows) && performance.now() < rollbackDeadline) kernel.Sleep(5);
        nestedControl.unexpectedStillAliveBeforeCleanup = unexpectedPids.filter(processAliveWindows);
        nestedControl.rollbackWaitMs = Math.round(performance.now() - started);

        for (const fixtureJob of jobs) check(kernel.TerminateJobObject(fixtureJob, 204), "Terminate negative-control job");
        const cleanup = performance.now();
        while (jobs.some((fixtureJob) => jobCounts(fixtureJob).active > 0) && performance.now() - cleanup < 5000) kernel.Sleep(5);
        const afterCleanup = jobs.map(jobCounts);
        nestedControl.afterCleanup = afterCleanup;
        nestedControl.zeroMs = Math.round(performance.now() - cleanup);
        if (afterCleanup.some(({ active }) => active > 0) || unexpectedPids.some(processAliveWindows)) {
          throw new Error(`Rejected launch left a live process ${JSON.stringify(nestedControl)}`);
        }
      }
      for (const value of owned) release(value);
      return {
        kind: "rejected" as const,
        rejection,
        accounting,
        nestedControl,
        fd3Closed: !owned.has(writeRequest),
        fd4Closed: !owned.has(readReply),
        parentInJob: parentJob.getUint32(0, true) === 1,
      };
    }
    const process = own(handle(info));
    const thread = own(handle(info, 8));
    const pid = info.getUint32(16, true);
    const belongsTo = (target: bigint) => {
      const assigned = view(4);
      check(kernel.IsProcessInJob(process, target, ptr(assigned)), "IsProcessInJob child");
      return assigned.getUint32(0, true) === 1;
    };
    const membershipAtCreation = belongsTo(job);
    if (nestedControl) {
      nestedControl.newProcessMemberships = jobs.map(belongsTo);
      check(kernel.TerminateProcess(process, 204), "Terminate suspended control");
      throw new Error(`CreateProcessW accepted incompatible sibling jobs ${JSON.stringify(nestedControl)}`);
    }
    const accountingAtCreation = jobCounts(job);
    const inherited = {
      job: inspectInherited(process, job),
      fd3: inspectInherited(process, readRequest),
      fd4: inspectInherited(process, writeReply),
      parentWriter: inspectInherited(process, writeRequest),
      parentReader: inspectInherited(process, readReply),
      sentinel: inspectInherited(process, sentinel),
    };
    release(readRequest);
    release(writeReply);
    release(sentinel);
    if (!options.suspended) {
      if (kernel.ResumeThread(thread) === 0xffffffff) throw new Error(`ResumeThread error ${kernel.GetLastError()}`);
    }
    release(thread);
    let eof = false;
    return {
      kind: "process" as const,
      pid,
      job,
      belongsTo,
      membershipAtCreation,
      accountingAtCreation,
      parentInJob: parentJob.getUint32(0, true) === 1,
      inherited,
      counts: () => jobCounts(job),
      memberPids: () => jobPids(job),
      alive: () => kernel.WaitForSingleObject(process, 0) === WAIT_TIMEOUT,
      status: () => {
        const code = Uint32Array.of(0);
        check(kernel.GetExitCodeProcess(process, ptr(code)), "GetExitCodeProcess");
        return code[0];
      },
      write: (data: Uint8Array) => {
        if (!owned.has(writeRequest)) throw new Error("Parent request handle is closed");
        const written = Uint32Array.of(0);
        check(kernel.WriteFile(writeRequest, ptr(data), data.length, ptr(written), null), "WriteFile fd 3");
        if (written[0] !== data.length) throw new Error(`Short write ${written[0]}/${data.length}`);
      },
      read: () => {
        if (!owned.has(readReply) || eof) return null;
        const pending = Uint32Array.of(0);
        if (!kernel.PeekNamedPipe(readReply, null, 0, null, ptr(pending), null)) {
          const error = kernel.GetLastError();
          if (!PIPE_ENDED.has(error)) throw new Error(`PeekNamedPipe fd 4 error ${error}`);
          eof = true;
          return null;
        }
        if (!pending[0]) return undefined;
        const data = Buffer.alloc(Math.min(pending[0], 65536));
        const received = Uint32Array.of(0);
        check(kernel.ReadFile(readReply, ptr(data), data.length, ptr(received), null), "ReadFile fd 4");
        return data.subarray(0, received[0]);
      },
      closePipes: () => {
        release(writeRequest);
        release(readReply);
      },
      closeInput: () => release(writeRequest),
      pipeState: () => ({ fd3Closed: !owned.has(writeRequest), fd4Closed: !owned.has(readReply), eof }),
      force: () => check(kernel.TerminateJobObject(job, 203), "TerminateJobObject"),
      dispose: () => {
        for (const value of owned) release(value);
      },
    };
  } catch (error) {
    for (const value of owned) release(value);
    throw error;
  } finally {
    for (const dispose of fixtures) dispose();
  }
}

export function processAliveWindows(pid: number) {
  const opened = kernel.OpenProcess(0x00100000, 0, pid);
  if (!opened) {
    const error = kernel.GetLastError();
    if (error === 87) return false;
    throw new Error(`OpenProcess ${pid} error ${error}`);
  }
  try {
    return kernel.WaitForSingleObject(opened, 0) === WAIT_TIMEOUT;
  } finally {
    close(BigInt(opened));
  }
}

export function foregroundWindows() {
  const session = Uint32Array.of(0);
  check(kernel.ProcessIdToSessionId(process.pid, ptr(session)), "ProcessIdToSessionId");
  const foreground = user.GetForegroundWindow();
  if (!session[0] || !user.GetShellWindow() || !foreground) return null;
  const pid = Uint32Array.of(0);
  user.GetWindowThreadProcessId(foreground, ptr(pid));
  return { session: session[0], window: Number(foreground), pid: pid[0] };
}
