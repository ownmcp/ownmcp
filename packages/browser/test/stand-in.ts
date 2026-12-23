import { spawn } from "node:child_process";
import { createReadStream, type ReadStream, writeSync } from "node:fs";
import path from "node:path";

type Transport = {
  readonly write: (text: string) => void;
  readonly listen: (onData: (text: string) => void, onEnd: () => void) => void;
  readonly closeRequests: () => void;
  readonly holdRequests: () => void;
};

const fileDescriptors = (): Transport => {
  let requests: ReadStream | undefined;
  return {
    write: (text) => writeSync(4, text),
    listen: (onData, onEnd) => {
      requests = createReadStream("", { fd: 3 })
        .on("data", (chunk) => onData(chunk.toString()))
        .on("end", onEnd);
    },
    closeRequests: () => requests?.destroy(),
    holdRequests: () => requests?.pause(),
  };
};

const pipeHandles = async (argument: string): Promise<Transport> => {
  const { dlopen, FFIType: T, ptr } = await import("bun:ffi");
  const kernel = dlopen("kernel32.dll", {
    CloseHandle: { args: [T.ptr], returns: T.i32 },
    PeekNamedPipe: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr, T.ptr], returns: T.i32 },
    ReadFile: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
    WriteFile: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
  }).symbols;
  const [input = 0n, output = 0n] = argument.slice(argument.indexOf("=") + 1).split(",").map(BigInt);
  let closed = false;
  let held = false;
  return {
    write: (text) => {
      const data = Buffer.from(text);
      const written = Uint32Array.of(0);
      kernel.WriteFile(output, ptr(data), data.length, ptr(written), null);
    },
    listen: (onData, onEnd) => {
      const poll = () => {
        if (closed || held) return;
        const pending = Uint32Array.of(0);
        if (!kernel.PeekNamedPipe(input, null, 0, null, ptr(pending), null)) return onEnd();
        if (pending[0]) {
          const data = Buffer.alloc(pending[0]);
          const received = Uint32Array.of(0);
          kernel.ReadFile(input, ptr(data), data.length, ptr(received), null);
          onData(data.subarray(0, received[0]).toString());
        }
        setTimeout(poll, 5);
      };
      poll();
    },
    closeRequests: () => {
      closed = true;
      kernel.CloseHandle(input);
    },
    holdRequests: () => {
      held = true;
    },
  };
};

const mode = process.env["STAND_IN_MODE"] ?? path.basename(process.execPath, ".exe").replace(/^chrome-/, "");
const handles = process.argv.find((argument) => argument.startsWith("--remote-debugging-io-pipes="));
const self = handles === undefined ? [process.execPath, import.meta.path] : [process.execPath];
const obedient = mode === "obedient" || mode === "lingering" || mode === "leaves-zombie";
const zombieLeftInGroup = "my $browser = shift; fork or exit; setpgrp 0, 0; select undef, undef, undef, 0.05 while getppid == $browser; sleep 15";

if (process.argv.includes("--stand-in-helper")) {
  const parent = process.ppid;
  process.on("SIGTERM", () => {
    if (mode !== "ignores-terminate") process.exit(0);
  });
  const watch = setInterval(() => {
    if (!obedient) return;
    try {
      process.kill(parent, 0);
    } catch {
      clearInterval(watch);
      if (mode === "lingering") setTimeout(() => process.exit(0), 2000);
      else process.exit(0);
    }
  }, 50);
} else {
  const transport = handles === undefined ? fileDescriptors() : await pipeHandles(handles);
  const [program = process.execPath, ...rest] = [...self, "--stand-in-helper", ...process.argv.slice(2).filter((argument) => argument !== handles)];
  if (mode === "leaves-zombie") Bun.spawn(["perl", "-e", zombieLeftInGroup, String(process.pid), ...rest], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  else if (mode === "lingering") spawn(program, rest, { detached: true, stdio: "ignore", env: process.env }).unref();
  else if (mode !== "closes-requests") Bun.spawn([program, ...rest], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: process.env }).unref();
  const reply = (message: unknown) => transport.write(`${JSON.stringify(message)}\0`);
  let held = "";
  transport.listen(
    (chunk) => {
      held += chunk;
      for (let end = held.indexOf("\0"); end !== -1; end = held.indexOf("\0")) {
        const request = JSON.parse(held.slice(0, end)) as { readonly id: number; readonly method: string };
        held = held.slice(end + 1);
        if (request.method === "Browser.getVersion") {
          if (mode === "oversized") transport.write("x".repeat(2 * 1024 * 1024));
          else {
            reply({ method: "Target.targetCreated", params: { targetInfo: { type: "browser" } } });
            reply({ id: request.id, result: { product: "Chrome/158.0.0.0", revision: "@0", protocolVersion: "1.3" } });
            if (mode === "closes-requests") transport.closeRequests();
            if (mode === "holds-requests") transport.holdRequests();
          }
        } else if (request.method === "Browser.close") {
          if (obedient) {
            reply({ id: request.id, result: {} });
            process.exit(0);
          }
          if (mode === "exits-without-reply") setTimeout(() => process.exit(0), 500);
        } else reply({ id: request.id, error: { message: `${request.method} is not served` } });
      }
    },
    () => {
      if (obedient) process.exit(0);
    },
  );
  process.on("SIGTERM", () => {
    if (mode !== "ignores-terminate") process.exit(0);
  });
  setInterval(() => {}, 1000);
}
