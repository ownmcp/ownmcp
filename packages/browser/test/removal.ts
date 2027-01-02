import { renameSync, rmSync } from "node:fs";
import path from "node:path";

const heldCodes = new Set(["EBUSY", "EPERM"]);

const isHeld = (error: unknown): error is Error => process.platform === "win32" && error instanceof Error && "code" in error && heldCodes.has(String(error.code));

const holdersOf = async (directory: string) => {
  const listing = Bun.spawn([process.execPath, path.join(import.meta.dir, "holders.ts"), directory], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000, killSignal: "SIGKILL" });
  const [listed, exitCode] = await Promise.all([listing.stdout.text(), listing.exited]);
  return exitCode === 0 ? listed.trim() || "nobody found" : "not listed";
};

const onceReleased = async (directory: string, act: () => void, releaseMs: number) => {
  const deadline = performance.now() + releaseMs;
  for (;;) {
    try {
      act();
      return;
    } catch (error) {
      if (!isHeld(error)) throw error;
      await Bun.sleep(Math.min(20, Math.max(0, deadline - performance.now())));
      if (performance.now() >= deadline) throw new Error(`${error.message}, still held after ${releaseMs} ms by: ${await holdersOf(directory)}`, { cause: error });
    }
  }
};

export const removeOnceReleased = (directory: string, releaseMs = 10_000) => onceReleased(directory, () => rmSync(directory, { recursive: true, force: true }), releaseMs);

export const renameOnceReleased = (from: string, to: string, releaseMs = 10_000) => onceReleased(path.dirname(from), () => renameSync(from, to), releaseMs);
