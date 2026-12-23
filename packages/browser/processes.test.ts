import { describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duration, Effect, Option } from "effect";
import { darwinRows, holdersOf, identityOf, processTable, type Row, windowsArgs, windowsListing, windowsRows } from "./processes.ts";
import { longRunning, withEnvironment } from "./test/support.ts";

const row = (pid: number, fields: Partial<Row>): Row => ({ pid, name: "chrome", owner: process.getuid?.(), parent: 1, group: pid, created: "1", zombie: false, args: undefined, ...fields });

const held = (system: NodeJS.Platform, rows: ReadonlyArray<Row>, profile: string) => {
  const { holders, unreadable } = holdersOf(system, rows, profile);
  return { holders: holders.map((entry) => entry.pid), unreadable: unreadable.map((entry) => entry.pid) };
};

describe("profile holders", () => {
  test("each effective form of the switch holds the profile, the last form wins, and a process of another user holds nothing", () => {
    expect(
      held(
        "linux",
        [
          row(10, { args: ["chrome", "--user-data-dir=/data/profile"] }),
          row(11, { args: ["chrome", "-user-data-dir=/data/profile/"] }),
          row(12, { args: ["chrome", "--user-data-dir=/data/profile", "--user-data-dir=/other"] }),
          row(13, { args: ["chrome", "--user-data-dir=/other", "--load-extension=/data/profile"] }),
          row(14, { args: ["chrome", "--user-data-dir", "/data/profile"] }),
          row(15, { args: ["chrome", "--user-data-dir=/data/Profile"] }),
          ...(process.getuid === undefined ? [] : [row(16, { owner: process.getuid() + 1, args: ["chrome", "--user-data-dir=/data/profile"] })]),
        ],
        "/data/profile",
      ),
    ).toEqual({ holders: [10, 11], unreadable: [] });
  });

  test("on Windows the slash form, a switch name and a path in another case hold the profile", () => {
    const line = (switchText: string) => windowsArgs(`"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "${switchText}" --no-first-run`);
    expect(
      held(
        "win32",
        [
          row(20, { args: line("--user-data-dir=C:\\Users\\a\\AppData\\Local\\dev.ownmcp.desktop\\profile") }),
          row(21, { args: line("/USER-DATA-DIR=c:\\users\\A\\appdata\\local\\DEV.OWNMCP.DESKTOP\\PROFILE\\\\") }),
          row(22, { args: line("--user-data-dir=C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\User Data") }),
          row(23, { name: "chrome.exe", args: undefined }),
          row(24, { name: "svchost.exe", args: undefined }),
        ],
        "C:\\Users\\a\\AppData\\Local\\dev.ownmcp.desktop\\profile",
      ),
    ).toEqual({ holders: [20, 21], unreadable: [23] });
  });

  test("a running process with the profile switch, a path with a space and a trailing URL holds the profile", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ownmcp-holders-"));
    const profile = path.join(root, "Application Support", "profile");
    mkdirSync(profile, { recursive: true });
    const holder = longRunning([`--user-data-dir=${profile}`, "https://example.com/"]);
    try {
      await Bun.sleep(300);
      const { holders, unreadable } = await Effect.runPromise(Effect.map(processTable(), (rows) => holdersOf(process.platform, rows, profile)));
      expect({ holders: holders.map((entry) => entry.pid), unreadable: unreadable.map((entry) => entry.pid).includes(holder.pid) }).toEqual({ holders: [holder.pid], unreadable: false });
    } finally {
      holder.kill("SIGKILL");
      await holder.exited;
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("a symlinked path to the profile holds it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ownmcp-holders-"));
    try {
      const profile = path.join(root, "profile");
      mkdirSync(profile);
      symlinkSync(profile, path.join(root, "link"));
      expect(held("linux", [row(40, { args: ["chrome", `--user-data-dir=${path.join(root, "link")}`] })], profile)).toEqual({ holders: [40], unreadable: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "darwin")("on macOS a cancelled listing stops at the check of a row without arguments, and a cancelled identity check returns nothing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ownmcp-holders-"));
    const exited = longRunning([`--user-data-dir=${path.join(root, "profile")}`]);
    try {
      await Bun.sleep(300);
      const listing = execFileSync("ps", ["-ww", "-o", "pid=,uid=,ppid=,pgid=,stat=,lstart=,command=", "-p", String(exited.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
      exited.kill("SIGKILL");
      await exited.exited;
      const rows = await darwinRows(listing, AbortSignal.abort()).then(
        () => "listed",
        (error: unknown) => (error instanceof Error ? error.name : "failed"),
      );
      const identity = await Effect.runPromise(Effect.timeoutOption(identityOf("darwin", process.pid), Duration.millis(1)));
      expect({ rows, identity: Option.isNone(identity) }).toEqual({ rows: "AbortError", identity: true });
    } finally {
      exited.kill("SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "darwin")("on macOS a process that ends after the listing holds nothing, and a running one still holds the profile", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ownmcp-holders-"));
    const profile = path.join(root, "profile");
    mkdirSync(profile);
    const running = longRunning([`--user-data-dir=${profile}`]);
    const exited = longRunning([`--user-data-dir=${path.join(root, "other")}`]);
    const zombie = longRunning([`--user-data-dir=${path.join(root, "other")}`]);
    try {
      await Bun.sleep(300);
      const listing = execFileSync("ps", ["-ww", "-o", "pid=,uid=,ppid=,pgid=,stat=,lstart=,command=", "-p", [running.pid, exited.pid, zombie.pid].join(",")], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
      exited.kill("SIGKILL");
      await exited.exited;
      zombie.kill("SIGKILL");
      Bun.sleepSync(100);
      const rows = await darwinRows(listing);
      expect({ ...held("darwin", rows, profile), listed: rows.map((row) => row.pid).toSorted((a, b) => a - b) }).toEqual({ holders: [running.pid], unreadable: [], listed: [running.pid, exited.pid, zombie.pid].toSorted((a, b) => a - b) });
    } finally {
      for (const child of [running, exited, zombie]) child.kill("SIGKILL");
      await Promise.all([running.exited, exited.exited, zombie.exited]);
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "win32")("on Windows a Chrome row without a command line holds nothing once that process ends, and stays unreadable while it runs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ownmcp-holders-"));
    const profile = path.join(root, "profile");
    mkdirSync(profile);
    const other = `--user-data-dir=${path.join(root, "other")}`;
    const running = longRunning([`--user-data-dir=${profile}`]);
    const unreadable = longRunning([other]);
    const exited = longRunning([other]);
    const ending = longRunning([other]);
    const reused = longRunning([other]);
    const children = [running, unreadable, exited, ending, reused];
    const kernel = dlopen("kernel32.dll", { OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr }, CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 } }).symbols;
    const handle = kernel.OpenProcess(0x1000, 0, ending.pid);
    try {
      await Bun.sleep(300);
      const pids = new Set(children.map((child) => child.pid));
      const entries = windowsListing().filter((entry) => pids.has(entry.pid));
      const cut = entries.map((entry) => (entry.pid === running.pid ? entry : { ...entry, name: "chrome.exe", line: undefined, created: entry.pid === reused.pid ? String(BigInt(entry.created) + 10_000_000n) : entry.created }));
      for (const child of [exited, ending]) {
        child.kill();
        await child.exited;
      }
      const rows = windowsRows(cut);
      expect({ ...held("win32", rows, profile), listed: rows.map((row) => row.pid).toSorted((a, b) => a - b) }).toEqual({ holders: [running.pid], unreadable: [unreadable.pid], listed: [...pids].toSorted((a, b) => a - b) });
    } finally {
      if (handle) kernel.CloseHandle(handle);
      for (const child of children) child.kill();
      await Promise.all(children.map((child) => child.exited));
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "win32")("on Windows a listing starts no process and holds a long command line in full", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ownmcp-holders-"));
    const profile = path.join(root, "Größe", "profile");
    mkdirSync(profile, { recursive: true });
    const args = [`--user-data-dir=${profile}`, `https://example.com/${"a".repeat(20_000)}`];
    const holder = longRunning(args);
    try {
      await Bun.sleep(300);
      const rows = await Effect.runPromise(processTable());
      const listed = rows.find((row) => row.pid === holder.pid);
      const started = rows.filter((row) => row.parent === process.pid && BigInt(row.created ?? 0) >= BigInt(listed?.created ?? 0));
      expect({ started: started.map((row) => row.name), args: listed?.args?.slice(-2), holders: held("win32", rows, profile).holders }).toEqual({ started: [path.basename(process.execPath)], args, holders: [holder.pid] });
    } finally {
      holder.kill();
      await holder.exited;
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "darwin")("on macOS a listing over 64 MB fails instead of leaving out processes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ownmcp-holders-"));
    try {
      writeFileSync(path.join(root, "ps"), `#!/bin/sh\nexec /usr/bin/head -c ${64 * 1024 * 1024 + 300_000} /dev/zero\n`, { mode: 0o755 });
      const listings = await withEnvironment({ PATH: `${root}${path.delimiter}${process.env["PATH"] ?? ""}` }, () => Promise.all(Array.from({ length: 5 }, () => Effect.runPromise(Effect.match(processTable(), { onFailure: ({ detail }) => detail, onSuccess: (rows) => rows.length })))));
      expect(listings).toEqual(Array.from({ length: 5 }, () => `ps wrote more than ${64 * 1024 * 1024} bytes`));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a Windows command line splits like CommandLineToArgvW", () => {
    expect(windowsArgs('a "b c" d\\"e "f\\\\" g""h "i""j"')).toEqual(["a", "b c", 'd"e', "f\\", "gh", 'i"j']);
  });
});
