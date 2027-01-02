const kibi = 1024;
const mebi = 1024 * kibi;

export const limits = {
  frameBytes: mebi,
  messageBytes: 68 * mebi,
  sessionBytes: 64 * mebi,
  pieceBytes: 512 * kibi,
  piecesAtOnce: 4,
  eventsAtOnce: 64,
  eventBytes: 4 * mebi,
  callsAtOnce: 32,
  callBytes: 8 * mebi,
  busyMillis: 2_000,
  readyMillis: 30_000,
  siteMillis: 30_000,
  lockMillis: 10_000,
  settleMillis: 1_000,
  lastAnswersMillis: 500,
  cleanEndMillis: 5_000,
  hardEndMillis: 5_000,
  drainMillis: 1_000,
  startsAtOnce: 6,
  startsWithinMillis: 600_000,
  restartMillis: 1_000,
  lapseMillis: 3_600_000,
  idleLapseMillis: 86_400_000,
};

export type WorkerLimits = Pick<typeof limits, "readyMillis" | "siteMillis" | "lockMillis" | "cleanEndMillis" | "hardEndMillis" | "lapseMillis" | "idleLapseMillis">;
