import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { Duration, Effect } from "effect";
import { SetupFailed } from "./errors.ts";

export type Row = {
  readonly pid: number;
  readonly name: string | undefined;
  readonly owner: number | undefined;
  readonly parent: number | undefined;
  readonly group: number | undefined;
  readonly created: string | undefined;
  readonly zombie: boolean;
  readonly args: ReadonlyArray<string> | undefined;
};

const vanished = (error: unknown) => error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH");

const readable = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (vanished(error)) throw error;
    return undefined;
  }
};

let bootId: string | undefined;

const linuxBoot = () => (bootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());

const linuxRow = (pid: number): Row | undefined => {
  try {
    const stat = readable(`/proc/${pid}/stat`);
    const cmdline = readable(`/proc/${pid}/cmdline`);
    const status = readable(`/proc/${pid}/status`);
    const owner = status === undefined ? undefined : /^Uid:\s+(\d+)/m.exec(status)?.[1];
    const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
    const args = cmdline?.split("\0");
    if (args?.at(-1) === "") args.pop();
    return {
      pid,
      name: stat?.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
      owner: owner === undefined ? undefined : Number(owner),
      parent: fields?.[1] === undefined ? undefined : Number(fields[1]),
      group: fields?.[2] === undefined ? undefined : Number(fields[2]),
      created: fields?.[19] === undefined ? undefined : `${linuxBoot()}:${fields[19]}`,
      zombie: fields?.[0] === "Z",
      args,
    };
  } catch {
    return undefined;
  }
};

const linuxTable = () =>
  readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => linuxRow(Number(name)) ?? []);

const darwinLine = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}) ?(.*)$/;

const kernArgmax = 8;
const kernProcargs2 = 49;

const openArguments = () => {
  const { sysctl } = dlopen("/usr/lib/libSystem.B.dylib", { sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 } }).symbols;
  const limitName = Int32Array.of(1, kernArgmax);
  const limit = Int32Array.of(0);
  const limitSize = BigUint64Array.of(4n);
  if (sysctl(ptr(limitName), 2, ptr(limit), ptr(limitSize), null, 0n) !== 0) throw new Error("sysctl kern.argmax failed");
  const buffer = Buffer.alloc(limit[0] ?? 0);
  return (pid: number): ReadonlyArray<string> | undefined => {
    const name = Int32Array.of(1, kernProcargs2, pid);
    const size = BigUint64Array.of(BigInt(buffer.length));
    if (sysctl(ptr(name), 3, ptr(buffer), ptr(size), null, 0n) !== 0) return undefined;
    const end = Number(size[0]);
    if (end < 4) return undefined;
    const count = buffer.readInt32LE(0);
    let position = buffer.indexOf(0, 4);
    if (position === -1 || position >= end) return undefined;
    while (position < end && buffer[position] === 0) position++;
    const args: Array<string> = [];
    while (args.length < count) {
      const stop = buffer.indexOf(0, position);
      if (stop === -1 || stop >= end) return undefined;
      args.push(buffer.toString("utf8", position, stop));
      position = stop + 1;
    }
    return args;
  };
};

let darwinArguments: ReturnType<typeof openArguments> | undefined;

const listingBuffer = 64 * 1024 * 1024;

const listed = async (command: string, args: ReadonlyArray<string>, options: { readonly env?: NodeJS.ProcessEnv }, signal: AbortSignal) => {
  const child = Bun.spawn([command, ...args], { ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe", maxBuffer: listingBuffer, signal });
  const [stdout, stderr, code] = await Promise.all([child.stdout.bytes(), child.stderr.text(), child.exited]);
  if (stdout.length > listingBuffer) throw new Error(`${command} wrote more than ${listingBuffer} bytes`);
  if (code === 0) return new TextDecoder().decode(stdout);
  throw Object.assign(new Error(`${command} ended with ${child.signalCode ?? code}: ${stderr.trim()}`), { code });
};

const darwinEnvironment = () => ({ ...process.env, LC_ALL: "C" });

const exitedWith = (error: unknown, code: number) => error instanceof Error && "code" in error && error.code === code;

const endedSince = async (pid: number, created: string | undefined, signal: AbortSignal) => {
  try {
    const [, stat, started] = /^(\S+)\s+(.*)$/.exec((await listed("ps", ["-o", "stat=,lstart=", "-p", String(pid)], { env: darwinEnvironment() }, signal)).trim()) ?? [];
    return stat === undefined || stat.startsWith("Z") || started !== created;
  } catch (error) {
    if (exitedWith(error, 1)) return true;
    throw error;
  }
};

export const darwinRows = async (listing: string, signal: AbortSignal = new AbortController().signal) => {
  const argumentsOf = (darwinArguments ??= openArguments());
  const rows: Array<Row> = [];
  for (const line of listing.split("\n")) {
    const match = darwinLine.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]);
    const created = match[6];
    const args = match[7]?.includes("user-data-dir") ? argumentsOf(pid) : [];
    const ended = args === undefined && (await endedSince(pid, created, signal));
    rows.push({ pid, name: undefined, owner: Number(match[2]), parent: Number(match[3]), group: Number(match[4]), created, zombie: ended || (match[5]?.startsWith("Z") ?? false), args });
  }
  return rows;
};

