import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const faults: ReadonlyArray<readonly [string, string, string, string]> = [
  ["nothing planted", "supervisor.ts", "const inUse", "const inUse"],
  ["a folder stays in use", "supervisor.ts", "cleared(folder), Effect.sync(() => inUse.delete(folder))", "cleared(folder), Effect.void"],
  ["no repeats", "generation.ts", "onceFree(10, ", "onceFree(0, "],
  ["no line in the log", "supervisor.ts", "Effect.logWarning(`the working folder of an ended bridge worker stays: ${codeOf(cause)}`)", "Effect.void"],
];

test.each(faults)("%s", async (name, file, old, changed) => {
  const at = path.join(import.meta.dir, file);
  const text = readFileSync(at, "utf8");
  expect(text.split(old).length).toBe(2);
  writeFileSync(at, text.replace(old, () => changed));
  try {
    const child = Bun.spawn([process.execPath, "test", "--timeout", "60000", path.join(import.meta.dir, "worker-end.test.ts"), "-t", "goes once a process"], { stdout: "pipe", stderr: "pipe" });
    const told = `${await child.stdout.text()}${await child.stderr.text()}`;
    console.log(`PLANTED ${name}: exit ${await child.exited}\n${told.split("\n").filter((line) => /^\s*[-+] |^\s*\d+ (pass|fail|skip)|^error/u.test(line)).map((line) => `  | ${line}`).join("\n")}`);
  } finally {
    writeFileSync(at, text);
  }
}, 60_000);
