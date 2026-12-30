import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { undeletable } from "../../../packages/browser/test/support.ts";
import { testEngine } from "../test/platform-engine.ts";

const identifier = "dev.ownmcp.desktop";

const placed = (home: string) => {
  if (process.platform === "darwin") return { env: { HOME: home }, data: path.join(home, "Library", "Application Support", identifier) };
  if (process.platform === "win32") return { env: { HOME: home, LOCALAPPDATA: home }, data: path.join(home, identifier) };
  return { env: { HOME: home, XDG_DATA_HOME: path.join(home, "data") }, data: path.join(home, "data", identifier) };
};

const hashes = (directory: string) => {
  const found: Record<string, string> = {};
  const walk = (current: string) => {
    if (!existsSync(current)) return;
    for (const name of readdirSync(current).toSorted()) {
      const file = path.join(current, name);
      if (statSync(file).isDirectory()) walk(file);
      else found[path.relative(directory, file)] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  };
  walk(directory);
  return found;
};

const write = (root: string, files: Readonly<Record<string, string>>) => {
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, ...name.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
};

const fenceHolder = path.join(import.meta.dir, "..", "test", "fence-holder.ts");

const holdFence = async (data: string) => {
  const holder = Bun.spawn([process.execPath, fenceHolder, data], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const line = new TextDecoder().decode((await holder.stdout.getReader().read()).value);
  return { holder, taken: line.trim() };
};

const linesUntil = async (stream: ReadableStream<Uint8Array>, marker: string, within: number) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  const deadline = Date.now() + within;
  while (!seen.includes(marker)) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const next = await Promise.race([reader.read(), Bun.sleep(left).then(() => undefined)]);
    if (next === undefined || next.done) break;
    seen += decoder.decode(next.value, { stream: true });
  }
  reader.releaseLock();
  return seen.includes(marker);
};

