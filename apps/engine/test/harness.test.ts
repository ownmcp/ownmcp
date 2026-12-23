import { expect, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeOnceReleased } from "../../../packages/browser/test/removal.ts";
import { stopPid } from "./harness.ts";

test("removes a directory right after the harness stops a process whose executable lies there, 3 times", async () => {
  const outcomes: string[] = [];
  for (let round = 0; round < 3; round += 1) {
    const directory = fs.mkdtempSync(path.join(tmpdir(), "ownmcp-release-"));
    const started: ReturnType<typeof Bun.spawn>[] = [];
    try {
      const copy = path.join(directory, path.basename(process.execPath));
      fs.copyFileSync(process.execPath, copy);
      const child = Bun.spawn([copy, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
      started.push(child);
      await stopPid(child.pid);
      outcomes.push(await removeOnceReleased(directory).then(() => (fs.existsSync(directory) ? "resolved with the directory in place" : "removed"), String));
    } finally {
      for (const child of started) {
        child.kill();
        await child.exited;
      }
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        await removeOnceReleased(directory).catch(() => undefined);
      }
    }
  }
  expect(outcomes).toEqual(["removed", "removed", "removed"]);
});

test("the scratch directories of two test files in one bun test run are gone once the run exits", async () => {
  const child = Bun.spawn([process.execPath, "test", "./apps/engine/test/scratch-exit-a.fixture.ts", "./apps/engine/test/scratch-exit-b.fixture.ts"], {
    cwd: path.join(import.meta.dir, "..", "..", ".."),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const directories = [...(stdout + stderr).matchAll(/^scratch: (.+?)\r?$/gm)].map((match) => match[1] ?? "");
  expect({ exitCode, printed: directories.length, left: directories.filter((directory) => fs.existsSync(directory)) }).toEqual({ exitCode: 0, printed: 2, left: [] });
});
