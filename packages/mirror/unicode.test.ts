import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dataFile, libraryFile } from "@ownmcp.dev/icu/build";
import { libraryName, pinned } from "@ownmcp.dev/icu";
import { Cause, Effect, Exit } from "effect";
import { scratch } from "./test/support.ts";
import { createHash } from "node:crypto";
import { installedUnicode, selected, unicodeAt } from "./unicode.ts";

const child = path.join(import.meta.dir, "test", "unicode-child.ts");

const inChild = async (args: ReadonlyArray<string>, options: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> } = {}) => {
  const spawned = Bun.spawn([process.execPath, child, ...args], { cwd: options.cwd ?? process.cwd(), env: { ...process.env, ...options.env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([spawned.stdout.text(), spawned.exited]);
  if (code !== 0) throw new Error(`the child exited with ${code}: ${await spawned.stderr.text()}`);
  return JSON.parse(stdout);
};

const itemOf = (common: Uint8Array, name: string) => {
  const view = new DataView(common.buffer, common.byteOffset, common.byteLength);
  const table = view.getUint16(0, true);
  const count = view.getUint32(table, true);
  const entries = Array.from({ length: count }, (_, index) => ({ name: view.getUint32(table + 4 + index * 8, true), data: view.getUint32(table + 8 + index * 8, true) }));
  const nameAt = (offset: number) => new TextDecoder().decode(common.subarray(table + offset, common.indexOf(0, table + offset)));
  const index = entries.findIndex((entry) => nameAt(entry.name) === name);
  const start = table + (entries[index]?.data ?? 0);
  const end = index + 1 < count ? table + (entries[index + 1]?.data ?? 0) : common.length;
  return common.subarray(start, end);
};

describe("the Unicode service of stored search", () => {
  test("resolves the library and data at their fixed package paths beside the engine", () => {
    expect([installedUnicode("/Applications/OwnMCP.app/Contents/MacOS/ownmcp-engine", "darwin"), installedUnicode("C:\\Program Files\\OwnMCP\\ownmcp-engine.exe", "win32"), installedUnicode("/usr/bin/ownmcp-engine", "linux")]).toEqual([
      { library: "/Applications/OwnMCP.app/Contents/Frameworks/libownmcp-icu.dylib", data: "/Applications/OwnMCP.app/Contents/Resources/icudt79l.dat" },
      { library: "C:\\Program Files\\OwnMCP\\ownmcp-icu.dll", data: "C:\\Program Files\\OwnMCP\\icudt79l.dat" },
      { library: "/usr/lib/ownmcp/libownmcp-icu.so", data: "/usr/lib/ownmcp/icudt79l.dat" },
    ]);
  });

  test("the production loader loads a selected library and refuses one whose digest the selection does not name as Unqualified, even with the selected data", async () => {
    const files = { library: libraryFile(), data: dataFile() };
    const librarySha256 = createHash("sha256").update(readFileSync(files.library)).digest("hex");
    const choice = (library: string) => ({ target: "test-x64", candidate: "candidate", run: 1, librarySha256: library, dataSha256: pinned.dataSha256 });
    const exits = await Promise.all([choice(librarySha256), choice("0".repeat(64)), undefined].map((entry) => Effect.runPromiseExit(unicodeAt(files, selected(entry)))));
    expect(exits.map((exit) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit.value.info.librarySha256))).toMatchObject([
      librarySha256,
      { _tag: "UnicodeUnavailable", reason: "Unqualified", path: files.library },
      { _tag: "UnicodeUnavailable", reason: "Unqualified", path: files.library },
    ]);
  });

  test("a missing library or data file reads Absent with its path", async () => {
    await scratch(async (directory) => {
      const exits = await Promise.all([
        Effect.runPromiseExit(unicodeAt({ library: path.join(directory, libraryName()), data: dataFile() })),
        Effect.runPromiseExit(unicodeAt({ library: libraryFile(), data: path.join(directory, pinned.dataName) })),
      ]);
      expect(exits.map((exit) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : "loaded"))).toMatchObject([
        { _tag: "UnicodeUnavailable", reason: "Absent", path: path.join(directory, libraryName()) },
        { _tag: "UnicodeUnavailable", reason: "Absent", path: path.join(directory, pinned.dataName) },
      ]);
    });
  });

  test("a data file with one changed byte reads DataMismatch and loads no library", async () => {
    await scratch(async (directory) => {
      const changed = path.join(directory, pinned.dataName);
      const bytes = new Uint8Array(readFileSync(dataFile()));
      bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
      writeFileSync(changed, bytes);
      expect(await inChild(["files", libraryFile(), changed])).toEqual({ unavailable: "DataMismatch", path: changed });
    });
  });

  test("an ICU_DATA directory with word break rules under the grapheme name leaves grapheme boundaries unchanged", async () => {
    await scratch(async (directory) => {
      const word = itemOf(new Uint8Array(readFileSync(dataFile())), "icudt79l/brkitr/word.brk");
      for (const folder of [path.join(directory, "icudt79l", "brkitr"), path.join(directory, "brkitr")]) {
        mkdirSync(folder, { recursive: true });
        writeFileSync(path.join(folder, "char.brk"), word);
      }
      expect(await inChild(["files", libraryFile(), dataFile()], { env: { ICU_DATA: directory } })).toEqual({ nfc: [0xe9, 0xc5], graphemes: [0, 1, 2, 3, 4] });
    });
  });

  test("an installed engine without its own files reads Absent while cwd, PATH and ICU_DATA hold a library and data", async () => {
    await scratch(async (directory) => {
      for (const file of [libraryFile(), dataFile()]) copyFileSync(file, path.join(directory, path.basename(file)));
      const engine = path.join(directory, "missing", "bin", "ownmcp-engine");
      const outcome = await inChild(["installed", engine], { cwd: directory, env: { PATH: `${directory}${path.delimiter}${process.env["PATH"] ?? ""}`, ICU_DATA: directory } });
      expect(outcome).toEqual({ unavailable: "Absent", path: installedUnicode(engine).library });
    });
  });
});
