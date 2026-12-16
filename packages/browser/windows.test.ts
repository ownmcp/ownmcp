import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { processTable } from "./processes.ts";
import { clearLeftovers, writeRecord } from "./profile.ts";
import { longRunning, withData } from "./test/support.ts";

describe.skipIf(process.platform !== "win32")("leftovers on Windows", () => {
  test("a leftover with the recorded creation time is ended, and a process with another creation time keeps running", async () => {
    const { terminateCreated } = await import("./windows.ts");
    await withData(async (_, layout) => {
      const leftover = longRunning([`--user-data-dir=${layout.profile}`]);
      const reused = longRunning([]);
      try {
        await Bun.sleep(300);
        const rows = await Effect.runPromise(processTable());
        const createdOf = (pid: number) => rows.find((row) => row.pid === pid)?.created ?? "0";
        await Effect.runPromise(writeRecord(layout, { pid: leftover.pid, created: createdOf(leftover.pid), profile: layout.profile }));
        const cleared = await Effect.runPromise(clearLeftovers(layout));
        const ended = await leftover.exited;
        const spared = terminateCreated(reused.pid, String(BigInt(createdOf(reused.pid)) + 10_000_000n));
        await Bun.sleep(300);
        expect({ cleared, ended, spared, reused: reused.exitCode }).toEqual({ cleared: 1, ended: 1, spared: false, reused: null });
      } finally {
        leftover.kill();
        reused.kill();
        await Promise.all([leftover.exited, reused.exited]);
      }
    });
  }, 60_000);
});
