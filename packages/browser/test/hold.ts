import { dlopen, FFIType } from "bun:ffi";
import { Effect } from "effect";

type Control = { readonly suspend: (pid: number) => void; readonly resume: (pid: number) => void };

const native = (): Control => {
  const kernel = dlopen("kernel32.dll", { OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr }, CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 } }).symbols;
  const nt = dlopen("ntdll.dll", { NtSuspendProcess: { args: [FFIType.ptr], returns: FFIType.i32 }, NtResumeProcess: { args: [FFIType.ptr], returns: FFIType.i32 } }).symbols;
  const on = (operation: keyof typeof nt) => (pid: number) => {
    const handle = kernel.OpenProcess(0x0800, 0, pid);
    if (!handle) throw new Error(`OpenProcess failed for ${pid}`);
    try {
      if (nt[operation](handle) !== 0) throw new Error(`${operation} failed for ${pid}`);
    } finally {
      kernel.CloseHandle(handle);
    }
  };
  return { suspend: on("NtSuspendProcess"), resume: on("NtResumeProcess") };
};

const posix = (): Control => ({ suspend: (pid) => void process.kill(pid, "SIGSTOP"), resume: (pid) => void process.kill(pid, "SIGCONT") });

const control = process.platform === "win32" ? native() : posix();

export const { suspend } = control;

export const suspended = (pid: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      suspend(pid);
      let running = false;
      return Effect.suspend(() => {
        if (running) return Effect.void;
        running = true;
        return Effect.ignore(Effect.try(() => control.resume(pid)));
      });
    }),
    (resume) => resume,
  );
