import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.join(import.meta.dir, "..");
const directory = await mkdtemp(path.join(realpathSync.native(tmpdir()), "test-budget-test-"));
const otherCase = path.join(path.dirname(directory), path.basename(directory).toUpperCase());
const childLimitMs = 30_000;

afterAll(() => rm(directory, { recursive: true, force: true }));

const waits = 'import { test } from "bun:test";\ntest("waits 100 ms", () => Bun.sleep(100));\n';

const run = async (files: Record<string, string>, entries: readonly string[]) => {
  for (const [name, content] of Object.entries(files)) await Bun.write(path.join(directory, name), content);
  const child = Bun.spawnSync([process.execPath, "test", "--timeout", "20", ...entries], {
    cwd: root,
    env: { ...process.env, BUN_OPTIONS: "", FORCE_COLOR: "0" },
    timeout: childLimitMs,
    killSignal: "SIGKILL",
  });
  const output = child.stderr.toString();
  return { exitCode: child.exitCode, passed: output.match(/^ (\d+) pass$/m)?.[1], timedOutAfterMs: output.match(/timed out after (\d+)ms/)?.[1] };
};

describe("the test budget of the repository", () => {
  test("lets a test of every file outlast the timeout of the command line", async () => {
    const entries = ["first.test.ts", "second.test.ts"].map((name) => path.join(directory, name));
    expect(await run({ "first.test.ts": waits, "second.test.ts": waits }, entries)).toEqual({ exitCode: 0, passed: "2", timedOutAfterMs: undefined });
  });

  test.skipIf(!existsSync(otherCase))("holds for a test file that the command line names in another case", async () => {
    expect(await run({ "cased.test.ts": waits }, [path.join(otherCase, "cased.test.ts")])).toEqual({ exitCode: 0, passed: "1", timedOutAfterMs: undefined });
  });

  test("leaves the budget of a file alone when that file imports another test file", async () => {
    const owner = 'import { setDefaultTimeout, test } from "bun:test";\nsetDefaultTimeout(50);\nawait import("./imported.test.ts");\ntest("waits 100 ms", () => Bun.sleep(100));\n';
    expect(await run({ "owner.test.ts": owner, "imported.test.ts": "export const value = 1;\n" }, [path.join(directory, "owner.test.ts")])).toEqual({ exitCode: 1, passed: "0", timedOutAfterMs: "50" });
  });
});
