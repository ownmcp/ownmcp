import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { Effect } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError } from "effect/sql";
import { Carrier } from "./carrier.ts";
import { availableAt, isKnown } from "./storage.ts";
import { codedLimitOf, creationLimitOf, diagnosed, exportLimitOf, limitOf } from "./storage-limit.ts";
import { open } from "./store.ts";
import { mirrorAcquire } from "./lifetime.ts";
import { makeLog, observation, outcome, runLifetime, seeded, storeFile, vaultOf } from "./test/lifetime-support.ts";
import { carrier, optionsOf, scratch } from "./test/support.ts";

const fullVolume = process.env["OWNMCP_TEST_FULL_VOLUME"];

const filled = (file: string, ceiling: number | undefined) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* open(optionsOf(file, { generation: "fresh" }));
      if (ceiling !== undefined) {
        const [count] = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
        yield* sql.unsafe(`PRAGMA max_page_count = ${(count?.page_count ?? 0) + ceiling}`);
      }
      const failure = yield* Effect.flip(
        Effect.forever(
          Effect.gen(function* () {
            const client = yield* SqlClient.SqlClient;
            yield* client`INSERT INTO messages (body) VALUES (${"p".repeat(64 * 1024)})`;
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        ),
      );
      const limit = yield* diagnosed(sql, file, failure);
      const { available } = yield* availableAt(path.dirname(file));
      return { limit, available };
    }).pipe(Effect.scoped, Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)),
  );

const linuxEnospc = 28;
const linuxEdquot = 122;
const linuxEio = 5;
const native = (code: number, osErrno: number) => Object.assign(new Error("disk I/O error"), { code, extendedCode: code, errno: code, osErrno, operation: "step" });
const nativeFull = (osErrno: number) => Object.assign(new Error("database or disk is full"), { code: 13, extendedCode: 13, errno: 13, osErrno, operation: "step" });
const asSqlError = (cause: unknown) => new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause, { message: "database or disk is full", operation: "execute" }) });
const ample = { ceiling: { pageSize: 4096, pageCount: 10, maxPageCount: 1_073_741_823 }, available: 1 << 30 };

