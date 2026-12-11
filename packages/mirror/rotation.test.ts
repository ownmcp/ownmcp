import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Exit } from "effect";
import { copyFiles } from "./migrate.ts";
import { type RotationStep, selected, selectorName } from "./rotation.ts";
import { limitedVolumes, onVolume, scratch } from "./test/support.ts";

const child = path.join(import.meta.dir, "test", "rotation-child.ts");

const run = async (root: string, step: string, kill = "none", away?: string) => {
  const spawned = Bun.spawn([process.execPath, child, root, step, kill, ...(away === undefined ? [] : [away])], { stdout: "pipe", stderr: "inherit" });
  const watchdog = setInterval(() => process.stderr.write(`[probe parent] ${step} child ${spawned.pid} still running, exitCode ${spawned.exitCode}, killed ${spawned.killed}\n`), 15000);
  const [stdout, code] = await Promise.all([new Response(spawned.stdout).text(), spawned.exited]).finally(() => clearInterval(watchdog));
  const stderr = "";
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
  ["renamed", after],
  ["published", after],
  ["removed", after],
];

describe("key rotation with selector publication", () => {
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

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a selector in an account directory that cannot be searched fails the read instead of reading as no selector", async () => {
    await scratch(async (root) => {
      const directory = path.join(root, "a");
      mkdirSync(directory);
      writeFileSync(path.join(directory, selectorName), JSON.stringify({ generation: "g2", file: path.join("g2", "mirror.db") }));
      chmodSync(directory, 0o000);
      try {
        expect(Exit.isFailure(await Effect.runPromise(Effect.exit(selected(directory))))).toBe(true);
      } finally {
        chmodSync(directory, 0o700);
      }
      expect((await Effect.runPromise(selected(directory)))?.generation).toBe("g2");
    });
  });

  test.skipIf(process.platform === "win32")("a restart after a kill between the selector rename and the directory sync removes no pair while the directory cannot be synced, and settles on the new pair once it can", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      const killed = await run(root, "rotate", "renamed");
      expect(killed.stdout).toContain("killed-after-renamed");
      const directory = path.join(root, "a");
      chmodSync(directory, 0o300);
      const sealed = await run(root, "check");
      chmodSync(directory, 0o700);
      const keys = Object.keys(JSON.parse(readFileSync(path.join(root, "vault.json"), "utf8")) as Record<string, string>).filter((ref) => ref.startsWith("a/"));
      expect({ failed: sealed.code !== 0, g1: existsSync(path.join(directory, "g1", "mirror.db")), g2: existsSync(path.join(directory, "g2", "mirror.db")), keys: keys.toSorted() }).toEqual({ failed: true, g1: true, g2: true, keys: ["a/g1", "a/g2"] });
      expect(await report(root)).toEqual({ recovered: ["g2"], ...after });
    });
  });

  test.skipIf(process.platform === "win32")("after a rotation fails its directory sync, connect and a write are refused until recovery settles the pending rotation on the new pair", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      const sealed = await run(root, "sealed");
      expect(sealed.last).toBe(JSON.stringify({ rotated: "RotationFailed", connected: "StoreRetired", write: "StoreRetired" }));
      expect(await report(root)).toEqual({ recovered: ["g2"], ...after });
    });
  });

  test.skipIf(process.platform === "win32")("after a rotation fails its directory sync, a migration of the old generation runs but does not reopen it, and a write is refused until recovery", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      expect((await run(root, "sealed-migrate")).last).toBe(JSON.stringify({ rotated: "RotationFailed", migrated: "StoreRetired", write: "StoreRetired" }));
      expect(await report(root)).toEqual({ recovered: ["g2"], ...after });
    });
  });

  test.skipIf(process.platform === "win32")("after a rotation fails its directory sync, an erase is refused before it records an intent or removes a file, and recovery settles on the new pair", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      expect((await run(root, "sealed-erase")).last).toBe(JSON.stringify({ rotated: "RotationFailed", erased: "StoreRetired", erasure: null }));
      expect({ g1: existsSync(path.join(root, "a", "g1", "mirror.db")), g2: existsSync(path.join(root, "a", "g2", "mirror.db")) }).toEqual({ g1: true, g2: true });
      expect(await report(root)).toEqual({ recovered: ["g2"], ...after });
    });
  });

  test.skipIf(process.platform === "win32")("recovery settles every account apart, so a failure on A leaves B's pending rotation settled", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      expect((await run(root, "rotate", "renamed")).stdout).toContain("killed-after-renamed");
      expect((await run(root, "rotate-b", "renamed")).stdout).toContain("killed-after-renamed");
      const directory = path.join(root, "a");
      chmodSync(directory, 0o300);
      const sealed = await run(root, "check");
      chmodSync(directory, 0o700);
      const keys = Object.keys(JSON.parse(readFileSync(path.join(root, "vault.json"), "utf8")) as Record<string, string>).toSorted();
      expect({ failed: sealed.code !== 0, a: [existsSync(path.join(directory, "g1", "mirror.db")), existsSync(path.join(directory, "g2", "mirror.db"))], b: [existsSync(path.join(root, "b", "g1", "mirror.db")), existsSync(path.join(root, "b", "g2", "mirror.db"))], keys }).toEqual({
        failed: true,
        a: [true, true],
        b: [false, true],
        keys: ["a/g1", "a/g2", "b/g2"],
      });
      expect(await report(root)).toEqual({ recovered: ["g2"], ...after });
    });
  });

  test("a rotation refused growth for its export creates no key or file and leaves the old pair serving", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      expect((await run(root, "refused")).last).toBe(JSON.stringify({ rotated: "StorageFull" }));
      expect(await report(root)).toEqual({ recovered: [], ...before });
    });
  });

  for (const [limit, base] of limitedVolumes) {
    test.skipIf(base === undefined)(`a rotation whose ${limit} runs out after its grant fails with StorageFull on the ${limit} and leaves the old pair serving`, async () => {
      await scratch((root) => onVolume(base, async (away) => {
        expect((await run(root, "seed")).code).toBe(0);
        expect(JSON.parse((await run(root, "exhausted", "none", away)).last)).toEqual({ rotated: "StorageFull", failure: { _tag: "StorageFull", store: "the mirror of account a", limit } });
        expect(await report(root)).toEqual({ recovered: [], ...before });
      }));
    });
  }

  test("a completed rotation also removes the migration copy and partial export of the old generation", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      const copies = copyFiles(path.join(root, "a", "g1", "mirror.db"));
      for (const file of copies) writeFileSync(file, "copy bytes");
      expect((await run(root, "rotate")).last).toBe(JSON.stringify({ rotated: "success" }));
      expect(copies.filter((file) => existsSync(file)).map((file) => path.basename(file))).toEqual([]);
    });
  });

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
