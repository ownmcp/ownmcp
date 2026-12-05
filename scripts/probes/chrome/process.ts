import { ChildProcess as NodeChild, spawn } from "node:child_process";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { Effect, Exit, Queue, Scope, Stream } from "../../../apps/engine/node_modules/effect/dist/index.js";
import { ChildProcess } from "../../../apps/engine/node_modules/effect/dist/process/index.js";
import { BunServices } from "../../../apps/engine/node_modules/@effect/platform-bun/dist/index.js";

type Pair = "both" | "request";
export type Adapter = "effect" | "direct" | "native";
export const windows = process.platform === "win32";

export interface Owner {
  pid: number;
  refMode: "scope" | "referenced";
  creation: Record<string, unknown>;
  alive(): boolean;
  status(): unknown;
  write(bytes: Uint8Array): Promise<void>;
  fd3PendingBytes(): number | null;
  startReader(onData: (data: Uint8Array) => void, onEnd: (error?: unknown) => void): void;
  closeInput(): void;
  closePipes(): void;
  pipeState(): { fd3Closed: boolean | null; fd4Closed: boolean | null; eof: boolean };
  force(signal: "SIGTERM" | "SIGKILL"): void;
  members(): number | null;
  memberPids(): number[] | null;
  dispose(): Promise<void>;
}

const observed = new Map<number, NodeChild>();
const inheritedEmit = NodeChild.prototype.emit;
NodeChild.prototype.emit = function (this: NodeChild, event: string | symbol, ...args: unknown[]) {
  if (event === "spawn" && this.pid && this.spawnargs.some((value) => value.startsWith("--user-data-dir="))) {
    observed.set(this.pid, this);
  }
  return Reflect.apply(inheritedEmit, this, [event, ...args]) as boolean;
};

export function ps() {
  const result = Bun.spawnSync(["ps", "-ww", "-axo", "pid=,pgid=,stat=,command="]);
  if (result.exitCode !== 0) throw new Error(`ps exited ${result.exitCode}`);
  return result.stdout.toString().split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return match && !match[3].startsWith("Z") ? [{ pid: +match[1], group: +match[2], stat: match[3], command: match[4] }] : [];
  });
}

export async function profileMembers(profile: string): Promise<number[]> {
  const ownsProfile = (command: string) => [" ", '"', "'"].some((suffix) =>
    `${command} `.includes(`--user-data-dir=${profile}${suffix}`));
  if (!windows) return ps().filter(({ command }) => ownsProfile(command)).map(({ pid }) => pid);
  const proc = Bun.spawn([
    "pwsh.exe", "-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe' OR Name = 'bun.exe'\" | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }",
  ], { stderr: "ignore" });
  const responses = (await new Response(proc.stdout).text()).split(/\r?\n/);
  if (await proc.exited !== 0) throw new Error("CIM profile process inventory unavailable");
  return responses.filter(ownsProfile).map((line) => Number(line.split(" ")[0]));
}

