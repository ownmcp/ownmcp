import fs from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { classOf } from "@ownmcp.dev/core/log";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { availableAt, type Bytes, type Host, isKnown, nodeHost } from "./storage.ts";
import type { StorageFull } from "./storage-authority.ts";
import { pragmaNumber } from "./store.ts";

export type Limit = StorageFull["limit"];

export interface Ceiling {
  readonly pageSize: number;
  readonly pageCount: number;
  readonly maxPageCount: number;
}

export interface Evidence {
  readonly ceiling: Ceiling | undefined;
  readonly available: Bytes;
}

const sqliteError = 1;
const sqliteFull = 13;
const sqliteIoErr = 10;
const sqliteCantOpen = 14;
export const defaultMaxPageCount = 4_294_967_294;

interface Errnos {
  readonly volume: ReadonlyArray<number>;
  readonly quota: ReadonlyArray<number>;
}

const platformErrnos: Readonly<Record<string, Errnos>> = {
  linux: { volume: [28], quota: [122] },
  darwin: { volume: [28], quota: [69] },
  win32: { volume: [112, 39], quota: [1295] },
};

const hostErrnos: Errnos = { volume: [constants.errno.ENOSPC], quota: constants.errno.EDQUOT === undefined ? [] : [constants.errno.EDQUOT] };

interface Native {
  readonly code: number;
  readonly osErrno: number;
  readonly message: string | undefined;
}

const ioMessage = "disk I/O error";

const nativeOf = (cause: unknown, depth = 0): Native | undefined => {
  if (depth > 6 || typeof cause !== "object" || cause === null) return undefined;
  if ("code" in cause && typeof cause.code === "number" && "osErrno" in cause && typeof cause.osErrno === "number") return { code: cause.code, osErrno: cause.osErrno, message: "message" in cause && typeof cause.message === "string" ? cause.message : undefined };
  if ("reason" in cause) {
    const found = nativeOf(cause.reason, depth + 1);
    if (found !== undefined) return found;
  }
  return "cause" in cause ? nativeOf(cause.cause, depth + 1) : undefined;
};

export const failureOf = (error: unknown) => {
  const code = nativeOf(error)?.code;
  return `${classOf(error)}${code === undefined ? "" : `, SQLite code ${code}`}`;
};

const belowOnePage = ({ ceiling, available }: Evidence) => isKnown(available) && available < (ceiling?.pageSize ?? 4096);

export const limitOf = (cause: unknown, evidence: Evidence, platform: string = process.platform): Limit | undefined => {
  const native = nativeOf(cause);
  if (native === undefined || (native.code !== sqliteFull && native.code !== sqliteIoErr)) return undefined;
  const known = platformErrnos[platform] ?? hostErrnos;
  if (known.volume.includes(native.osErrno)) return "volume";
  if (known.quota.includes(native.osErrno)) return "quota";
  if (native.code !== sqliteFull) return undefined;
  const { ceiling, available } = evidence;
  const pageSize = ceiling?.pageSize ?? 4096;
  if (belowOnePage(evidence)) return "volume";
  if (ceiling !== undefined && ceiling.maxPageCount < defaultMaxPageCount && (!isKnown(available) || (ceiling.maxPageCount - ceiling.pageCount) * pageSize < available)) return "pageCeiling";
  return "cannotGrow";
};

const fileLimits: Readonly<Record<string, Limit>> = { ENOSPC: "volume", EDQUOT: "quota" };

export const fileLimitOf = (code: string): Limit | undefined => fileLimits[code];

const ioLimitOf = (cause: unknown, depth = 0): Limit | undefined => {
  if (depth > 6 || typeof cause !== "object" || cause === null) return undefined;
  if ("code" in cause && typeof cause.code === "string") return fileLimitOf(cause.code);
  const inner = "reason" in cause ? cause.reason : "cause" in cause ? cause.cause : undefined;
  return ioLimitOf(inner, depth + 1);
};

export const writeLimitIn = (directory: string) => {
  const probe = path.join(directory, `.${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(probe, new Uint8Array(4096));
    return undefined;
  } catch (error) {
    return codedLimitOf(error, directory);
  } finally {
    if (fs.existsSync(probe)) fs.rmSync(probe, { force: true });
  }
};

export const codedLimitOf = (cause: unknown, directory: string): Limit | undefined => {
  if (!(cause instanceof Error && "code" in cause && typeof cause.code === "string")) return undefined;
  if (cause.code === "SQLITE_FULL") return "volume";
  return /^SQLITE_(IOERR|CANTOPEN)/.test(cause.code) ? writeLimitIn(directory) : fileLimitOf(cause.code);
};

export const ceilingOf = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    return { pageSize: yield* pragmaNumber(sql, "page_size"), pageCount: yield* pragmaNumber(sql, "page_count"), maxPageCount: yield* pragmaNumber(sql, "max_page_count") } satisfies Ceiling;
  });

const evidenceAt = (sql: SqlClient.SqlClient, file: string, host: Host) =>
  Effect.gen(function* () {
    const ceiling = yield* Effect.orElseSucceed(ceilingOf(sql), () => undefined);
    const { available } = yield* availableAt(path.dirname(file), host);
    return { ceiling, available } satisfies Evidence;
  });

export const diagnosed = (sql: SqlClient.SqlClient, file: string, cause: unknown, host: Host = nodeHost) => Effect.map(evidenceAt(sql, file, host), (evidence) => limitOf(cause, evidence));

export const cannotOpen = (cause: unknown) => nativeOf(cause)?.code === sqliteCantOpen;

export const creationLimitOf = (file: string, cause: unknown, host: Host = nodeHost) =>
  Effect.map(availableAt(path.dirname(file), host), ({ available }) => limitOf(cause, { ceiling: undefined, available }) ?? (cannotOpen(cause) ? writeLimitIn(path.dirname(file)) : ioLimitOf(cause)));

const fullMessage = "database or disk is full";

const belowSource = ({ ceiling, available }: Evidence) => ceiling !== undefined && isKnown(available) && available < ceiling.pageSize * ceiling.pageCount;

const exportOnlyLimitOf = (cause: unknown, evidence: Evidence, platform: string): Limit | undefined => {
  const native = nativeOf(cause);
  if (native === undefined) return undefined;
  const full = native.code === sqliteFull || (native.code === sqliteError && native.message === fullMessage);
  if (full && belowSource(evidence)) return "volume";
  if (native.code !== sqliteError) return undefined;
  if (native.message === ioMessage && (platformErrnos[platform] ?? hostErrnos).quota.includes(native.osErrno)) return "quota";
  return belowOnePage(evidence) ? "volume" : undefined;
};

export const exportLimitOf = (cause: unknown, evidence: Evidence, platform: string = process.platform) => {
  const limit = limitOf(cause, evidence, platform);
  return limit === undefined || limit === "cannotGrow" ? (exportOnlyLimitOf(cause, evidence, platform) ?? limit) : limit;
};

export const exportDiagnosed = (sql: SqlClient.SqlClient, file: string, cause: unknown, host: Host = nodeHost, platform: string = process.platform) =>
  Effect.map(evidenceAt(sql, file, host), (evidence) => exportLimitOf(cause, evidence, platform));
