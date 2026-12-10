import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { holdersOf, type Row, windowsArgs } from "./processes.ts";

const row = (pid: number, fields: Partial<Row>): Row => ({ pid, name: "chrome", owner: process.getuid?.(), parent: 1, group: pid, created: "1", zombie: false, args: undefined, command: undefined, ...fields });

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
          row(23, { name: "chrome.exe", args: undefined, command: undefined }),
          row(24, { name: "svchost.exe", args: undefined, command: undefined }),
        ],
        "C:\\Users\\a\\AppData\\Local\\dev.ownmcp.desktop\\profile",
      ),
    ).toEqual({ holders: [20, 21], unreadable: [23] });
  });

  test("on macOS the command line names the profile even when its path has spaces", () => {
    const profile = "/Users/a/Library/Application Support/dev.ownmcp.desktop/profile";
    expect(
      held(
        "darwin",
        [
          row(30, { command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${profile} --remote-debugging-pipe` }),
          row(31, { command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${profile.toUpperCase()}` }),
          row(32, { command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/other --app=${profile}` }),
        ],
        profile,
      ),
    ).toEqual({ holders: [30, 31], unreadable: [] });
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

  test("a Windows command line splits like CommandLineToArgvW", () => {
    expect(windowsArgs('a "b c" d\\"e "f\\\\" g""h "i""j"')).toEqual(["a", "b c", 'd"e', "f\\", "gh", 'i"j']);
  });
});
