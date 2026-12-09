import { describe, expect, test } from "bun:test";
import path from "node:path";
import type { RotationStep } from "./rotation.ts";
import { scratch } from "./test/support.ts";

const child = path.join(import.meta.dir, "test", "rotation-child.ts");

const run = async (root: string, step: string, kill = "none") => {
  const spawned = Bun.spawn([process.execPath, child, root, step, kill], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(spawned.stdout).text(), new Response(spawned.stderr).text(), spawned.exited]);
  return { code, stdout, stderr, last: stdout.trim().split("\n").at(-1) ?? "" };
};

const report = async (root: string) => {
  const checked = await run(root, "check");
  expect(checked.code).toBe(0);
  return JSON.parse(checked.last) as unknown;
};

const before = { selector: null, marker: true, late: null, files: { g1: true, g2: false }, credentials: { g1: true, g2: false }, oldKeyOnNew: null, b: true };
const after = { selector: "g2", marker: true, late: null, files: { g1: false, g2: true }, credentials: { g1: false, g2: true }, oldKeyOnNew: "KeyRejected", b: true };

const cases: ReadonlyArray<readonly [RotationStep, typeof before | typeof after]> = [
  ["credential", before],
  ["exported", before],
  ["reopened", before],
  ["verified", before],
  ["published", after],
  ["removed", after],
];

describe("key rotation with selector publication (row 1467)", () => {
  for (const [step, expected] of cases) {
    test(`a rotation killed after ${step} serves the ${expected.selector === null ? "old" : "new"} pair after the restart and removes the other pair`, async () => {
      await scratch(async (root) => {
        expect((await run(root, "seed")).code).toBe(0);
        const killed = await run(root, "rotate", step);
        expect(killed.code).not.toBe(0);
        expect(killed.stdout).toContain(`killed-after-${step}`);
        expect(await report(root)).toEqual({ recovered: [expected.selector ?? "g1"], ...expected });
      });
    });
  }

  test("a completed rotation serves the new pair, the old key fails on the new file, and a change acknowledged before a kill with the WAL open survives the restart", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      const rotated = await run(root, "rotate");
      expect(rotated.last).toBe(JSON.stringify({ rotated: "success" }));
      const written = await run(root, "write");
      expect(written.code).not.toBe(0);
      expect(written.stdout).toContain("written");
      expect(await report(root)).toEqual({ recovered: [], ...after, late: "late change zebra" });
    });
  });
});
