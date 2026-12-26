import { rmSync } from "node:fs";
import path from "node:path";

const heldCodes = new Set(["EBUSY", "EPERM"]);

const isHeld = (error: unknown): error is Error => process.platform === "win32" && error instanceof Error && "code" in error && heldCodes.has(String(error.code));

const processesIn = async (directory: string) => {
  const listing = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", 'Get-Process | Where-Object { $_.Path -and $_.Path.IndexOf($env:HELD_FOLDER, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { "$($_.Id) $($_.Path)" }'], {
    env: { ...process.env, HELD_FOLDER: `\\${path.basename(directory)}\\` },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  const [listed, exitCode] = await Promise.all([listing.stdout.text(), listing.exited]);
  return exitCode === 0 ? listed.trim() || "none" : "not listed";
};

export const removeOnceReleased = async (directory: string, releaseMs = 10_000) => {
  const deadline = performance.now() + releaseMs;
  for (;;) {
    try {
      rmSync(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!isHeld(error)) throw error;
      await Bun.sleep(Math.min(20, Math.max(0, deadline - performance.now())));
      if (performance.now() >= deadline) throw new Error(`${error.message}, still held after ${releaseMs} ms, processes whose executable lies there: ${await processesIn(directory)}`, { cause: error });
    }
  }
};
