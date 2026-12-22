import { spyOn } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";

export const withoutDesktops = async <A>(use: () => Promise<A>) => {
  const { GetCurrentThread } = dlopen("kernel32.dll", { GetCurrentThread: { args: [], returns: FFIType.i64 } }).symbols;
  const { ImpersonateAnonymousToken, RevertToSelf } = dlopen("advapi32.dll", {
    ImpersonateAnonymousToken: { args: [FFIType.i64], returns: FFIType.i32 },
    RevertToSelf: { args: [], returns: FFIType.i32 },
  }).symbols;
  const native = await import("../windows.ts");
  const { launchNative } = native;
  const refused = spyOn(native, "launchNative").mockImplementation((executable, args, environment, place) => {
    if (place === "userDesktop") return launchNative(executable, args, environment, place);
    if (!ImpersonateAnonymousToken(GetCurrentThread())) throw new Error("The test thread did not take the anonymous token.");
    try {
      return launchNative(executable, args, environment, place);
    } finally {
      RevertToSelf();
    }
  });
  try {
    return await use();
  } finally {
    refused.mockRestore();
  }
};
