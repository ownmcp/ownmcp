import { describe, expect, test } from "bun:test";
import { linkSync, lstatSync, mkdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { keyFor } from "./credential.ts";
import { mirrorMigrations } from "./mirror.ts";
import { published } from "./rotation.ts";
import { borrowedPages, type Host, type Inventory, inventory, nodeHost, type Root, selectedFrom, sharesOf } from "./storage.ts";
import { installedRoots } from "./storage-doctor.ts";
import { open } from "./store.ts";
import { handlesAt, makeLog, openFence, runLifetime, storeFile, vaultOf } from "./test/lifetime-support.ts";
import { installed, migrationCopyOf, pageReader, refs, rootsOf, selectedIn, treeHashes } from "./test/storage-support.ts";

const scratch = async <A>(use: (directory: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-storage-test-"));
  try {
    return await use(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const extra = process.env["OWNMCP_TEST_DESTINATIONS"]?.split(",").filter((entry) => entry.length > 0) ?? [];

const itemAt = (found: Inventory, file: string) => found.items.find((item) => item.file === file);

describe("storage inventory", () => {
  test("each file of an installation is counted on its destination in its category, with payload, apparent, allocated and reusable apart", () =>
    scratch(async (installation) => {
      const vault = vaultOf(refs);
      const mirror = path.join(installation, "mirror");
      const found = await runLifetime(
        makeLog(),
        vault,
        Effect.gen(function* () {
          yield* installed(installation);
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
              const sql = yield* open({ path: storeFile(mirror, "a", "g1"), key, identity: "a", generation: "retained", migrations: mirrorMigrations });
              yield* sql`INSERT INTO entity (kind, id, scope, class, read_at, attribution, body, body_bytes, revision) VALUES ('note', 'held', 'granted', 'log', 1, '{"author":null}', 'held open', 9, 1)`;
              return yield* inventory({ roots: rootsOf(installation), selected: selectedIn(mirror), pages: pageReader(mirror, vault) });
            }),
          );
        }),
      );
      const categoryOf = (file: string) => itemAt(found, file)?.category;
      const database = storeFile(mirror, "a", "g1");
      expect({
        database: categoryOf(database),
        wal: categoryOf(`${database}-wal`),
        shm: categoryOf(`${database}-shm`),
        copy: categoryOf(migrationCopyOf(mirror, "a", "g1")),
        staged: categoryOf(storeFile(mirror, "a", "g2")),
        selector: categoryOf(path.join(mirror, "a", "selector.json")),
        temporary: categoryOf(path.join(mirror, "a", "selector.json.staged")),
        other: categoryOf(storeFile(mirror, "b", "g1")),
        profile: categoryOf(path.join(installation, "profile", "Default", "Cookies")),
        staging: categoryOf(path.join(installation, "staging", "download-1.part")),
        media: categoryOf(path.join(installation, "media", "photo-1.jpg")),
      }).toEqual({
        database: "database",
        wal: "wal",
        shm: "shm",
        copy: "migrationCopy",
        staged: "stagedGeneration",
        selector: "selector",
        temporary: "temporary",
        other: "database",
        profile: "profile",
        staging: "staging",
        media: "media",
      });
      const db = itemAt(found, database);
      const size = lstatSync(database).size;
      expect(db?.apparent).toBe(size);
      expect(process.platform === "win32" ? db?.allocated : typeof db?.allocated).toEqual(process.platform === "win32" ? { unknown: "notReported" } : "number");
      expect(typeof db?.payload).toBe("number");
      expect(typeof db?.reusable).toBe("number");
      expect(Number(db?.payload)).toBeGreaterThan(0);
      expect(itemAt(found, `${database}-wal`)?.payload).toEqual({ unknown: "notReported" });
      expect(found.copies.map(({ kind, account, generation }) => [kind, account, generation ?? null]).toSorted()).toEqual([
        ["migrationCopy", "a", "g1"],
        ["stagedGeneration", "a", "g2"],
        ["stagedSelector", "a", null],
      ]);
      const destination = found.destinations[0];
      expect(found.destinations.length).toBe(1);
      expect(typeof destination?.available).toBe("number");
      expect(destination?.quota).toEqual({ unknown: "notReported" });
    }));

  test("a hard link and a second root over the same tree are counted once", () =>
    scratch(async (installation) => {
      const mirror = path.join(installation, "mirror");
      await runLifetime(makeLog(), vaultOf(refs), installed(installation));
      const copy = migrationCopyOf(mirror, "a", "g1");
      const linked = path.join(installation, "staging", "copy-link");
      linkSync(copy, linked);
      symlinkSync(mirror, path.join(installation, "mirror-again"));
      const roots: ReadonlyArray<Root> = [...rootsOf(installation), { kind: "mirror", path: path.join(installation, "mirror-again"), storeName: "mirror.db" }];
      const found = await Effect.runPromise(inventory({ roots, selected: selectedIn(mirror) }));
      const inode = lstatSync(copy, { bigint: true }).ino;
      expect(found.items.filter((item) => item.identity?.split(":")[1] === String(inode)).length).toBe(1);
      expect(itemAt(found, copy)?.shared).toBe(true);
      expect(itemAt(found, linked)).toBeUndefined();
      expect(found.items.filter((item) => item.file.includes("mirror-again")).length).toBe(0);
      expect(found.copies.find((entry) => entry.kind === "migrationCopy")?.releases).toBe(0);
      const apparent = found.items.reduce((total, item) => total + Number(item.apparent), 0);
      expect(found.destinations[0]?.apparent).toBe(apparent);
    }));

  test("a file whose allocation cannot be read is marked unknown and offers no release estimate", () =>
    scratch(async (installation) => {
      const mirror = path.join(installation, "mirror");
      await runLifetime(makeLog(), vaultOf(refs), installed(installation));
      const hidden = storeFile(mirror, "a", "g2");
      const unreadable = realpathSync(hidden);
      const denied: Host = {
        ...nodeHost,
        lstat: (file) => {
          if (file === unreadable) throw Object.assign(new Error(`EACCES: permission denied, lstat '${file}'`), { code: "EACCES", errno: -13, syscall: "lstat", path: file });
          return nodeHost.lstat(file);
        },
      };
      const found = await Effect.runPromise(inventory({ roots: rootsOf(installation), selected: selectedIn(mirror), host: denied }));
      expect(itemAt(found, hidden)).toMatchObject({ category: "stagedGeneration", apparent: { unknown: "unreadable" }, allocated: { unknown: "unreadable" }, destination: "unknown" });
      expect(found.copies.find((entry) => entry.kind === "stagedGeneration")?.releases).toEqual({ unknown: "unreadable" });
    }));

  const placedFiles = (installation: string, files: Readonly<Record<string, number>>) => {
    for (const [name, size] of Object.entries(files)) {
      const file = path.join(installation, ...name.split("/"));
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "x".repeat(size));
    }
  };

  const profiled = { "mirror/a/other": 1, "browser/61/profile/Default/Cookies": 20, "browser/62/profile/Default/Cookies": 300, "browser/chrome.json": 4000, "staging/part": 50_000 } as const;

  const sharesAt = async (installation: string, host: Host = nodeHost) => {
    const profiles = [{ account: "a", root: path.join(installation, "browser", "61") }, { account: "b", root: path.join(installation, "browser", "62") }];
    const found = await Effect.runPromise(Effect.flatMap(installedRoots(installation, profiles), (roots) => inventory({ roots, selected: () => Effect.undefined, host })));
    const { accounts, other } = sharesOf(found, [], ["a", "b", "c"]);
    return { accounts: accounts.map(({ share }) => share.apparent), other: other.apparent, total: found.destinations.map(({ apparent }) => apparent) };
  };

  test("a browser profile counts for its account, and a dangling link, a link to a folder outside and the files behind it count nowhere", () =>
    scratch(async (directory) => {
      const installation = path.join(directory, "installation");
      placedFiles(installation, profiled);
      placedFiles(directory, { "outside/large": 600_000 });
      const profile = path.join(installation, "browser", "61", "profile");
      symlinkSync(path.join(directory, "missing"), path.join(profile, "SingletonLock"), "junction");
      symlinkSync(path.join(directory, "outside"), path.join(profile, "Default", "outside"), "junction");
      expect(await sharesAt(installation)).toEqual({ accounts: [21, 300, 0], other: 54_000, total: [54_321] });
    }));

  const refusing = (installation: string, folder: string, code: string): Host => ({
    ...nodeHost,
    readdir: (directory) => {
      if (directory === realpathSync(path.join(installation, ...folder.split("/")))) throw Object.assign(new Error(`${code}: readdir '${directory}'`), { code });
      return nodeHost.readdir(directory);
    },
  });

  const unreadable = { unknown: "unreadable" } as const;

  test.each([
    ["browser/61/profile", { accounts: [unreadable, 300, 0], other: 54_000, total: [unreadable] }],
    ["mirror/a", { accounts: [unreadable, 300, 0], other: 54_000, total: [unreadable] }],
    ["staging", { accounts: [21, 300, 0], other: unreadable, total: [unreadable] }],
    ["browser", { accounts: [unreadable, unreadable, unreadable], other: unreadable, total: [unreadable] }],
    ["mirror", { accounts: [unreadable, unreadable, unreadable], other: unreadable, total: [unreadable] }],
  ])("a refused listing of %s marks the bytes it hides and the total of the destination as unreadable", (folder, expected) =>
    scratch(async (installation) => {
      placedFiles(installation, profiled);
      expect(await sharesAt(installation, refusing(installation, folder, "EACCES"))).toEqual(expected);
    }));

  test("a file and a folder that disappear between listing and reading count as nothing", () =>
    scratch(async (installation) => {
      placedFiles(installation, profiled);
      const host: Host = { ...refusing(installation, "browser/62/profile", "ENOENT"), realpath: nodeHost.realpath };
      const vanishing: Host = { ...host, readdir: (directory) => [...host.readdir(directory), "gone"] };
      expect(await sharesAt(installation, vanishing)).toEqual({ accounts: [21, 0, 0], other: 54_000, total: [54_021] });
    }));

  test("the doctor reads three roots of a stopped installation, marks the live fields unknown and changes no byte", () =>
    scratch(async (installation) => {
      const media = extra[0] === undefined ? path.join(installation, "elsewhere", "media") : path.join(extra[0], path.basename(installation));
      const staging = extra[1] === undefined ? path.join(installation, "staging") : path.join(extra[1], path.basename(installation));
      await runLifetime(makeLog(), vaultOf(refs), installed(installation, { media, ...(extra[1] === undefined ? {} : { staging }) }));
      const before = { installation: treeHashes(installation), media: treeHashes(media), staging: treeHashes(staging) };
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test", "storage-doctor.ts"), installation], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      const report = JSON.parse(stdout) as {
        readonly roots: ReadonlyArray<string>;
        readonly destinations: ReadonlyArray<{ readonly id: string; readonly quota: unknown; readonly available: unknown }>;
        readonly items: ReadonlyArray<{ readonly file: string; readonly category: string; readonly payload: unknown; readonly reusable: unknown }>;
        readonly leases: unknown;
        readonly reclaim: unknown;
      };
      expect(report.roots).toEqual(["mirror", "profile", "staging", "media"]);
      const devices = new Set([installation, media, staging].map((directory) => String(statSync(directory).dev)));
      expect(new Set(report.destinations.map(({ id }) => id))).toEqual(devices);
      expect(report.destinations.every(({ quota }) => JSON.stringify(quota) === JSON.stringify({ unknown: "engineStopped" }))).toBe(true);
      expect(report.items.find((item) => item.file === path.join("media", "photo-1.jpg"))?.category).toBe("media");
      expect(report.items.find((item) => item.file === path.join("mirror", "a", "g1", "mirror.db"))).toMatchObject({ category: "database", payload: { unknown: "storeClosed" }, reusable: { unknown: "storeClosed" } });
      expect({ leases: report.leases, reclaim: report.reclaim }).toEqual({ leases: { unknown: "engineStopped" }, reclaim: { unknown: "engineStopped" } });
      expect({ installation: treeHashes(installation), media: treeHashes(media), staging: treeHashes(staging) }).toEqual(before);
      if (extra.length >= 2) expect(devices.size).toBeGreaterThanOrEqual(3);
    }));
});

