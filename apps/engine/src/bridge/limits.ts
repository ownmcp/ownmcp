export const limits = {
  frameBytes: 1024 * 1024,
  pieceBytes: 512 * 1024,
  readyMillis: 30_000,
  lockMillis: 10_000,
  cleanEndMillis: 5_000,
  hardEndMillis: 5_000,
  drainMillis: 1_000,
};

export type WorkerLimits = Pick<typeof limits, "readyMillis" | "lockMillis" | "cleanEndMillis" | "hardEndMillis">;
