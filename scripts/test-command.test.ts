import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import manifest from "../package.json";

const root = path.join(import.meta.dir, "..");
const workspaces = manifest.workspaces.flatMap((pattern) => [...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root })].map((file) => path.dirname(file)));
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

test.each(["scripts/bun-pi", "./scripts/bun-pi", "./scripts/bun-pin.test.ts"])("runs the tests whose path contains %s", (part) => {
  const child = Bun.spawnSync([process.execPath, "run", "test", part, "-t", "no such test"], { cwd: root, env: { ...process.env, BUN_OPTIONS: "", FORCE_COLOR: "0" }, timeout: 60_000, killSignal: "SIGKILL" });
  expect(child.stderr.toString()).toContain("Searched 1 file");
});

test.each(workspaces)("the test command in %s runs the named file and fails with it", async (workspace) => {
  const file = path.join(directory, `${workspace.replaceAll(/\W/gu, "-")}.test.ts`);
  await Bun.write(file, 'import { expect, test } from "bun:test";\ntest("fails", () => expect(1).toBe(2));\n');
  const child = Bun.spawnSync([process.execPath, "run", "test", file], { cwd: path.join(root, workspace), env: { ...process.env, BUN_OPTIONS: "", FORCE_COLOR: "0" }, timeout: 60_000, killSignal: "SIGKILL" });
  expect({ exitCode: child.exitCode, failed: child.stderr.toString().match(/^ (\d+) fail$/m)?.[1] }).toEqual({ exitCode: 1, failed: "1" });
});

const stuck = `import { test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
test("never ends", async () => {
  writeFileSync("left", mkdtempSync(path.join(tmpdir(), "left-behind-")));
  await new Promise(() => {});
});
`;

const leavesNothing = async (given: ReadonlyArray<string>, stops: boolean) => {
  const folder = await mkdtemp(path.join(directory, "run-"));
  const [project, temporary] = [path.join(folder, "project"), path.join(folder, "temporary")];
  for (const made of [project, temporary]) mkdirSync(made);
  writeFileSync(path.join(project, "stuck.test.ts"), stuck);
  const run = Bun.spawn([process.execPath, path.join(import.meta.dir, "test.ts"), ...given], {
    cwd: project,
    env: { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary },
    stdio: ["ignore", "ignore", "ignore"],
  });
  const left = path.join(project, "left");
  while (!existsSync(left) || readFileSync(left, "utf8") === "") await Bun.sleep(20);
  if (stops) run.kill("SIGTERM");
  const code = await run.exited;
  expect({ red: code !== 0, inTheRun: readFileSync(left, "utf8").startsWith(temporary), left: readdirSync(temporary) }).toEqual({ red: true, inTheRun: true, left: [] });
};

test("a run leaves no temporary files when a test runs into its time limit", () => leavesNothing(["--timeout", "300"], false));

test.skipIf(process.platform === "win32")("a run leaves no temporary files when somebody stops it", () => leavesNothing([], true));

const listening = (sends: string) => `import { test } from "bun:test";
process.on("SIGTERM", () => undefined);
test("gets a signal", async () => {
  ${sends};
  await Bun.sleep(100);
});
test("comes after it", () => console.log("went on"));
`;

const afterSignal = async (sends: string) => {
  const file = path.join(await mkdtemp(path.join(directory, "signal-")), "signal.test.ts");
  await Bun.write(file, listening(sends));
  const child = Bun.spawnSync([process.execPath, "test", file], { cwd: root, env: { ...process.env, BUN_OPTIONS: "", FORCE_COLOR: "0" }, timeout: 60_000, killSignal: "SIGKILL" });
  return { signal: child.signalCode, wentOn: child.stdout.toString().includes("went on") };
};

test.skipIf(process.platform === "win32")("a run that somebody stops ends at once, also while a test listens for the signal", async () => {
  expect(await afterSignal('process.kill(process.pid, "SIGTERM")')).toEqual({ signal: "SIGTERM", wentOn: false });
});

test("a run goes on after a signal that a test emits itself", async () => {
  expect((await afterSignal('process.emit("SIGTERM")')).wentOn).toBe(true);
});

test.skipIf(process.platform !== "linux")("a run with Bun's own limit of 5 s says so, and a run with another limit does not", async () => {
  const file = path.join(directory, "limit.test.ts");
  await Bun.write(file, 'import { test } from "bun:test";\ntest("passes", () => {});\n');
  const says = (...command: ReadonlyArray<string>) =>
    Bun.spawnSync([process.execPath, ...command, file], { cwd: root, env: { ...process.env, BUN_OPTIONS: "", FORCE_COLOR: "0" }, timeout: 60_000, killSignal: "SIGKILL" }).stderr.toString().includes("Bun ends each test after 5 s here.");
  expect({ alone: says("test"), limited: says("test", "--timeout", "9000"), script: says("run", "test") }).toEqual({ alone: true, limited: false, script: false });
});
