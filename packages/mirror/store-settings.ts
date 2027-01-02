export const copiedPages = 1_000;
export const cleaningPages = 1_000;
export const waitedPages = 4_000;
export const mostLoggedPages = 8_000;
export const provingPages = 16_000;
export const joinedPages = 32;

export const limits = { opensWithin: 5_000, waitedFor: 2_000, answersWithin: 30_000, closedWithin: 5_000 };
export type Limits = typeof limits;

const loggedPageBytes = 4_120;
const keptLogBytes = waitedPages * loggedPageBytes;

export const settings = (journal: "wal" | "delete") => [
  { set: `PRAGMA journal_mode = ${journal.toUpperCase()}`, read: "PRAGMA journal_mode", expected: journal },
  { set: "PRAGMA synchronous = FULL", read: "PRAGMA synchronous", expected: 2 },
  { set: "PRAGMA wal_autocheckpoint = 0", read: "PRAGMA wal_autocheckpoint", expected: 0 },
  { set: `PRAGMA journal_size_limit = ${keptLogBytes}`, read: "PRAGMA journal_size_limit", expected: keptLogBytes },
  { set: "PRAGMA temp_store = MEMORY", read: "PRAGMA temp_store", expected: 2 },
  { set: "PRAGMA secure_delete = ON", read: "PRAGMA secure_delete", expected: 1 },
  ...(process.platform === "darwin" ? [{ set: "PRAGMA fullfsync = ON", read: "PRAGMA fullfsync", expected: 1 }] : []),
];

export const corrupt = 11;
export const notADatabase = 26;

export const isDamagedPage = (failure: string) => failure.startsWith("HMAC verification failed");