const darwinTable = async (signal: AbortSignal) =>
  darwinRows(await listed("ps", ["-ww", "-axo", "pid=,uid=,ppid=,pgid=,stat=,lstart=,command="], { env: darwinEnvironment() }, signal), signal);

type WindowsEntry = { readonly pid: number; readonly name: string | undefined; readonly parent: number; readonly created: string; readonly line: string | undefined };

export const windowsArgs = (line: string) => {
  const args: Array<string> = [];
  let current = "";
  let quoted = false;
  let started = false;
  let index = 0;
  while (index < line.length) {
    const character = line[index];
    if (character === "\\") {
      let slashes = 0;
      while (line[index] === "\\") {
        slashes++;
        index++;
      }
      if (line[index] === '"') {
        current += "\\".repeat(Math.floor(slashes / 2));
        if (slashes % 2 === 1) current += '"';
        else quoted = !quoted;
        index++;
      } else current += "\\".repeat(slashes);
      started = true;
    } else if (character === '"') {
      if (quoted && line[index + 1] === '"') {
        current += '"';
        index += 2;
      } else {
        quoted = !quoted;
        index++;
      }
      started = true;
    } else if ((character === " " || character === "\t") && !quoted) {
      if (started) args.push(current);
      current = "";
      started = false;
      index++;
    } else {
      current += character;
      started = true;
      index++;
    }
  }
  if (started) args.push(current);
  return args;
};

const queryLimited = 0x1000;
const invalidParameter = 87;
const stillActive = 259;

const processInformation = 5;
const commandLineInformation = 60;

const openWindows = () => {
  const kernel = dlopen("kernel32.dll", {
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    GetExitCodeProcess: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
    GetProcessTimes: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
  }).symbols;
  const native = dlopen("ntdll.dll", {
    NtQueryInformationProcess: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.u32 },
    NtQuerySystemInformation: { args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.u32 },
  }).symbols;
  const queried = (initial: number, query: (buffer: Buffer, needed: Uint32Array) => number) => {
    for (let size = initial; ; ) {
      const buffer = Buffer.alloc(size);
      const needed = new Uint32Array(1);
      const status = query(buffer, needed);
      if (status === 0) return buffer;
      if ((needed[0] ?? 0) <= size) return status;
      size = (needed[0] ?? 0) + 4096;
    }
  };
  const textAt = (buffer: Buffer, offset: number) => {
    const length = buffer.readUInt16LE(offset);
    if (length === 0) return undefined;
    const start = Number(buffer.readBigUInt64LE(offset + 8) - BigInt(ptr(buffer)));
    return buffer.toString("utf16le", start, start + length);
  };
  const lineOf = (pid: number) => {
    const handle = kernel.OpenProcess(queryLimited, 0, pid);
    if (!handle) return undefined;
    try {
      const line = queried(4096, (buffer, needed) => native.NtQueryInformationProcess(handle, commandLineInformation, ptr(buffer), buffer.length, ptr(needed)));
      return typeof line === "number" ? undefined : textAt(line, 0);
    } finally {
      kernel.CloseHandle(handle);
    }
  };
  const listing = () => {
    const table = queried(1024 * 1024, (buffer, needed) => native.NtQuerySystemInformation(processInformation, ptr(buffer), buffer.length, ptr(needed)));
    if (typeof table === "number") throw new Error(`NtQuerySystemInformation failed with status 0x${table.toString(16)}`);
    const entries: Array<WindowsEntry> = [];
    for (let offset = 0; ; ) {
      const pid = Number(table.readBigUInt64LE(offset + 80));
      const created = table.readBigUInt64LE(offset + 32);
      entries.push({ pid, name: textAt(table, offset + 56), parent: Number(table.readBigUInt64LE(offset + 88)), created: String(created - (created % 10n)), line: lineOf(pid) });
      const next = table.readUInt32LE(offset);
      if (next === 0) return entries;
      offset += next;
    }
  };
  const endedSince = (pid: number, created: string) => {
    const handle = kernel.OpenProcess(queryLimited, 0, pid);
    if (!handle) return kernel.GetLastError() === invalidParameter;
    try {
      const creation = new BigUint64Array(1);
      const unused = new BigUint64Array(1);
      if (kernel.GetProcessTimes(handle, ptr(creation), ptr(unused), ptr(unused), ptr(unused)) && (creation[0] ?? 0n) / 10n !== BigInt(created) / 10n) return true;
      const code = Uint32Array.of(stillActive);
      return kernel.GetExitCodeProcess(handle, ptr(code)) !== 0 && code[0] !== stillActive;
    } finally {
      kernel.CloseHandle(handle);
    }
  };
  return { listing, endedSince };
};