describe("storage wiring", () => {
  test("the page reader reads pages through the borrowed handle of the served generation and nothing for another generation or a retired account", () =>
    scratch(async (installation) => {
      const mirror = path.join(installation, "mirror");
      const read = await runLifetime(
        makeLog(),
        vaultOf(refs),
        Effect.gen(function* () {
          yield* installed(installation);
          const fence = yield* openFence(installation, "fresh");
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const handles = yield* handlesAt(mirror, fence, [refs[0], refs[2]], makeLog());
              const pages = borrowedPages(handles, (account, generation) => storeFile(mirror, account, generation));
              const served = yield* pages("a", "g1");
              const other = yield* pages("a", "g2");
              yield* handles.retire("b", "Disconnected");
              const retired = yield* pages("b", "g1");
              return { served, other, retired };
            }),
          );
        }),
      );
      expect(read.served?.pageSize).toBe(4096);
      expect(Number(read.served?.pageCount)).toBeGreaterThan(0);
      expect({ other: read.other, retired: read.retired }).toEqual({ other: undefined, retired: undefined });
    }));

  test("the selected generation comes from selector.json, then from the lifetime row, and an unreadable selector selects nothing", () =>
    scratch(async (installation) => {
      const mirror = path.join(installation, "mirror");
      const lifetimes = Effect.succeed([
        { account: "a", generation: "g1", epoch: 1, state: "open" as const },
        { account: "b", generation: "g1", epoch: 1, state: "open" as const },
        { account: "c", generation: "g7", epoch: 1, state: "open" as const },
      ]);
      const choose = selectedFrom((account) => path.join(mirror, account), lifetimes);
      const chosen = await Effect.runPromise(
        Effect.gen(function* () {
          for (const account of ["a", "b", "c"]) mkdirSync(path.join(mirror, account), { recursive: true });
          yield* published(path.join(mirror, "a"), { generation: "g2", file: path.join("g2", "mirror.db") });
          yield* published(path.join(mirror, "b"), { generation: "g1", file: path.join("g1", "mirror.db") });
          writeFileSync(path.join(mirror, "b", "selector.json"), "{ not json");
          return { a: yield* choose("a"), b: yield* choose("b"), c: yield* choose("c"), d: yield* choose("d") };
        }),
      );
      expect(chosen).toEqual({ a: "g2", b: undefined, c: "g7", d: undefined });
    }));
});