function watchNode(child: NodeChild, adapter: "effect" | "direct", pair: Pair) {
  const input = child.stdio[3] as Duplex | null;
  const output = (pair === "both" ? child.stdio[4] : null) as Duplex | null;
  let eof = false;
  input?.on("error", () => {});
  output?.on("error", () => {});
  output?.once("end", () => { eof = true; });
  function closeInput() {
    input?.destroy();
  }
  function closePipes() {
    closeInput();
    output?.destroy();
  }
  const pid = child.pid!;
  return {
    input,
    output,
    markEof: () => { eof = true; },
    owner: {
      pid,
      refMode: adapter === "effect" ? "scope" as const : "referenced" as const,
      creation: {
        groupAtCreation: windows ? null : ps().find((entry) => entry.pid === pid)?.group ?? null,
        windowsJobAtCreation: false,
        observedNodeFds: [input ? 3 : null, output ? 4 : null].filter(Boolean),
      },
      alive: () => child.exitCode === null && child.signalCode === null,
      status: () => ({ code: child.exitCode, signal: child.signalCode }),
      fd3PendingBytes: () => input?.writableLength ?? null,
      closeInput,
      closePipes,
      pipeState: () => ({ fd3Closed: input?.closed ?? null, fd4Closed: output?.closed ?? null, eof }),
      force: (signal: "SIGTERM" | "SIGKILL") => {
        if (windows) {
          if (child.exitCode === null && child.signalCode === null)
            Bun.spawnSync(["taskkill.exe", "/T", "/F", "/PID", String(pid)], { stderr: "ignore", stdout: "ignore" });
        } else {
          if (!ps().some((entry) => entry.group === pid)) return;
          try {
            process.kill(-pid, signal);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
      },
      members: () => windows ? null : ps().filter((entry) => entry.group === pid).length,
      memberPids: () => windows ? null : ps().filter((entry) => entry.group === pid).map((entry) => entry.pid),
      dispose: async () => {
        closePipes();
        observed.delete(pid);
      },
    },
  };
}

export async function launch(
  adapter: Adapter, executable: string, args: string[], pair: Pair = "both",
  options: { suspended?: boolean } = {},
): Promise<Owner> {
  if (adapter === "native") {
    const { launchWindows } = await import("./win.ts");
    const native = launchWindows(executable, args, { oneEnd: pair === "request", suspended: options.suspended });
    if (native.kind === "rejected") throw new Error(native.rejection);
    let timer: ReturnType<typeof setInterval> | undefined;
    return {
      ...native,
      refMode: "referenced",
      creation: {
        windowsJobAtCreation: native.membershipAtCreation,
        jobAtCreation: native.accountingAtCreation,
        inherited: native.inherited,
        parentInJob: native.parentInJob,
      },
      write: async (data) => { native.write(data); },
      fd3PendingBytes: () => null,
      startReader: (onData, onEnd) => {
        timer = setInterval(() => {
          try {
            let data: Uint8Array | null | undefined;
            while ((data = native.read()) instanceof Uint8Array) onData(data);
            if (data === undefined) return;
          } catch (error) {
            clearInterval(timer);
            onEnd(error);
            return;
          }
          clearInterval(timer);
          onEnd();
        }, 5);
      },
      members: () => native.counts().active,
      dispose: async () => {
        clearInterval(timer);
        native.dispose();
      },
    };
  }

  if (adapter === "direct") {
    const child = spawn(executable, args, {
      detached: !windows,
      stdio: pair === "both" ? ["ignore", "ignore", "ignore", "pipe", "pipe"] : ["ignore", "ignore", "ignore", "pipe"],
    });
    await once(child, "spawn");
    const { owner, input, output } = watchNode(child, adapter, pair);
    return {
      ...owner,
      write: (data) => new Promise<void>((resolve, reject) => {
        if (!input) return reject(new Error("Missing fd 3"));
        input.write(data, (error) => error ? reject(error) : resolve());
      }),
      startReader: (onData, onEnd) => {
        output?.on("data", onData);
        output?.once("end", onEnd);
        output?.once("error", onEnd);
      },
    };
  }

  const scope = Scope.makeUnsafe();
  const queue = await Effect.runPromise(Queue.bounded<Uint8Array>(8));
  const closeScope = () => Effect.runPromise(Scope.close(scope, Exit.void));
  try {
    const handle = await Effect.runPromise(ChildProcess.make(executable, args, {
      detached: !windows,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      killSignal: "SIGTERM",
      forceKillAfter: "5 seconds",
      additionalFds: pair === "both"
        ? { fd3: { type: "input" }, fd4: { type: "output" } }
        : { fd3: { type: "input" } },
    }).pipe(Scope.provide(scope), Effect.provide(BunServices.layer)));
    const child = observed.get(handle.pid);
    if (!child) throw new Error(`Bun child spawn event not observed for ${handle.pid}`);
    const { owner, input, markEof } = watchNode(child, adapter, pair);
    const writes = new Map<Uint8Array, { resolve: () => void; reject: (error: unknown) => void }>();
    let inputFailure: unknown;
    const rawWrite = input?.write;
    if (input && rawWrite) {
      input.write = function (this: Duplex, data: Uint8Array, encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) {
        const ack = writes.get(data);
        const complete = (error?: Error | null) => {
          writes.delete(data);
          if (error) ack?.reject(error);
          else ack?.resolve();
          if (typeof encodingOrCallback === "function") encodingOrCallback(error);
          else callback?.(error);
        };
        const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : "utf8";
        return rawWrite.call(this, data, encoding, complete);
      } as typeof input.write;
    }
    let reader: AbortController | undefined;
    const writer = new AbortController();
    const writing = Effect.runPromise(Stream.run(Stream.fromQueue(queue), handle.getInputFd(3)), {
      signal: writer.signal,
    }).catch((error: unknown) => {
      inputFailure = error;
      for (const ack of writes.values()) ack.reject(error);
      writes.clear();
    });
    return {
      ...owner,
      write: (data) => new Promise<void>((resolve, reject) => {
        if (inputFailure) return reject(inputFailure);
        if (!input || input.destroyed) return reject(new Error("Effect fd 3 is already closed"));
        writes.set(data, { resolve, reject });
        if (!Queue.offerUnsafe(queue, data)) {
          writes.delete(data);
          reject(new Error("Effect write queue is full"));
        }
      }),
      startReader: (onData, onEnd) => {
        reader = new AbortController();
        void Effect.runPromise(Stream.runForEach(handle.getOutputFd(4), (data) => Effect.sync(() => onData(data))), {
          signal: reader.signal,
        }).then(() => {
          markEof();
          onEnd();
        }, onEnd);
      },
      dispose: async () => {
        reader?.abort();
        writer.abort();
        await Promise.all([closeScope(), writing]);
        observed.delete(handle.pid);
      },
    };
  } catch (error) {
    await closeScope();
    throw error;
  }
}
