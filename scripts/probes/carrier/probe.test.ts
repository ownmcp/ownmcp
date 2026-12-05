import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { carrier, hexOf, keyOf } from "./load.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "carrier-"));
const file = (name: string) => path.join(dir, name);
const query = (db: ReturnType<typeof carrier.openExisting>, sql: string, params: ReadonlyArray<string | number> = []) => {
  const statement = carrier.prepare(db, sql);
  try {
    return carrier.all(statement, params);
  } finally {
    carrier.finalize(statement);
  }
};
const seeded = (name: string) => {
  const db = carrier.create(file(name), keyOf(1));
  query(db, "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL)");
  carrier.close(db);
  return file(name);
};
const failure = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error as { code?: number; extendedCode?: number; operation?: string };
  }
  throw new Error("expected a failure");
};

describe("carrier", () => {
  test("reports SQLite 3.54.1 and SQLCipher 4.20.0 with the libtomcrypt provider", () => {
    const db = carrier.create(file("version.db"), keyOf(1));
    expect(carrier.version()).toBe("3.54.1");
    expect(query(db, "PRAGMA cipher_version")[0]?.cipher_version).toStartWith("4.20.0");
    expect(query(db, "PRAGMA cipher_provider")[0]?.cipher_provider).toBe("libtomcrypt");
    carrier.close(db);
  });

  test("existing-only open refuses a missing file and creates nothing", () => {
    const target = file("missing.db");
    const error = failure(() => carrier.openExisting(target, keyOf(1)));
    expect(error.code).toBe(14);
    expect(error.operation).toBe("open");
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("missing"))).toEqual([]);
  });

  test("existing-only open refuses a file removed before the native open", () => {
    const target = seeded("removed.db");
    fs.rmSync(target);
    expect(failure(() => carrier.openExisting(target, keyOf(1))).code).toBe(14);
    expect(fs.existsSync(target)).toBe(false);
  });

  test("a wrong key fails at verification with SQLITE_NOTADB", () => {
    const target = seeded("wrong.db");
    const error = failure(() => carrier.openExisting(target, keyOf(2)));
    expect(error.code).toBe(26);
    expect(error.operation).toBe("verify");
  });

  test("a key that is not 32 bytes is refused before any file access", () => {
    const target = file("short.db");
    expect(() => carrier.create(target, new Uint8Array(31))).toThrow("key must be a Uint8Array of 32 bytes");
    expect(fs.existsSync(target)).toBe(false);
  });

  test("the file holds no plaintext SQLite header or content", () => {
    const target = seeded("cipher.db");
    const db = carrier.openExisting(target, keyOf(1));
    query(db, "INSERT INTO t(v) VALUES (?)", ["plaintext-marker"]);
    carrier.close(db);
    const bytes = fs.readFileSync(target);
    expect(bytes.subarray(0, 16).toString("latin1")).not.toBe("SQLite format 3\u0000");
    expect(bytes.includes(Buffer.from("plaintext-marker"))).toBe(false);
  });

  test("pragmas read back after the keyed identity check", () => {
    const db = carrier.openExisting(seeded("pragmas.db"), keyOf(1));
    expect(query(db, "PRAGMA journal_mode=WAL")[0]?.journal_mode).toBe("wal");
    query(db, "PRAGMA synchronous=FULL");
    query(db, "PRAGMA temp_store=MEMORY");
    expect(query(db, "PRAGMA synchronous")[0]?.synchronous).toBe(2);
    expect(query(db, "PRAGMA temp_store")[0]?.temp_store).toBe(2);
    carrier.close(db);
  });

  test("savepoints nest and roll back to their depth", () => {
    const db = carrier.openExisting(seeded("nested.db"), keyOf(1));
    for (const sql of ["BEGIN IMMEDIATE", "SAVEPOINT a", "INSERT INTO t(v) VALUES ('a')", "SAVEPOINT b", "INSERT INTO t(v) VALUES ('b')", "ROLLBACK TO b", "RELEASE b", "RELEASE a", "COMMIT"]) query(db, sql);
    expect(query(db, "SELECT v FROM t")).toEqual([{ v: "a" }]);
    carrier.close(db);
  });

  test("close is physical: it fails with an open statement and succeeds after finalize", () => {
    const db = carrier.openExisting(seeded("close.db"), keyOf(1));
    const statement = carrier.prepare(db, "SELECT 1");
    expect(failure(() => carrier.close(db)).code).toBe(5);
    carrier.finalize(statement);
    carrier.close(db);
    expect(() => carrier.prepare(db, "SELECT 1")).toThrow("connection is closed");
  });

  test("blobs and 64-bit integers round-trip", () => {
    const db = carrier.openExisting(seeded("values.db"), keyOf(1));
    query(db, "CREATE TABLE b(x BLOB, n INTEGER)");
    const insert = carrier.prepare(db, "INSERT INTO b VALUES (?, ?)");
    carrier.run(insert, [new Uint8Array([0, 1, 255]), 2n ** 62n]);
    carrier.finalize(insert);
    const [row] = query(db, "SELECT x, n FROM b");
    expect(row?.x).toEqual(new Uint8Array([0, 1, 255]));
    expect(row?.n).toBe(2n ** 62n);
    carrier.close(db);
  });

  for (const mode of ["WAL", "DELETE"]) {
    for (const phase of ["committed", "partial"]) {
      test(`A4a ${mode} ${phase}: a kill with the connection open keeps the committed batch and no row of an open one`, async () => {
        const target = seeded(`kill-${mode}-${phase}.db`);
        const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "writer.ts"), target, mode, phase], { stdout: "pipe", stderr: "inherit", env: process.env });
        expect(await new Response(child.stdout).text()).toBe("ready\n");
        expect(await child.exited).not.toBe(0);
        expect(process.platform === "win32" ? child.exitCode : child.signalCode).toBe(process.platform === "win32" ? 1 : "SIGKILL");
        const db = carrier.openExisting(target, keyOf(1));
        expect(query(db, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
        expect(query(db, "SELECT count(*) AS n FROM t WHERE v LIKE 'committed %'")).toEqual([{ n: 100 }]);
        expect(query(db, "SELECT count(*) AS n FROM t WHERE v LIKE 'partial %'")).toEqual([{ n: 0 }]);
        carrier.close(db);
      });
    }
  }

  test("A4b: FTS5 trigram external content finds hits after reopen", () => {
    const target = seeded("fts.db");
    let db = carrier.openExisting(target, keyOf(1));
    for (const sql of [
      "PRAGMA secure_delete=ON",
      "CREATE TABLE doc(id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
      "CREATE VIRTUAL TABLE doc_fts USING fts5(body, content='doc', content_rowid='id', tokenize='trigram case_sensitive 1', detail=full)",
      "INSERT INTO doc_fts(doc_fts, rank) VALUES ('secure-delete', 1)",
      "CREATE TRIGGER doc_ai AFTER INSERT ON doc BEGIN INSERT INTO doc_fts(rowid, body) VALUES (new.id, new.body); END",
      "CREATE TRIGGER doc_ad AFTER DELETE ON doc BEGIN INSERT INTO doc_fts(doc_fts, rowid, body) VALUES ('delete', old.id, old.body); END",
    ])
      query(db, sql);
    query(db, "INSERT INTO doc(body) VALUES (?), (?), (?)", ["Grüße aus Aachen", "grüße klein", "Taipei night market"]);
    query(db, "DELETE FROM doc WHERE body = ?", ["Taipei night market"]);
    carrier.close(db);
    db = carrier.openExisting(target, keyOf(1));
    expect(query(db, "SELECT rowid FROM doc_fts WHERE doc_fts MATCH ?", ['"Grü"'])).toEqual([{ rowid: 1 }]);
    expect(query(db, "SELECT rowid FROM doc_fts WHERE doc_fts MATCH ?", ['"grü"'])).toEqual([{ rowid: 2 }]);
    expect(query(db, "SELECT rowid FROM doc_fts WHERE doc_fts MATCH ?", ['"night"'])).toEqual([]);
    expect(query(db, "INSERT INTO doc_fts(doc_fts, rank) VALUES ('integrity-check', 1)")).toEqual([]);
    carrier.close(db);
  });

  test("rekey keeps the data and refuses the old key", () => {
    const target = seeded("rekey.db");
    let db = carrier.openExisting(target, keyOf(1));
    query(db, "INSERT INTO t(v) VALUES ('kept')");
    query(db, `PRAGMA rekey = "x'${hexOf(keyOf(3))}'"`);
    carrier.close(db);
    expect(failure(() => carrier.openExisting(target, keyOf(1))).code).toBe(26);
    db = carrier.openExisting(target, keyOf(3));
    expect(query(db, "SELECT v FROM t")).toEqual([{ v: "kept" }]);
    carrier.close(db);
  });

  test("an existing-only connection cannot attach a new file; sqlcipher_export fills a created keyed copy", () => {
    const source = seeded("export-source.db");
    const target = file("export-target.db");
    expect(failure(() => {
      const probe = carrier.openExisting(source, keyOf(1));
      try {
        query(probe, `ATTACH DATABASE ? AS copy KEY "x'${hexOf(keyOf(4))}'"`, [target]);
      } finally {
        carrier.close(probe);
      }
    }).code).toBe(14);
    expect(fs.existsSync(target)).toBe(false);
    carrier.close(carrier.create(target, keyOf(4)));
    const db = carrier.openExisting(source, keyOf(1));
    query(db, "INSERT INTO t(v) VALUES ('exported')");
    query(db, `ATTACH DATABASE ? AS copy KEY "x'${hexOf(keyOf(4))}'"`, [target]);
    query(db, "SELECT sqlcipher_export('copy')");
    query(db, "DETACH DATABASE copy");
    carrier.close(db);
    const copy = carrier.openExisting(target, keyOf(4));
    expect(query(copy, "SELECT v FROM t")).toEqual([{ v: "exported" }]);
    carrier.close(copy);
  });

  test("two stores created with the same raw key get distinct random salts", () => {
    const first = seeded("salt-a.db");
    const second = seeded("salt-b.db");
    expect(fs.readFileSync(first).subarray(0, 16).equals(fs.readFileSync(second).subarray(0, 16))).toBe(false);
  });

  const faultAddon = process.env.CARRIER_FAULT_ADDON;
  test.skipIf(!faultAddon)("an OS entropy failure fails closed: no store is created and an existing one is not opened or changed", async () => {
    const existing = seeded("entropy-existing.db");
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "entropy-child.ts"), file("entropy-new.db"), existing], {
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, CARRIER_ADDON: faultAddon ?? "", CARRIER_ENTROPY_FAULT: "1" },
    });
    const report = JSON.parse(await new Response(child.stdout).text());
    expect(await child.exited).toBe(0);
    expect(report.create).not.toBe("opened");
    expect(report.createdExists).toBe(false);
    expect(report.open).not.toBe("opened");
    expect(report.existingUnchanged).toBe(true);
  });

  const fixtures = process.env.CARRIER_FIXTURES;
  test.skipIf(!fixtures)("cross-open: files written by SQLCipher 4 with OpenSSL and by @signalapp/sqlcipher 4.1.0", () => {
    for (const name of ["openssl.db", "signal.db"]) {
      const db = carrier.openExisting(path.join(fixtures ?? "", name), keyOf(9));
      expect(query(db, "SELECT v FROM t ORDER BY id")).toEqual([{ v: "one" }, { v: "two" }]);
      carrier.close(db);
    }
  });
});
