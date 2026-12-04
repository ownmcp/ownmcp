import { afterAll, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.join(import.meta.dir, "..");
const directory = await mkdtemp(path.join(realpathSync.native(tmpdir()), "test-command-test-"));
const beyondBunDefaultMs = 5_100;

afterAll(() => rm(directory, { recursive: true, force: true }));

const waits = `import { test } from "bun:test";\ntest("waits ${beyondBunDefaultMs} ms", () => Bun.sleep(${beyondBunDefaultMs}));\n`;

const runRootTest = async (...filters: string[]) => {
  for (const name of ["first.test.ts", "second.test.ts"]) await Bun.write(path.join(directory, name), waits);
  const child = Bun.spawnSync([process.execPath, "run", "--cwd", root, "test", ...filters], {
    env: { ...process.env, BUN_OPTIONS: "", FORCE_COLOR: "0" },
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  const output = child.stderr.toString();
  return { exitCode: child.exitCode, passed: output.match(/^ (\d+) pass$/m)?.[1], timedOut: /timed out after/.test(output) };
};

describe("the root test command", () => {
  test("gives a test in each of two files more time than Bun's default", async () => {
    expect(await runRootTest(directory)).toEqual({ exitCode: 0, passed: "2", timedOut: false });
  });

  test("lets a caller's own timeout win", async () => {
    expect(await runRootTest("--timeout", "50", directory)).toEqual({ exitCode: 1, passed: "0", timedOut: true });
  });
});