describe("storage limit diagnosis", () => {
  test("a store at its page ceiling with an ample volume reports the page ceiling and no volume exhaustion", () =>
    scratch(async (directory) => {
      const { limit, available } = await filled(path.join(directory, "ceiling.db"), 40);
      expect(limit).toBe("pageCeiling");
      expect(isKnown(available) && available > 64 * 1024 * 1024).toBe(true);
    }));

  test.skipIf(fullVolume === undefined)("a store on a full volume reports the volume", () =>
    Effect.runPromise(
      Effect.acquireUseRelease(
        Effect.promise(() => mkdtemp(path.join(fullVolume ?? "", "full-"))),
        (directory) => Effect.promise(async () => expect((await filled(path.join(directory, "full.db"), undefined)).limit).toBe("volume")),
        (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
      ),
    ));

  test("the OS cause of a full store names the volume or the quota, and SQLITE_FULL alone names only that the store could not grow", () => {
    const unidentified = { ceiling: ample.ceiling, available: 1 << 30 };
    expect({
      volume: limitOf(asSqlError(nativeFull(linuxEnospc)), ample, "linux"),
      quota: limitOf(asSqlError(nativeFull(linuxEdquot)), ample, "linux"),
      quotaWrite: limitOf(asSqlError(native(10, linuxEdquot)), ample, "linux"),
      windowsVolume: limitOf(asSqlError(nativeFull(112)), ample, "win32"),
      windowsQuota: limitOf(asSqlError(nativeFull(1295)), ample, "win32"),
      cannotGrow: limitOf(asSqlError(nativeFull(0)), unidentified, "linux"),
    }).toEqual({ volume: "volume", quota: "quota", quotaWrite: "quota", windowsVolume: "volume", windowsQuota: "quota", cannotGrow: "cannotGrow" });
  });

  test("an export that filled the volume names the volume after its rollback", () => {
    const exportFull = asSqlError(Object.assign(new Error("database or disk is full"), { code: 1, extendedCode: 1, errno: 1, osErrno: 0, operation: "step" }));
    const source = { pageSize: 4096, pageCount: 1024, maxPageCount: 1_073_741_823 };
    expect({
      short: exportLimitOf(exportFull, { ceiling: source, available: 4096 * 1000 }, "linux"),
      roomy: exportLimitOf(exportFull, { ceiling: source, available: 4096 * 2048 }, "linux"),
      commitShort: exportLimitOf(asSqlError(nativeFull(0)), { ceiling: source, available: 4096 * 1000 }, "linux"),
      commitRoomy: exportLimitOf(asSqlError(nativeFull(0)), { ceiling: source, available: 4096 * 2048 }, "linux"),
      commitQuota: exportLimitOf(asSqlError(nativeFull(linuxEdquot)), { ceiling: source, available: 4096 * 1000 }, "linux"),
      otherError: exportLimitOf(asSqlError(Object.assign(new Error("no such table: t"), { code: 1, extendedCode: 1, errno: 1, osErrno: 0, operation: "step" })), { ceiling: source, available: 4096 * 1000 }, "linux"),
    }).toEqual({ short: "volume", roomy: undefined, commitShort: "volume", commitRoomy: "cannotGrow", commitQuota: "quota", otherError: undefined });
  });

  test("an error of bun:sqlite or of a file names the volume or the quota, and an I/O error or a store that does not open on a disk with room names no limit", () =>
    scratch(async (directory) => {
      const coded = (code: string) => codedLimitOf(Object.assign(new Error("a recorded error"), { code }), directory);
      const seen = ["SQLITE_FULL", "ENOSPC", "EDQUOT", "SQLITE_IOERR_WRITE", "SQLITE_CANTOPEN", "SQLITE_CORRUPT", "EACCES"].map(coded);
      const atQuota = spyOn(fs, "writeFileSync").mockImplementation(() => {
        throw Object.assign(new Error("EDQUOT: disk quota exceeded, write"), { code: "EDQUOT", errno: -122, syscall: "write" });
      });
      try {
        expect([...seen, coded("SQLITE_IOERR_WRITE"), coded("SQLITE_CANTOPEN")]).toEqual(["volume", "volume", "quota", undefined, undefined, undefined, undefined, "quota", "quota"]);
      } finally {
        atQuota.mockRestore();
      }
      expect(await readdir(directory)).toEqual([]);
    }));

  test("a store that does not open names the volume when its folder takes no file, and no limit when it takes one or is missing", () =>
    scratch(async (directory) => {
      const closed = (folder: string) => Effect.runPromise(creationLimitOf(path.join(folder, "store.db"), asSqlError(Object.assign(new Error("unable to open database file"), { code: 14, extendedCode: 14, errno: 14, osErrno: 2, operation: "verify" }))));
      const withRoom = [await closed(directory), await closed(path.join(directory, "missing"))];
      const noEntry = spyOn(fs, "writeFileSync").mockImplementation(() => {
        throw Object.assign(new Error("ENOSPC: no space left on device, open"), { code: "ENOSPC", errno: -28, syscall: "open" });
      });
      try {
        expect([...withRoom, await closed(directory)]).toEqual([undefined, undefined, "volume"]);
      } finally {
        noEntry.mockRestore();
      }
      expect(await readdir(directory)).toEqual([]);
    }));

  test("a store that does not open in a folder that takes no change names no limit and fails nothing", () =>
    scratch(async (directory) => {
      const readOnly = (syscall: string) => () => {
        throw Object.assign(new Error(`EROFS: read-only file system, ${syscall}`), { code: "EROFS", errno: -30, syscall });
      };
      const spies = [spyOn(fs, "writeFileSync").mockImplementation(readOnly("open")), spyOn(fs, "rmSync").mockImplementation(readOnly("unlink"))];
      try {
        const native = asSqlError(Object.assign(new Error("unable to open database file"), { code: 14, extendedCode: 14, errno: 14, osErrno: 30, operation: "verify" }));
        const coded = Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" });
        expect([await Effect.runPromise(creationLimitOf(path.join(directory, "store.db"), native)), codedLimitOf(coded, directory)]).toEqual([undefined, undefined]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }));

  test("I/O and integrity errors keep their own path and name no storage limit", () => {
    expect({
      io: limitOf(asSqlError(native(10, linuxEio)), ample, "linux"),
      corrupt: limitOf(asSqlError(native(11, 0)), ample, "linux"),
      plain: limitOf(new Error("unrelated"), ample, "linux"),
    }).toEqual({ io: undefined, corrupt: undefined, plain: undefined });
  });

  test("a corruption or constraint error that carries a stale ENOSPC or EDQUOT of its connection names no storage limit", () => {
    expect([11, 19].flatMap((code) => [linuxEnospc, linuxEdquot].map((osErrno) => limitOf(asSqlError(native(code, osErrno)), ample, "linux")))).toEqual([undefined, undefined, undefined, undefined]);
  });

  test("a mirror write that the store's page ceiling stops fails with the catalog StorageFull, and a read-only refusal keeps its SQL error", () =>
    scratch((root) =>
      runLifetime(
        makeLog(),
        vaultOf([["a", "g1"]]),
        Effect.gen(function* () {
          yield* seeded(root, [["a", "g1"]]);
          const { sql, mirror } = yield* mirrorAcquire((account, generation) => storeFile(root, account, generation), "linux")({ account: "a", generation: "g1", epoch: 1 });
          const [count] = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
          yield* sql.unsafe(`PRAGMA max_page_count = ${(count?.page_count ?? 0) + 4}`);
          const full = yield* Effect.flip(Effect.forEach(Array.from({ length: 64 }, (_, index) => index), (index) => mirror.put(observation(`big-${index}`, "q".repeat(32 * 1024))), { discard: true }));
          yield* sql.unsafe("PRAGMA max_page_count = 1073741823");
          yield* sql.unsafe("PRAGMA query_only = 1");
          const readOnly = yield* Effect.exit(mirror.put(observation("read-only", "a write the connection refuses")));
          expect({ full, readOnly: outcome(readOnly) }).toEqual({ full: { _tag: "StorageFull", store: "the mirror of account a", limit: "pageCeiling" }, readOnly: "SqlError" });
        }),
      ),
    ));
});
