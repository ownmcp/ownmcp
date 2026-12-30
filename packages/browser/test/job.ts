import { dlopen, FFIType as T, ptr } from "bun:ffi";
import { tmpdir } from "node:os";
import path from "node:path";

const kernel = dlopen("kernel32.dll", {
  CloseHandle: { args: [T.u64], returns: T.i32 },
  CreatePipe: { args: [T.ptr, T.ptr, T.ptr, T.u32], returns: T.i32 },
  PeekNamedPipe: { args: [T.u64, T.ptr, T.u32, T.ptr, T.ptr, T.ptr], returns: T.i32 },
}).symbols;

export const inheritablePipe = () => {
  const ends = new BigUint64Array(2);
  const security = BigUint64Array.of(24n, 0n, 1n);
  if (!kernel.CreatePipe(ptr(ends), ptr(ends, 8), ptr(security), 0)) throw new Error("CreatePipe failed");
  const [reader = 0n, writer = 0n] = ends;
  return {
    hasWriter: () => kernel.PeekNamedPipe(reader, null, 0, null, null, null) !== 0,
    closeWriter: () => kernel.CloseHandle(writer),
    closeReader: () => kernel.CloseHandle(reader),
  };
};

export const owned = async (args: ReadonlyArray<string>, directory = tmpdir()) => {
  const { launchInJob } = await import("../job.ts");
  const environment = Object.fromEntries(Object.entries({ ...process.env, JOB_MARKER: "handed over" }).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));
  const member = launchInJob({ executable: process.execPath, args: [path.join(import.meta.dir, "job-member.ts"), ...args], environment, pipes: "standard", directory });
  let text = "";
  const line = async () => {
    for (;;) {
      const end = text.indexOf("\n");
      if (end !== -1) {
        const read = text.slice(0, end);
        text = text.slice(end + 1);
        return read;
      }
      const data = member.read();
      if (data === null) throw new Error(`the process closed its output after ${JSON.stringify(text)}`);
      if (data === undefined) await Bun.sleep(5);
      else text += Buffer.from(data).toString();
    }
  };
  const say = async (words: string) => {
    const writing = member.startWrite(Buffer.from(`${words}\n`));
    while (!writing.finished()) await Bun.sleep(5);
  };
  return { member, line, say, first: await line() };
};