let windows: ReturnType<typeof openWindows> | undefined;

export const windowsListing = () => (windows ??= openWindows()).listing();

export const windowsRows = (entries: ReadonlyArray<WindowsEntry>) => {
  const { endedSince } = (windows ??= openWindows());
  return entries.map(({ pid, name, parent, created, line }): Row => {
    const args = line === undefined ? undefined : windowsArgs(line);
    return { pid, name, owner: undefined, parent, group: undefined, created, zombie: args === undefined && endedSince(pid, created), args };
  });
};

const listedWithin = Duration.seconds(5);

export const processTable = (system: NodeJS.Platform = process.platform) =>
  Effect.tryPromise({
    try: async (signal): Promise<ReadonlyArray<Row>> => (system === "win32" ? windowsRows(windowsListing()) : system === "darwin" ? darwinTable(signal) : linuxTable()),
    catch: (cause) => new SetupFailed({ setup: "the process table", detail: cause instanceof Error ? cause.message : String(cause) }),
  }).pipe(Effect.timeoutOrElse({ duration: listedWithin, orElse: () => Effect.fail(new SetupFailed({ setup: "the process table", detail: `no listing within ${Duration.toSeconds(listedWithin)} s` })) }));

export const identitiesOf = (system: NodeJS.Platform, pids: ReadonlyArray<number>): Effect.Effect<ReadonlyMap<number, string | undefined>> =>
  system === "linux"
    ? Effect.sync(() => new Map(pids.map((pid) => [pid, linuxRow(pid)?.created])))
    : Effect.map(
        Effect.orElseSucceed(
          Effect.tryPromise((signal) => listed("ps", ["-o", "pid=,lstart=", "-p", pids.join(",")], { env: darwinEnvironment() }, signal)),
          () => "",
        ),
        (text) => new Map(Array.from(text.matchAll(/^\s*(\d+)\s+(\S.*\S)\s*$/gm), ([, pid, created]) => [Number(pid), created])),
      );

const pathOf = (system: NodeJS.Platform) => (system === "win32" ? path.win32 : path.posix);

export const canonical = (system: NodeJS.Platform, value: string) => {
  const paths = pathOf(system);
  let resolved = paths.resolve(value);
  try {
    resolved = realpathSync.native(resolved);
  } catch {}
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, "") : resolved;
  return system === "linux" ? trimmed : trimmed.toLowerCase();
};

const switchPattern = (system: NodeJS.Platform) => (system === "win32" ? /^(?:--|-|\/)user-data-dir=(.*)$/is : /^(?:--|-)user-data-dir=(.*)$/s);

export const profilesOf = (system: NodeJS.Platform, row: Row): ReadonlyArray<string> | undefined => {
  if (row.args === undefined) return undefined;
  const pattern = switchPattern(system);
  const last = row.args.slice(1).flatMap((arg) => pattern.exec(arg)?.[1] ?? []).at(-1);
  return last === undefined ? [] : [last];
};

export type Holding = { readonly holders: ReadonlyArray<Row>; readonly unreadable: ReadonlyArray<Row> };

export const holdersOf = (system: NodeJS.Platform, rows: ReadonlyArray<Row>, profile: string): Holding => {
  const target = canonical(system, profile);
  const user = process.getuid?.();
  const holders: Array<Row> = [];
  const unreadable: Array<Row> = [];
  for (const row of rows) {
    if (row.pid === process.pid || row.zombie) continue;
    if (user !== undefined && row.owner !== undefined && row.owner !== user) continue;
    const profiles = profilesOf(system, row);
    if (profiles === undefined) {
      if (row.name === undefined || /chrome/i.test(row.name)) unreadable.push(row);
    }
    else if (profiles.some((value) => canonical(system, value) === target)) holders.push(row);
  }
  return { holders, unreadable };
};
