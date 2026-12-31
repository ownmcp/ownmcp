import { afterAll, expect, test } from "bun:test";
import { cpSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const root = await mkdtemp(path.join(tmpdir(), "bun-version-test-"));

afterAll(() => rm(root, { recursive: true, force: true }));

cpSync(import.meta.dir, path.join(root, "scripts"), { recursive: true, filter: (file) => !file.endsWith(".test.ts") });
for (const folder of ["node_modules", "packages"]) symlinkSync(path.join(import.meta.dir, "..", folder), path.join(root, folder), "junction");

const startedWith = (pinned: string, script: string) => {
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ packageManager: `bun@${pinned}` }));
  const child = Bun.spawnSync([process.execPath, path.join(root, "scripts", script), "no-such-test"], { cwd: root, timeout: 20_000, killSignal: "SIGKILL" });
  return { exitCode: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
};

test.each(["test.ts", "check-boundaries-api.ts"])("%s stops before its work under another Bun than the pinned one, and names both", (script) => {
  expect(startedWith("1.0.0", script)).toEqual({ exitCode: 1, stdout: "", stderr: `This is Bun ${Bun.version}, and package.json pins 1.0.0. Put Bun 1.0.0 first in your PATH.\n` });
});

test("says nothing under the pinned Bun", () => {
  expect(startedWith(Bun.version, "bun-version.ts")).toEqual({ exitCode: 0, stdout: "", stderr: "" });
});
