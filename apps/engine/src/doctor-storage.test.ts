import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { testEngine } from "../test/platform-engine.ts";

const identifier = "dev.ownmcp.desktop";

const placed = (home: string) => {
  if (process.platform === "darwin") return { env: { HOME: home }, data: path.join(home, "Library", "Application Support", identifier) };
  if (process.platform === "win32") return { env: { HOME: home, LOCALAPPDATA: home }, data: path.join(home, identifier) };
  return { env: { HOME: home, XDG_DATA_HOME: path.join(home, "data") }, data: path.join(home, "data", identifier) };
};

const files = {
  "mirror/a/selector.json": JSON.stringify({ generation: "g1", file: path.join("g1", "mirror.db") }),
  "mirror/a/g1/mirror.db": "x".repeat(8192),
  "mirror/a/g1/mirror.db.migration": "y".repeat(4096),
  "mirror/b/g1/mirror.db": "x".repeat(3000),
  "mirror/b/g1/mirror.db.migration": "y".repeat(300),
  "browser/61/profile/Default/Cookies": "v".repeat(700),
  "browser/63/profile/Default/Cookies": "v".repeat(60),
  "browser/orphan/Cookies": "v".repeat(40),
  "profile/Default/Preferences": "{}",
  "staging/download-1.part": "z".repeat(5000),
  "media/photo-1.jpg": "w".repeat(9000),
};

const hashes = (directory: string) => {
  const found: Record<string, string> = {};
  const walk = (current: string) => {
    for (const name of readdirSync(current).toSorted()) {
      const file = path.join(current, name);
      if (statSync(file).isDirectory()) walk(file);
      else found[path.relative(directory, file)] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  };
  walk(directory);
  return found;
};

describe("ownmcp-engine doctor --storage", () => {
  test("reads the installation's storage from disk with the engine stopped, gives no row to a browser folder without an account, marks the live fields unknown and changes no byte", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "ownmcp-doctor-storage-"));
    try {
      const { env, data } = placed(home);
      for (const [name, body] of Object.entries(files)) {
        const file = path.join(data, ...name.split("/"));
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, body);
      }
      const before = hashes(data);
      const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined || key === "XDG_DATA_HOME" ? [] : [[key, value]])));
      const run = async (args: ReadonlyArray<string>) => {
        const child = Bun.spawn([process.execPath, ...testEngine, "doctor", "--storage", ...args], { env: { ...inherited, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
        return { stdout, stderr, exitCode };
      };
      const json = await run(["--json"]);
      expect({ exitCode: json.exitCode, stderr: json.stderr }).toEqual({ exitCode: 0, stderr: "" });
      const report = JSON.parse(json.stdout) as {
        readonly roots: ReadonlyArray<string>;
        readonly destinations: ReadonlyArray<{ readonly quota: unknown; readonly available: unknown }>;
        readonly items: ReadonlyArray<{ readonly file: string; readonly category: string; readonly account?: string; readonly apparent: unknown; readonly payload: unknown }>;
        readonly leases: unknown;
        readonly accounts: ReadonlyArray<{ readonly selector: string; readonly apparent: number }>;
        readonly other: { readonly apparent: number };
        readonly selections: ReadonlyArray<{ readonly id: unknown; readonly account: string; readonly apparent: number; readonly releases: unknown }>;
        readonly notes: ReadonlyArray<string>;
      };
      const categoryOf = (name: string) => report.items.find((item) => item.file === path.join(...name.split("/")))?.category;
      expect({
        roots: report.roots,
        database: report.items.find((item) => item.file === path.join("mirror", "a", "g1", "mirror.db"))?.payload,
        copy: categoryOf("mirror/a/g1/mirror.db.migration"),
        browser: report.items.flatMap(({ file, category, account, apparent }) => (file.startsWith("browser") ? [{ category, account, apparent }] : [])),
        media: categoryOf("media/photo-1.jpg"),
        quota: report.destinations.map(({ quota }) => quota),
        available: report.destinations.map(({ available }) => typeof available),
        leases: report.leases,
      }).toEqual({
        roots: ["mirror", "profile", "staging", "media"],
        database: { unknown: "storeClosed" },
        copy: "migrationCopy",
        browser: [
          { category: "profile", account: "a", apparent: 700 },
          { category: "profile", account: undefined, apparent: 60 },
          { category: "profile", account: undefined, apparent: 40 },
        ],
        media: "media",
        quota: [{ unknown: "engineStopped" }],
        available: ["number"],
        leases: { unknown: "engineStopped" },
      });
      const ofA = Buffer.byteLength(files["mirror/a/selector.json"]) + 8192 + 700;
      expect({
        accounts: report.accounts.map(({ selector, apparent }) => [selector, apparent]),
        other: report.other.apparent,
        selections: report.selections.map(({ id, account, apparent, releases }) => ({ id, account, apparent, releases })),
      }).toEqual({
        accounts: [["a", ofA], ["b", 3300]],
        other: 60 + 40 + 2 + 5000 + 9000,
        selections: [{ id: { unknown: "engineStopped" }, account: "a", apparent: 4096, releases: { unknown: "engineStopped" } }],
      });
      const plain = await run([]);
      const lines = plain.stdout.trimEnd().split("\n");
      expect({
        exitCode: plain.exitCode,
        destination: plain.stdout.startsWith("destination "),
        database: lines.includes("  database: 2 files"),
        rows: lines.flatMap((line) => /^((?:account|copy|other) .*?): apparent (\d+), /u.exec(line)?.slice(1, 3).join(" ") ?? []),
        releases: lines.filter((line) => line.endsWith("releases unknown (engineStopped)")).length,
        notes: lines.slice(-report.notes.length),
      }).toEqual({
        exitCode: 0,
        destination: true,
        database: true,
        rows: [`account a ${ofA}`, "account b 3300", "other files 14102", "copy to reclaim in account a 4096"],
        releases: 1,
        notes: [...report.notes],
      });
      expect(hashes(data)).toEqual(before);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