describe("ownmcp-engine doctor --reset", () => {
  test("a bare reset returns the usage, the browser profile reset waits for a holder and then clears only the product profile", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "ownmcp-doctor-reset-"));
    try {
      const { env, data } = placed(home);
      const everyday = path.join(home, "everyday-chrome");
      write(data, {
        "profile/Default/Cookies": "session of site a; session of site b",
        "profile/Default/Preferences": "{}",
        "mirror/a/selector.json": "{}",
        "apps/records.json": "{}",
        "capture/a.json": "{}",
        "dispatch/journal.db": "journal",
        "browser/generations/a/crash-dumps/kept.txt": "generation canary",
        "browser/chrome.json": "record canary",
        "engine.fence": "",
      });
      write(everyday, { "Default/Cookies": "everyday marker" });
      const kept = () => ({ data: Object.fromEntries(Object.entries(hashes(data)).filter(([name]) => !name.startsWith("profile"))), everyday: hashes(everyday) });
      const before = { all: hashes(data), kept: kept() };
      const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined || key === "XDG_DATA_HOME" ? [] : [[key, value]])));
      const doctor = async (args: ReadonlyArray<string>) => {
        const child = Bun.spawn([process.execPath, ...testEngine, "doctor", ...args], { env: { ...inherited, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
        return { stdout, stderr, exitCode };
      };
      const bare = await doctor(["--reset"]);
      expect({ exitCode: bare.exitCode !== 0, usage: bare.stderr.includes("--reset"), files: hashes(data) }).toEqual({ exitCode: true, usage: true, files: before.all });
      const holder = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "..", "..", "packages", "browser", "test", "idle.ts"), `--user-data-dir=${path.join(data, "profile")}`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      try {
        await Bun.sleep(300);
        const held = await doctor(["--reset=browser-profile"]);
        expect({ exitCode: held.exitCode, stdout: held.stdout.split("\n").filter(Boolean), files: hashes(data) }).toEqual({
          exitCode: 1,
          stdout: [`profile: ${path.join(data, "profile")}`, `pending: a process still holds the profile ${path.join(data, "profile")}. Quit OwnMCP and every Chrome on it, then run the reset again.`],
          files: before.all,
        });
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
      }
      const cleared = await doctor(["--reset=browser-profile"]);
      expect({ exitCode: cleared.exitCode, stdout: cleared.stdout.split("\n").filter(Boolean), profile: existsSync(path.join(data, "profile")), kept: kept() }).toEqual({
        exitCode: 0,
        stdout: [`profile: ${path.join(data, "profile")}`, "cleared: every sign-in held in the listed profiles"],
        profile: false,
        kept: before.kept,
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);

  test.skipIf(process.getuid?.() === 0)("a file that cannot be deleted leaves the reset incomplete, the output names the profile and the next step, and a second reset finishes", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "ownmcp-doctor-reset-"));
    try {
      const { env, data } = placed(home);
      const [a, b, legacy] = [accountLayout(data, "a").profile, accountLayout(data, "b").profile, path.join(data, "profile")];
      for (const profile of [a, b, legacy]) write(profile, { "Default/Network/Cookies": "session canary" });
      const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined || key === "XDG_DATA_HOME" ? [] : [[key, value]])));
      const reset = async () => {
        const child = Bun.spawn([process.execPath, ...testEngine, "doctor", "--reset=browser-profile"], { env: { ...inherited, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
        return { exitCode, stdout: stdout.split("\n").filter(Boolean).slice(3).map((line) => line.replace(/fully deleted \([A-Z]+\)/, "fully deleted (CODE)")), stderr, left: [a, b, legacy].map((profile) => existsSync(profile)) };
      };
      const release = await undeletable(path.join(b, "Default", "Network", "Cookies"));
      try {
        expect(await reset()).toEqual({
          exitCode: 1,
          stdout: [`incomplete: the profile ${b} is not fully deleted (CODE). Some sign-ins may already be deleted. Close every program that uses the profile and check that you are allowed to delete it, then run the reset again.`],
          stderr: "",
          left: [false, true, true],
        });
      } finally {
        await release();
      }
      expect(await reset()).toEqual({ exitCode: 0, stdout: ["cleared: every sign-in held in the listed profiles"], stderr: "", left: [false, false, false] });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);

  test("an engine that holds the engine fence but answers no status call leaves the reset pending, and the profile stays", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "ownmcp-doctor-reset-"));
    try {
      const { env, data } = placed(home);
      write(data, { "profile/Default/Cookies": "session of site a" });
      const before = hashes(path.join(data, "profile"));
      const { holder, taken } = await holdFence(data);
      try {
        const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined || key === "XDG_DATA_HOME" ? [] : [[key, value]])));
        const child = Bun.spawn([process.execPath, ...testEngine, "doctor", "--reset=browser-profile"], { env: { ...inherited, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [stdout, exitCode] = await Promise.all([child.stdout.text(), child.exited]);
        expect({ taken, exitCode, stdout: stdout.split("\n").filter(Boolean), files: hashes(path.join(data, "profile")) }).toEqual({
          taken: "Taken",
          exitCode: 1,
          stdout: [`profile: ${path.join(data, "profile")}`, "pending: the engine is running or stopping. Quit OwnMCP, then run the reset again."],
          files: before,
        });
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);

  test("an engine start waits while a reset holds the engine fence, and listens once the fence is free", async () => {
    const home = await mkdtemp(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-fence-"));
    try {
      const { env, data } = placed(home);
      const { holder, taken } = await holdFence(data);
      const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined || key === "XDG_DATA_HOME" ? [] : [[key, value]])));
      const daemon = Bun.spawn([process.execPath, ...testEngine, "daemon"], { env: { ...inherited, ...env }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
      try {
        const listenedWhileHeld = await linesUntil(daemon.stderr, "listening on ", 3000);
        holder.kill("SIGKILL");
        await holder.exited;
        const listenedAfter = await linesUntil(daemon.stderr, "listening on ", 15_000);
        expect({ taken, listenedWhileHeld, listenedAfter }).toEqual({ taken: "Taken", listenedWhileHeld: false, listenedAfter: true });
      } finally {
        holder.kill("SIGKILL");
        daemon.kill("SIGTERM");
        await daemon.exited;
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);
});
