import { dlopen, FFIType } from "bun:ffi";
import { Effect } from "effect";
import { processTable } from "../processes.ts";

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

export const { suspend, resume } = control;

const listed = async () => {
  if (process.platform !== "darwin") return (await Effect.runPromise(processTable())).map(({ pid, parent, args = [] }) => ({ pid, parent, line: args.join(" ") }));
  const listing = await new Response(Bun.spawn(["ps", "-axww", "-o", "pid=,ppid=,command="], { stdout: "pipe" }).stdout).text();
  return listing.split("\n").flatMap((row) => {
    const [, pid, parent, line = ""] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row) ?? [];
    return pid === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), line }];
  });
};

export const processesOf = async (chrome: number) => {
  const rows = await listed();
  const family = new Set([chrome]);
  for (let size = 0; size !== family.size; ) {
    size = family.size;
    for (const { pid, parent } of rows) if (parent !== undefined && family.has(parent)) family.add(pid);
  }
  const having = (...parts: ReadonlyArray<string>) => rows.filter(({ pid, line }) => family.has(pid) && parts.every((part) => line.includes(part))).map(({ pid }) => pid);
  return { all: [...family], network: having("network.mojom.NetworkService"), pages: having("--type=renderer").filter((pid) => !having("--extension-process").includes(pid)) };
};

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
