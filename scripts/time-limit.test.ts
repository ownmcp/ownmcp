import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const directory = await mkdtemp(path.join(realpathSync.native(tmpdir()), "time-limit-test-"));

afterAll(() => rm(directory, { recursive: true, force: true }));

const limited = async (name: string, seconds: number, source: string) => {
  const file = path.join(directory, `${name}.ts`);
  await Bun.write(file, source);
  const child = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "time-limit.ts"), String(seconds), process.execPath, file], { timeout: 50_000 });
  const output = child.stdout.toString();
  const warning = new RegExp(String.raw`^::warning::.* was not done after ${seconds} s, attempt \d of 3\.$`, "gmu");
  const error = new RegExp(String.raw`^::error::.* was not done after 3 attempts of ${seconds} s\.$`, "mu");
  return { status: child.exitCode, warnings: output.match(warning)?.length ?? 0, error: error.test(output) };
};

const runs = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const hangsOnce = (record: string) => `
import { existsSync, writeFileSync } from "node:fs";
const record = ${JSON.stringify(record)};
if (!existsSync(record)) {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });
  writeFileSync(record, String(child.pid));
  setInterval(() => {}, 1000);
}
`;

describe("the time limit of a command", () => {
  test("ends a command that hangs together with its child, and tries it again", async () => {
    const record = path.join(directory, "child");
    expect(await limited("hangs-once", 3, hangsOnce(record))).toEqual({ status: 0, warnings: 1, error: false });
    const child = Number(readFileSync(record, "utf8"));
    for (const deadline = Date.now() + 5_000; runs(child) && Date.now() < deadline; ) await Bun.sleep(20);
    expect(runs(child)).toBe(false);
  });

  test("fails with the reason after three attempts", async () => {
    expect(await limited("hangs", 0.5, "setInterval(() => {}, 1000);")).toEqual({ status: 1, warnings: 3, error: true });
  });

  test("gives back the status of a command that ends, without another attempt", async () => {
    expect(await limited("ends", 3, "process.exit(7);")).toEqual({ status: 7, warnings: 0, error: false });
  });
});
