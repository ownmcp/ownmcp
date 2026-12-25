import { dlopen, FFIType } from "bun:ffi";

const { i32, u32, u64, ptr } = FFIType;

export const handleType = i32;

const open = () => {
  const kernel32 = dlopen("kernel32.dll", {
    CreateNamedPipeW: { args: [ptr, u32, u32, u32, u32, u32, u32, ptr], returns: handleType },
    ConnectNamedPipe: { args: [u64, ptr], returns: i32 },
    CreateFileW: { args: [ptr, u32, u32, ptr, u32, u32, u64], returns: handleType },
    ReadFile: { args: [u64, ptr, u32, ptr, ptr], returns: i32 },
    WriteFile: { args: [u64, ptr, u32, ptr, ptr], returns: i32 },
    GetOverlappedResult: { args: [u64, ptr, ptr, i32], returns: i32 },
    CancelIoEx: { args: [u64, ptr], returns: i32 },
    CreateEventW: { args: [ptr, i32, i32, ptr], returns: u64 },
    CloseHandle: { args: [u64], returns: i32 },
    GetLastError: { args: [], returns: u32 },
    GetShortPathNameW: { args: [ptr, ptr, u32], returns: u32 },
    GetNamedPipeServerProcessId: { args: [u64, ptr], returns: i32 },
    OpenProcess: { args: [u32, i32, u32], returns: u64 },
    GetCurrentProcess: { args: [], returns: u64 },
    LoadLibraryW: { args: [ptr], returns: u64 },
    LocalFree: { args: [u64], returns: u64 },
    lstrlenW: { args: [u64], returns: i32 },
    RtlMoveMemory: { args: [ptr, u64, u64], returns: FFIType.void },
    GetStdHandle: { args: [u32], returns: u64 },
    SetNamedPipeHandleState: { args: [u64, ptr, ptr, ptr], returns: i32 },
  });
  const advapi32 = dlopen("advapi32.dll", {
    OpenProcessToken: { args: [u64, u32, ptr], returns: i32 },
    GetTokenInformation: { args: [u64, i32, ptr, u32, ptr], returns: i32 },
    ConvertSidToStringSidW: { args: [u64, ptr], returns: i32 },
    ConvertStringSidToSidW: { args: [ptr, ptr], returns: i32 },
    GetSecurityInfo: { args: [u64, i32, u32, ptr, ptr, ptr, ptr, ptr], returns: u32 },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: [ptr, u32, ptr, ptr], returns: i32 },
    GetNamedSecurityInfoW: { args: [ptr, u32, u32, ptr, ptr, ptr, ptr, ptr], returns: u32 },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: { args: [u64, u32, u32, ptr, ptr], returns: i32 },
  });
  return { ...kernel32.symbols, ...advapi32.symbols };
};

let opened: ReturnType<typeof open> | undefined;

export const win32 = () => (opened ??= open());

export const invalidHandle = -1;

export const flags = {
  pipeAccessDuplex: 0x0000_0003,
  fileFlagOverlapped: 0x4000_0000,
  fileFlagFirstPipeInstance: 0x0008_0000,
  pipeRejectRemoteClients: 0x0000_0008,
  pipeUnlimitedInstances: 255,
  genericReadWrite: 0xc000_0000,
  openExisting: 3,
  securityIdentification: 0x0011_0000,
  processQueryLimitedInformation: 0x0000_1000,
  tokenQuery: 0x0000_0008,
  tokenUser: 1,
  fileObject: 1,
  ownerSecurityInformation: 1,
  daclSecurityInformation: 4,
  sddlRevision1: 1,
  stdOutputHandle: 0xffff_fff5,
  pipeNowait: 0x0000_0001,
} as const;

export const errors = {
  lost: 0,
  fileNotFound: 2,
  accessDenied: 5,
  brokenPipe: 109,
  pipeBusy: 231,
  pipeConnected: 535,
  operationAborted: 995,
  ioIncomplete: 996,
  ioPending: 997,
} as const;

const attempts = 3;

export const handleOf = (open: () => number) => {
  for (let left = attempts; ; left -= 1) {
    const handle = open();
    const error = handle === invalidHandle ? win32().GetLastError() : undefined;
    if (error !== errors.lost || left === 1) return { handle, error };
  }
};
