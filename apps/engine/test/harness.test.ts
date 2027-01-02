import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeOnceReleased } from "../../../packages/browser/test/removal.ts";
import { isolatedEnvironment, run, scratch, startDaemon, startOf, stopPid, within } from "./harness.ts";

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

test("stops the process it noted, and leaves a later one with the same number alone", async () => {
  const start = () => Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
  const earlier = start();
  const noted = startOf(earlier.pid);
  await noted;
  await Bun.sleep(1_100);
  const later = start();
  try {
    await stopPid(later.pid, noted);
    await stopPid(earlier.pid, noted);
    await within(earlier.exited, 5_000, "The end of the noted process");
    expect(later.exitCode ?? later.signalCode).toBeNull();
  } finally {
    earlier.kill();
    later.kill();
    await Promise.all([earlier.exited, later.exited]);
  }
});

test.each([
  ["that ends right before SIGTERM", { SIGTERM: "ends and refuses" }, ["SIGTERM"], undefined],
  ["that ends right before SIGKILL", { SIGTERM: "goes on", SIGKILL: "ends and refuses" }, ["SIGTERM", "SIGKILL"], undefined],
  ["that outlives both signals", { SIGTERM: "goes on", SIGKILL: "refuses" }, ["SIGTERM", "SIGKILL"], "after SIGKILL did not happen within 1000 ms."],
])("tells the truth about a process %s", async (_, answers: Readonly<Record<string, string>>, signals, failure) => {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
  const sent: unknown[] = [];
  const { kill } = process;
  const stubbed = spyOn(process, "kill").mockImplementation((pid, name = "SIGTERM") => {
    if (pid !== child.pid || name === 0) return kill.call(process, pid, name);
    sent.push(name);
    const answer = answers[name] ?? "";
    if (answer.startsWith("ends")) kill.call(process, pid, "SIGKILL");
    if (answer.endsWith("refuses")) throw Object.assign(new Error("kill() failed: EPERM"), { code: "EPERM" });
    return true;
  });
  try {
    const outcome = await stopPid(child.pid, startOf(child.pid), 1_000).then(() => undefined, (error: Error) => error.message);
    if (failure === undefined) expect(outcome).toBeUndefined();
    else expect(outcome).toEndWith(failure);
    expect(sent).toEqual(signals);
  } finally {
    stubbed.mockRestore();
    child.kill("SIGKILL");
    await child.exited;
  }
});

test("a passed and a failed test leave no scratch directory to the next test, and one for the whole file is gone after its last test", async () => {
  const child = Bun.spawn([process.execPath, "test", "./scratch.fixture.ts"], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const left: string[] = JSON.parse(/^left: (.+?)\r?$/m.exec(stdout + stderr)?.[1] ?? "[]");
  expect(left.map((directory) => path.basename(directory).replace(/-[^-]+$/, ""))).toEqual(["ownmcp-whole-file"]);
  expect(left.filter((directory) => fs.existsSync(directory))).toEqual([]);
});

test("scratch directories lie in the folder for temporary files of the run, unless its path leaves no room for a socket", () => {
  const short = fs.mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "run-"));
  const long = path.join(short, "a-longer-folder-than-a-socket-allows");
  fs.mkdirSync(long);
  const rootFor = (temporary: string) => {
    const child = Bun.spawnSync([process.execPath, "-e", `import { scratch } from ${JSON.stringify(path.join(import.meta.dir, "harness.ts"))}; console.log(scratch("place"));`], { env: { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary } });
    const made = child.stdout.toString().trim();
    fs.rmSync(made, { recursive: true, force: true });
    return path.dirname(made);
  };
  try {
    expect([rootFor(short), rootFor(long)]).toEqual([short, process.platform === "win32" ? long : "/tmp"]);
  } finally {
    fs.rmSync(short, { recursive: true, force: true });
  }
});

const daemonOf = (source: string) => {
  const directory = scratch("daemon");
  fs.writeFileSync(path.join(directory, "daemon.ts"), source);
  return startDaemon(process.execPath, isolatedEnvironment(), directory);
};

test("a daemon has started once it says that it listens, also when no doctor gets an answer", async () => {
  const daemon = await daemonOf('console.error("listening on a socket"); setTimeout(() => {}, 30_000);');
  await daemon.stop();
  expect((await daemon.ended).log).toBe("listening on a socket\n");
});

test("a daemon that ends by itself hands over its exit code and what it wrote after its start", async () => {
  const daemon = await daemonOf('console.error("listening on a socket"); setTimeout(() => { console.error("broken"); process.exit(3); }, 200);');
  expect(await daemon.ended).toEqual({ exitCode: 3, log: "listening on a socket\nbroken\n" });
});

test("a program ends within its limit, also when a child of it keeps the output open", async () => {
  const directory = scratch("holder");
  const pid = path.join(directory, "pid");
  fs.writeFileSync(path.join(directory, "child.ts"), "setTimeout(() => {}, 20_000);");
  fs.writeFileSync(
    path.join(directory, "parent.ts"),
    `const child = Bun.spawn([process.execPath, "child.ts"], { cwd: import.meta.dir, detached: true, stdio: ["ignore", "inherit", "inherit"] });
await Bun.write(${JSON.stringify(pid)}, String(child.pid));
console.log("started");
setTimeout(() => {}, 20_000);`,
  );
  const ran = await run([process.execPath, "parent.ts"], { cwd: directory, timeoutMs: 3_000 });
  await stopPid(Number(fs.readFileSync(pid, "utf8")));
  expect({ stdout: ran.stdout, ended: ran.ms < 10_000, passed: ran.exitCode === 0 }).toEqual({ stdout: "started\n", ended: true, passed: false });
});
