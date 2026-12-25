import { dlopen, FFIType } from "bun:ffi";
import { win32 } from "../src/windows/ffi.ts";
import { cell, wide } from "../src/windows/pipe.ts";

const { i32, u32, u64, ptr } = FFIType;

const tokenAdjustPrivileges = 0x20;

export const dropRestoreRight = () => {
  const { symbols: advapi32 } = dlopen("advapi32.dll", {
    LookupPrivilegeValueW: { args: [ptr, ptr, ptr], returns: i32 },
    AdjustTokenPrivileges: { args: [u64, i32, ptr, u32, ptr, ptr], returns: i32 },
  });
  const api = win32();
  const token = new BigUint64Array(1);
  if (!api.OpenProcessToken(api.GetCurrentProcess(), tokenAdjustPrivileges, token)) throw new Error(`The token of this process does not open (error ${api.GetLastError()}).`);
  try {
    const disabled = new Uint32Array(4);
    disabled[0] = 1;
    if (!advapi32.LookupPrivilegeValueW(null, wide("SeRestorePrivilege"), disabled.subarray(1))) throw new Error(`SeRestorePrivilege is unknown (error ${api.GetLastError()}).`);
    if (!advapi32.AdjustTokenPrivileges(cell(token), 0, disabled, 0, null, null)) throw new Error(`SeRestorePrivilege stays enabled (error ${api.GetLastError()}).`);
  } finally {
    api.CloseHandle(cell(token));
  }
};
