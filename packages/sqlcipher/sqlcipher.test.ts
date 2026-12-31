import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readlinkSync } from "node:fs";
import { appendFile, copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { addonFile, build, type BuildRecord, cacheKey, compilerOf, describeBuilt, inspect, manifestDigest, packageRoot, readManifest, readRecord, repeat, target, toolchainOf, verify } from "./build.ts";
import { type Connection, loadCarrier, type Value } from "./index.ts";

const carrier = loadCarrier(addonFile());
const keyOf = (seed: number) => new Uint8Array(32).map((_, index) => (seed * 31 + index * 7) & 0xff);
const digestOf = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex");
const fixtures = path.join(packageRoot, "test", "fixtures");

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const rollbackIterations = 100_000;

const scratch = async <A>(use: (directory: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-sqlcipher-test-"));
  try {
    return await use(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const query = (connection: Connection, sql: string, params: ReadonlyArray<unknown> = []) => {
  const statement = carrier.prepare(connection, sql);
  try {
    return carrier.values(statement, params);
  } finally {
    carrier.finalize(statement);
  }
};

const failureOf = (run: () => unknown) => {
  try {
    run();
  } catch (cause) {
    return cause instanceof Error ? { ...cause, message: cause.message } : { message: String(cause) };
  }
  throw new Error("the call succeeded");
};

const settled = async () => {
  for (let attempt = 0; attempt < 100; attempt++) {
    Bun.gc(true);
    await Bun.sleep(5);
  }
  return carrier.stats();
};

const targetOf = (descriptor: string) => {
  try {
    return [readlinkSync(`/proc/self/fd/${descriptor}`)];
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return [];
    throw cause;
  }
};

const expectHeld = (directory: string, files: ReadonlyArray<string>) => {
  if (process.platform !== "linux") return;
  const targets = readdirSync("/proc/self/fd").flatMap(targetOf);
  expect(targets.filter((target) => target.startsWith(directory))).toEqual([...files]);
};

const linkedLibraries: Readonly<Record<string, RegExp>> = {
  linux: /^(lib(c|m|pthread)\.so\.\d+|ld-linux-[\w-]+\.so\.\d+)$/u,
  darwin: /^\/usr\/lib\/libSystem\.B\.dylib$/u,
  win32: /^(api-ms-win-crt-[a-z-]+-l1-1-0|kernel32|bcrypt|node)\.(dll|exe)$/iu,
};

const hasRichHeader = (bytes: Uint8Array) => {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0x3c, true);
  return Buffer.from(bytes.subarray(0x40, header)).includes("Rich");
};

const copySources = async (root: string) => {
  await Promise.all(["vendor", "native"].map((directory) => cp(path.join(packageRoot, directory), path.join(root, directory), { recursive: true })));
  await copyFile(path.join(packageRoot, "source-manifest.json"), path.join(root, "source-manifest.json"));
};

const fakeBuild = (contentOf: (call: number) => string) => {
  let calls = 0;
  return async (_root: string, output: string): Promise<BuildRecord> => {
    const content = contentOf(calls++);
    const record: BuildRecord = { target, sha256: sha256(content), manifest: "", compiler: "", exports: [], libraries: [] };
    await mkdir(output, { recursive: true });
    await writeFile(path.join(output, "sqlcipher.node"), content);
    await writeFile(path.join(output, "build-record.json"), JSON.stringify(record));
    return record;
  };
};

describe("source manifest", () => {
  test("verifies the vendored and native sources and names a tampered, an unlisted and a missing file", async () => {
    await scratch(async (root) => {
      await copySources(root);
      expect(await verify(root)).toEqual([]);
      await appendFile(path.join(root, "native", "entropy.c"), " ");
      await writeFile(path.join(root, "vendor", "sqlcipher", "extra.c"), "int extra;\n");
      await rm(path.join(root, "vendor", "libtomcrypt", "LICENSE"));
      expect(await verify(root)).toEqual([
        { file: "vendor/libtomcrypt/LICENSE", reason: "missing" },
        { file: "vendor/sqlcipher/extra.c", reason: "unlisted" },
        { file: "native/entropy.c", reason: "digest" },
      ]);
    });
  });

  test("refuses an unlisted header link in a covered directory before any compile", async () => {
    await scratch(async (root) => {
      await copySources(root);
      await symlink(path.join(root, "native", "entropy.c"), path.join(root, "vendor", "sqlcipher", "math.h"), "file");
      expect(await verify(root)).toEqual([{ file: "vendor/sqlcipher/math.h", reason: "irregular" }]);
      await expect(build(root, path.join(root, "out"))).rejects.toThrow("vendor/sqlcipher/math.h (irregular)");
    });
  });
});

describe("reproducible build", () => {
  test("the cache key covers the whole toolchain output and the runner image", async () => {
    const version = Bun.spawnSync([compilerOf(), "--version"]).stdout.toString().trim();
    expect(await toolchainOf()).toContain(version);
    const image = process.env["ImageVersion"];
    try {
      process.env["ImageVersion"] = "20261201.1";
      const before = await cacheKey();
      process.env["ImageVersion"] = "20261208.1";
      expect(await cacheKey()).not.toBe(before);
    } finally {
      if (image === undefined) delete process.env["ImageVersion"];
      else process.env["ImageVersion"] = image;
    }
  });

  test("a repeat build publishes one of its two measured outputs and refuses two different digests", async () => {
    await scratch(async (directory) => {
      const output = path.join(directory, "out");
      const record = await repeat(packageRoot, output, fakeBuild((call) => (call < 2 ? "measured" : "unmeasured")));
      expect(record.sha256).toBe(sha256("measured"));
      expect(await readFile(path.join(output, "sqlcipher.node"), "utf8")).toBe("measured");
      await expect(repeat(packageRoot, path.join(directory, "differing"), fakeBuild((call) => `build ${call}`))).rejects.toThrow("two builds differ");
      expect(existsSync(path.join(directory, "differing"))).toBe(false);
    });
  });
});

describe("built addon", () => {
  test("matches its build record, exports only the Node-API entry points and links only system libraries", async () => {
    const record = await readRecord();
    const observed = await inspect(addonFile());
    expect(record.sha256).toBe(await digestOf(addonFile()));
    expect(record.manifest).toBe(await manifestDigest());
    expect(observed).toEqual({ exports: record.exports, libraries: record.libraries });
    expect(observed.exports.toSorted()).toEqual(["napi_register_module_v1", "node_api_module_get_api_version_v1"]);
    expect(observed.libraries.filter((library) => !linkedLibraries[process.platform]?.test(library))).toEqual([]);
  });

  test.skipIf(process.platform !== "win32")("carries no Rich header, so a serviced link.exe leaves the Windows digest unchanged", async () => {
    expect(hasRichHeader(await readFile(addonFile()))).toBe(false);
  });

  test("describes its build record, cache key, package member and loaded versions for the release record", async () => {
    const described = await describeBuilt("usr/lib/ownmcp/ownmcp-sqlcipher.node");
    expect(described).toMatchObject({ ...(await readRecord()), member: "usr/lib/ownmcp/ownmcp-sqlcipher.node", cacheKey: await cacheKey() });
    expect(described.sha256).toBe(await digestOf(addonFile()));
    expect(described.info).toMatchObject({ libVersion: "3.54.1", cipherVersion: `${(await readManifest()).sqlcipher.version} community`, cipherProvider: "libtomcrypt", fts5: true, nodeApiBuilt: 8 });
  });

  test("reports the pinned SQLCipher source, provider, FTS5, memory temp store, mutexed init and Node-API version from the expected file", async () => {
    const manifest = await readManifest();
    const info = carrier.info();
    expect(info).toMatchObject({ sourceId: manifest.sqlcipher.sourceId, libVersion: manifest.sqlcipher.sqlite, cipherProvider: "libtomcrypt", codec: true, fts5: true, memoryTempStore: true, initMutexed: true });
    expect(info.cipherVersion.startsWith(`${manifest.sqlcipher.version} `)).toBe(true);
    expect(info.nodeApiRuntime).toBeGreaterThanOrEqual(info.nodeApiBuilt);
    expect(carrier.path).toBe(addonFile());
    if (process.platform === "linux") expect(await readFile("/proc/self/maps", "utf8")).toContain(await realpath(addonFile()));
  });
});

describe("binds", () => {
  test("TEXT keeps its UTF-8 length, so NUL survives storage and FTS search", async () => {
    await scratch(async (directory) => {
      const connection = carrier.create(path.join(directory, "text.db"), keyOf(1));
      const text = "alpha\u0000beta ü";
      query(connection, "CREATE TABLE t (body TEXT)");
      query(connection, "CREATE VIRTUAL TABLE f USING fts5(body)");
      query(connection, "INSERT INTO t (body) VALUES (?)", [text]);
      query(connection, "INSERT INTO f (rowid, body) VALUES (1, ?)", [text]);
      expect(query(connection, "SELECT body, length(CAST(body AS BLOB)) FROM t")).toEqual([[text, 13]]);
      expect(query(connection, "SELECT rowid FROM f WHERE f MATCH 'beta'")).toEqual([[1]]);
      carrier.close(connection);
    });
  });

  test("strict binds refuse lossy and foreign values before any step", async () => {
    await scratch(async (directory) => {
      const connection = carrier.create(path.join(directory, "binds.db"), keyOf(2));
      query(connection, "CREATE TABLE t (a, b)");
      const insert = carrier.prepare(connection, "INSERT INTO t (a, b) VALUES (?, ?)");
      const refused: ReadonlyArray<unknown> = [true, undefined, {}, new Int16Array(1), [1], 2 ** 53, -(2 ** 53), Number.NaN, Number.POSITIVE_INFINITY, 2n ** 63n, -(2n ** 63n) - 1n, "\ud800", () => 1];
      for (const value of refused) {
        expect(failureOf(() => carrier.run(insert, [1, value]))).toMatchObject({ code: 20, operation: "bind" });
      }
      expect(failureOf(() => carrier.run(insert, [1]))).toMatchObject({ code: 25, operation: "bind" });
      expect(failureOf(() => carrier.run(insert, [1, 2, 3]))).toMatchObject({ code: 25, operation: "bind" });
      expect(query(connection, "SELECT count(*) FROM t")).toEqual([[0]]);
      expect(carrier.run(insert, [1, null])).toEqual({ changes: 1, lastInsertRowid: 1 });
      carrier.finalize(insert);
      carrier.close(connection);
    });
  });

  test("an empty BLOB stays distinct from NULL, and integers keep their 64-bit boundaries", async () => {
    await scratch(async (directory) => {
      const connection = carrier.create(path.join(directory, "values.db"), keyOf(3));
      query(connection, "CREATE TABLE t (id INTEGER PRIMARY KEY, v)");
      const values: ReadonlyArray<Value> = [new Uint8Array(0), null, new Uint8Array([0, 255]), 2 ** 53 - 1, -(2 ** 53 - 1), 2n ** 63n - 1n, -(2n ** 63n), 2n ** 53n, 5n, 1.5];
      for (const value of values) query(connection, "INSERT INTO t (v) VALUES (?)", [value]);
      expect(query(connection, "SELECT typeof(v), v FROM t ORDER BY id")).toEqual([
        ["blob", new Uint8Array(0)],
        ["null", null],
        ["blob", new Uint8Array([0, 255])],
        ["integer", 2 ** 53 - 1],
        ["integer", -(2 ** 53 - 1)],
        ["integer", 2n ** 63n - 1n],
        ["integer", -(2n ** 63n)],
        ["integer", 2n ** 53n],
        ["integer", 5],
        ["real", 1.5],
      ]);
      carrier.close(connection);
    });
  });
});

describe("lifetime", () => {
  test("close is physical, refuses open statements, and a closed handle refuses use", async () => {
    await scratch(async (directory) => {
      const baseline = carrier.stats();
      const connection = carrier.create(path.join(directory, "close.db"), keyOf(4));
      const statement = carrier.prepare(connection, "SELECT 1");
      expect(carrier.stats()).toEqual({ connections: baseline.connections + 1, statements: baseline.statements + 1 });
      expect(failureOf(() => carrier.close(connection))).toMatchObject({ code: 5, operation: "close" });
      carrier.finalize(statement);
      carrier.close(connection);
      expect(carrier.stats()).toEqual(baseline);
      expect(failureOf(() => carrier.values(statement))).toMatchObject({ code: 21, message: "the statement is finalized" });
      expect(failureOf(() => carrier.prepare(connection, "SELECT 1"))).toMatchObject({ code: 21, message: "the connection is closed" });
    });
  });

  test("finalizers release dropped handles, and repeated open, prepare, finalize, close and failed open return to the baseline", async () => {
    await scratch(async (temporary) => {
      const directory = await realpath(temporary);
      const file = path.join(directory, "cycle.db");
      const created = carrier.create(file, keyOf(5));
      query(created, "CREATE TABLE t (v)");
      carrier.close(created);
      const baseline = await settled();
      expectHeld(directory, []);
      for (let round = 0; round < 25; round++) {
        const connection = carrier.openExisting(file, keyOf(5));
        const statement = carrier.prepare(connection, "SELECT count(*) FROM sqlite_schema");
        expect(carrier.values(statement)).toEqual([[1]]);
        carrier.finalize(statement);
        carrier.close(connection);
        expect(failureOf(() => carrier.openExisting(file, keyOf(6)))).toMatchObject({ code: 26, operation: "verify" });
      }
      expect(carrier.stats()).toEqual(baseline);
      expectHeld(directory, []);
      const drop = () => carrier.prepare(carrier.openExisting(file, keyOf(5)), "SELECT 1");
      drop();
      drop();
      expect(carrier.stats()).toEqual({ connections: baseline.connections + 2, statements: baseline.statements + 2 });
      expectHeld(directory, [file, file]);
      expect(await settled()).toEqual(baseline);
      expectHeld(directory, []);
    });
  });

  test("an existing-only open leaves a missing path absent, and create refuses a database", async () => {
    await scratch(async (directory) => {
      const missing = path.join(directory, "missing.db");
      expect(failureOf(() => carrier.openExisting(missing, keyOf(7)))).toMatchObject({ code: 14, operation: "open" });
      expect(await readdir(directory)).toEqual([]);
      const file = path.join(directory, "present.db");
      const connection = carrier.create(file, keyOf(7));
      query(connection, "CREATE TABLE t (v)");
      carrier.close(connection);
      const before = await digestOf(file);
      expect(failureOf(() => carrier.create(file, keyOf(7)))).toMatchObject({ code: 14, message: "the file already holds a database" });
      expect(await digestOf(file)).toBe(before);
      expect(existsSync(missing)).toBe(false);
    });
  });
});

describe("compatibility fixtures", () => {
  test.each(["signal", "sqlcipher4", "sqlite3mc"])("the closed %s fixture opens with its committed rows and FTS hit", async (name) => {
    await scratch(async (directory) => {
      const source = path.join(fixtures, `${name}.db.gz`);
      const file = path.join(directory, `${name}.db`);
      const before = await digestOf(source);
      await writeFile(file, gunzipSync(await readFile(source)));
      const connection = carrier.openExisting(file, keyOf(9));
      expect(query(connection, "SELECT id, body FROM t ORDER BY id")).toEqual([
        [1, "one"],
        [2, "two"],
      ]);
      expect(query(connection, "SELECT rowid FROM f WHERE f MATCH 'two'")).toEqual([[2]]);
      carrier.close(connection);
      expect(await digestOf(source)).toBe(before);
    });
  });
});

describe("SQLCipher 4.21.0 fixes", () => {
  test("a savepoint rollback of a schema change in a rollback journal leaves the connection readable", async () => {
    await scratch(async (directory) => {
      const connection = carrier.create(path.join(directory, "store.db"), keyOf(11));
      for (const sql of ["PRAGMA locking_mode = EXCLUSIVE", "PRAGMA journal_mode = DELETE", "PRAGMA synchronous = OFF", "CREATE TABLE t1 (a)", "INSERT INTO t1 VALUES (1)", "CREATE TRIGGER d1 BEFORE DELETE ON t1 BEGIN SELECT RAISE(ABORT, 'd1'); END"]) query(connection, sql);
      const failure = (() => {
        for (let iteration = 0; iteration < rollbackIterations; iteration++) {
          try {
            for (const sql of ["SAVEPOINT s", "DROP TRIGGER d1", "ROLLBACK TO s", "RELEASE s"]) query(connection, sql);
            query(connection, "SELECT a FROM t1");
          } catch (cause) {
            return { iteration, cause: cause instanceof Error ? cause.message : String(cause) };
          }
        }
        return undefined;
      })();
      expect(failure).toBeUndefined();
      expect(query(connection, "SELECT count(*) FROM sqlite_master WHERE type = 'trigger'")).toEqual([[1]]);
      expect(query(connection, "PRAGMA integrity_check")).toEqual([["ok"]]);
      carrier.close(connection);
    });
  }, 60_000);

  test("eight workers that initialize the library at once each create a store that reopens with its own key and row", async () => {
    await scratch(async (directory) => {
      for (let trial = 0; trial < 5; trial++) {
        const stores = path.join(directory, String(trial));
        await mkdir(stores);
        const child = Bun.spawn([process.execPath, path.join(packageRoot, "test", "concurrent-init.ts"), addonFile(), stores, "8"], { stdout: "pipe", stderr: "ignore" });
        const [output, exitCode] = await Promise.all([child.stdout.text(), child.exited]);
        expect({ trial, exitCode, reports: JSON.parse(output) }).toEqual({ trial, exitCode: 0, reports: Array.from({ length: 8 }, () => ({ ok: true })) });
        for (let index = 0; index < 8; index++) {
          const connection = carrier.openExisting(path.join(stores, `${index}.db`), new Uint8Array(32).fill(index + 1));
          expect(query(connection, "SELECT v FROM t")).toEqual([[index + 1]]);
          carrier.close(connection);
        }
      }
    });
  }, 60_000);
});
