import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildMarker, type Target, targets, version } from "../../apps/engine/src/version.ts";
import { repairText, writeRepair } from "./repair.ts";

const main = path.join(import.meta.dir, "..", "..", "apps", "engine", "src", "main.ts");

const packageName = (target: Target) => {
  const config = (name: string) => JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "apps", "desktop", "src-tauri", name), "utf8")) as { readonly productName?: string };
  const own = target === "linux-x86_64" ? config("tauri.linux.conf.json") : {};
  return own.productName ?? config("tauri.conf.json").productName;
};

const help = async (target: Target) => {
  const child = Bun.spawn([process.execPath, "--define", `OWNMCP_BUILD=${JSON.stringify(buildMarker({ target, id: "r1" }))}`, main, "doctor", "--help"], {
    env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { exitCode, stderr, lines: stdout.split("\n").map((line) => line.trim()) };
};

describe("repair.txt", () => {
  test.each(targets)("for %s holds the release, the target and each line of the engine's doctor --help built for that target", async (target) => {
    const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-repair-"));
    try {
      const file = path.join(directory, "nested", "repair.txt");
      writeRepair(file, target);
      const written = readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
      const shown = await help(target);
      expect({
        exitCode: shown.exitCode,
        stderr: shown.stderr,
        first: written[0],
        keepsData: written.at(-1)?.startsWith("The repair keeps your data in "),
        missingFromHelp: written.filter((line) => !shown.lines.includes(line)),
      }).toEqual({ exitCode: 0, stderr: "", first: `OwnMCP ${version} for ${target}: first repair`, keepsData: true, missingFromHelp: [] });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([
    ["darwin-aarch64", "_1.2.3_aarch64.dmg"],
    ["windows-x86_64", "_1.2.3_x64-setup.exe"],
    ["linux-x86_64", "_1.2.3_amd64.deb"],
  ] as const)("for %s names the package as Tauri writes it", (target, end) => {
    expect(new Set(repairText(target, "1.2.3").match(/\w+_1\.2\.3_[\w.-]+\w/gu))).toEqual(new Set([`${packageName(target)}${end}`]));
  });

  test("refuses a target outside the release", () => {
    expect(() => writeRepair(path.join(tmpdir(), "never", "repair.txt"), "darwin-x86_64")).toThrow('"darwin-x86_64" is no release target.');
  });
});
