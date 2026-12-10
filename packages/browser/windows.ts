import { dlopen, FFIType as T, ptr } from "bun:ffi";

const kernel = dlopen("kernel32.dll", {
  CloseHandle: { args: [T.ptr], returns: T.i32 },
  CreateJobObjectW: { args: [T.ptr, T.ptr], returns: T.ptr },
  CreatePipe: { args: [T.ptr, T.ptr, T.ptr, T.u32], returns: T.i32 },
  CreateProcessW: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.i32, T.u32, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
  DeleteProcThreadAttributeList: { args: [T.ptr], returns: T.void },
  GetLastError: { args: [], returns: T.u32 },
  InitializeProcThreadAttributeList: { args: [T.ptr, T.u32, T.u32, T.ptr], returns: T.i32 },
  IsProcessInJob: { args: [T.ptr, T.ptr, T.ptr], returns: T.i32 },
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
  WriteFile: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
}).symbols;

const handleList = 0x00020002n;
const jobList = 0x0002000dn;
const killOnJobClose = 0x00002000;
const waitTimeout = 258;
const pipeEnded = new Set([109, 232, 233]);
const creationFlags = 0x00080000 | 0x00000004 | 0x00000400;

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

const makePipe = () => {
  const security = view(24);
  security.setUint32(0, 24, true);
  security.setUint32(16, 1, true);
  const read = view(8);
  const write = view(8);
  check(kernel.CreatePipe(ptr(read), ptr(write), ptr(security), 65536), "CreatePipe");
  return [handleAt(read), handleAt(write)] as const;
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

export type NativeChrome = {
  readonly pid: number;
  readonly alive: () => boolean;
  readonly active: () => number;
  readonly write: (data: Uint8Array) => void;
  readonly read: () => Uint8Array | null | undefined;
  readonly closePipes: () => void;
  readonly terminate: () => void;
  readonly dispose: () => void;
};

export const launchNative = (executable: string, args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>): NativeChrome => {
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
    const [readRequest, writeRequest] = makePipe().map(own) as [bigint, bigint];
    const [readReply, writeReply] = makePipe().map(own) as [bigint, bigint];
    check(kernel.SetHandleInformation(writeRequest, 1, 0), "SetHandleInformation request writer");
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
    return {
      pid,
      alive: () => kernel.WaitForSingleObject(process, 0) === waitTimeout,
      active: () => {
        const accounting = view(48);
        check(kernel.QueryInformationJobObject(job, 1, ptr(accounting), 48, null), "QueryInformationJobObject");
        return accounting.getUint32(40, true);
      },
      write: (data) => {
        if (!owned.has(writeRequest)) throw new Error("the request pipe is closed");
        const written = Uint32Array.of(0);
        check(kernel.WriteFile(writeRequest, ptr(data), data.length, ptr(written), null), "WriteFile");
        if (written[0] !== data.length) throw new Error(`short write of ${written[0]} of ${data.length} bytes`);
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
        release(writeRequest);
        release(readReply);
      },
      terminate: () => {
        kernel.TerminateJobObject(job, 1);
      },
      dispose: () => {
        for (const value of owned) release(value);
      },
    };
  } catch (error) {
    for (const value of owned) release(value);
    throw error;
  }
};
