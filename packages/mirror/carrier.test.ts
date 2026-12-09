import { describe, expect, test } from "bun:test";
import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { installedAddon, layerAt } from "./carrier.ts";
import { open } from "./store.ts";
import { carrier, optionsOf, scratch } from "./test/support.ts";

const outcomeWith = (file: string, store: string) =>
  Effect.runPromise(
    Effect.scoped(open(optionsOf(store, { generation: "fresh" }))).pipe(
      Effect.provide(Layer.merge(layerAt(file), Reactivity.layer)),
      Effect.match({ onFailure: (error) => error, onSuccess: () => ({ _tag: "Opened" }) }),
    ),
  );

describe("installed carrier", () => {
  test.each([
    ["darwin", "/Users/a/Applications/OwnMCP.app/Contents/MacOS/ownmcp-engine", "/Users/a/Applications/OwnMCP.app/Contents/Frameworks/ownmcp-sqlcipher.node"],
    ["win32", "C:\\Users\\a\\AppData\\Local\\OwnMCP\\ownmcp-engine.exe", "C:\\Users\\a\\AppData\\Local\\OwnMCP\\ownmcp-sqlcipher.node"],
    ["linux", "/usr/bin/ownmcp-engine", "/usr/lib/ownmcp/ownmcp-sqlcipher.node"],
  ] as const)("on %s the addon path follows the engine executable and the package layout", (platform, executable, expected) => {
    expect(installedAddon(executable, platform)).toBe(expected);
  });

  test("the installed layer ignores the working directory, PATH, the environment and the test override OWNMCP_TEST_ADDON, and refuses before a store file appears", async () => {
    await scratch(async (directory) => {
      const decoy = path.join(directory, "decoy");
      const stores = path.join(directory, "stores");
      await mkdir(decoy);
      await mkdir(stores);
      const planted = path.join(decoy, "ownmcp-sqlcipher.node");
      await copyFile(carrier.path, planted);
      const overrides = Object.fromEntries(["OWNMCP_TEST_ADDON", "OWNMCP_SQLCIPHER_ADDON", "OWNMCP_SQLCIPHER", "OWNMCP_ADDON", "OWNMCP_NATIVE_DIR", "SQLCIPHER_ADDON"].map((name) => [name, planted]));
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test", "installed-open.ts"), path.join(stores, "store.db")], {
        cwd: decoy,
        env: { ...process.env, ...overrides, PATH: `${decoy}${path.delimiter}${process.env["PATH"] ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [output, errors, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
      expect({ exitCode, errors }).toEqual({ exitCode: 0, errors: "" });
      expect(JSON.parse(output)).toEqual({ _tag: "CarrierUnavailable", reason: "Absent", path: installedAddon(process.execPath), detail: "no file exists at the addon path" });
      expect(await readdir(stores)).toEqual([]);
    });
  });

  test("a missing or unloadable addon refuses typed before a store file appears", async () => {
    await scratch(async (directory) => {
      const garbage = path.join(directory, "garbage.node");
      await writeFile(garbage, "not a shared library");
      const stores = path.join(directory, "stores");
      await mkdir(stores);
      const store = path.join(stores, "store.db");
      expect(await outcomeWith(path.join(directory, "missing.node"), store)).toMatchObject({ _tag: "CarrierUnavailable", reason: "Absent" });
      expect(await outcomeWith(garbage, store)).toMatchObject({ _tag: "CarrierUnavailable", reason: "Unloadable", path: garbage });
      expect(await outcomeWith(directory, store)).toMatchObject({ _tag: "CarrierUnavailable", reason: "Unloadable" });
      expect(await readdir(stores)).toEqual([]);
      expect(await outcomeWith(carrier.path, store)).toEqual({ _tag: "Opened" });
    });
  });
});
