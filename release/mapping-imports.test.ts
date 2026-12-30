import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import sdk from "../packages/bridge-sdk/package.json" with { type: "json" };
import { type KnownPlace, mappingStops, type TreeFile } from "./bridge-imports.ts";

const fileOf = (file: string, text: string): TreeFile => ({ file, bytes: new TextEncoder().encode(text) });
const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");
const has = (file: string, kind: string, ...places: readonly string[]) => `${file} has ${kind}, places: ${places.length}, at ${places.join(", ")}.`;
const stale = ({ kind, file }: KnownPlace) => `The known ${kind} of ${file} does not fit the tree.`;
const importOf = (name: string, file = "bridge.ts") => expect.stringContaining(`${file}:1 imports ${name}, which `);

const computed = "import() of a computed name";
const loader = 'export const load = (root) => import(new URL("node_modules/lib/index.js", root).href);\n';
const known: KnownPlace = { file: "bridge.mjs", sha256: digestOf(loader), kind: computed, places: 1 };
const unknown = has("bridge.mjs", computed, "1:31");

const forms = {
  "import() of a computed name": ["await import(name);", "2:7"],
  "require() of a computed name": ["require(name);", "2:1"],
  "import of a package that Bun replaces": ['import "undici";', "2:1"],
  Worker: ["new Worker(name);", "2:5"],
  eval: ["eval(name);", "2:1"],
  Function: ["new Function(name);", "2:5"],
  _compile: ["module._compile(name, name);", "2:8"],
  "node:vm": ['import "node:vm";', "2:8"],
  "node:child_process": ['import "node:child_process";', "2:8"],
  "node:cluster": ['import "node:cluster";', "2:8"],
  "bun:ffi": ['import "bun:ffi";', "2:8"],
  dlopen: ["process.dlopen({ exports: {} }, name);", "2:9"],
  loadExtension: ["db.loadExtension(name);", "2:1"],
  execve: ["process.execve(name, [name]);", "2:9"],
  Bun: ["Bun.spawn([name]);", "2:1"],
  BUN_BE_BUN: ['process.env.BUN_BE_BUN = "1";', "2:13"],
  BUN_OPTIONS: ["process.env.BUN_OPTIONS = name;", "2:13"],
  "a syntax error": ["const = ;", "2:7"],
} satisfies Readonly<Record<KnownPlace["kind"], readonly [string, string]>>;

describe("the code of a bridge", () => {
  test("stops at the import of a library by its folder, until an entry names the place", async () => {
    const files = [fileOf("bridge.mjs", loader)];
    expect({ unnamed: await mappingStops(files, []), named: await mappingStops(files, [known]) }).toEqual({ unnamed: [unknown], named: [] });
  });

  test.each(Object.entries(forms))("stops at %s, in TypeScript and in JavaScript", async (kind, [text, at]) => {
    const stops = await Promise.all([["bridge.ts", "const name: string = String();"], ["bridge.mjs", "const name = String();"]].map(([file = "", first]) => mappingStops([fileOf(file, `${first}\n${text}\n`)], [])));
    expect(stops).toEqual([[has("bridge.ts", kind, at)], [has("bridge.mjs", kind, at)]]);
  });

  test.each([
    ["a template", "import(`${name}`);", "1:1"],
    ["a sum", 'import("s" + name);', "1:1"],
    ["a choice", 'import(name ? "effect" : "stray");', "1:1"],
    ["a call with options", 'import(name, { with: { type: "json" } });', "1:1"],
    ["a cast", "import(name as string);", "1:1"],
    ["a generic function", "const load = <A>(name: string) => import(name) as Promise<A>;", "1:35"],
    ["the base of a class", "class Held extends (await import(name)).Held {}", "1:27"],
    ["the value of an enum", "enum Held { a = Number(import(name)) }", "1:24"],
  ])("stops at a computed name in %s", async (_, text, at) => {
    expect(await mappingStops([fileOf("bridge.ts", text)], [])).toEqual([has("bridge.ts", computed, at)]);
  });

  test("stops at a program of Bun behind a cast", async () => {
    expect(await mappingStops([fileOf("bridge.ts", '(Bun as Shell).spawn(["a"]);')], [])).toEqual([has("bridge.ts", "Bun", "1:2")]);
  });

  test("is read in each file, whatever its kind of script", async () => {
    const names = ["a.ts", "b.mts", "c.cts", "d.js", "e.mjs", "f.cjs"];
    expect(await mappingStops(names.map((name) => fileOf(`src/${name}`, "import(name);")), [])).toEqual(names.map((name) => has(`src/${name}`, computed, "1:1")));
  });

  test("may import effect and each part of the SDK", async () => {
    const parts = Object.keys(sdk.exports).map((part) => path.posix.join(sdk.name, part));
    const text = ["effect", "effect/Schema", ...parts].map((name) => `import ${JSON.stringify(name)};`).join("\n");
    expect(parts).toContain(`${sdk.name}/connect`);
    expect(await mappingStops([fileOf("bridge.ts", text)], [])).toEqual([]);
  });

  test.each(["stray", "effect-stray", `${sdk.name}-stray`, path.posix.join(sdk.name, "../core"), "@effect/stray", "./absent.ts", "../stray.ts", import.meta.path])("stops at an import of %s", async (name) => {
    expect(await mappingStops([fileOf("bridge.ts", `import ${JSON.stringify(name)};`)], [])).toEqual([importOf(name)]);
  });

  test("stops at a package that lies beside it, which no device gets", async () => {
    const beside = [fileOf("node_modules/stray/package.json", '{"name":"stray","version":"1.0.0"}'), fileOf("node_modules/stray/index.js", "export const a = 1;")];
    expect(await mappingStops([fileOf("bridge.ts", 'import { a } from "stray";'), ...beside], [])).toEqual([importOf("stray")]);
  });

  test.each(["native.node", "library.wasm", "view.tsx"])("stops at an import of the file %s, which the release does not read", async (name) => {
    expect(await mappingStops([fileOf("bridge.ts", `import "./${name}";`), fileOf(name, "")], [])).toEqual([importOf(`./${name}`)]);
  });

  test("may name in a type what it may not run", async () => {
    const text = [
      'import type { Subprocess } from "bun";',
      'import type { ChildProcess } from "node:child_process";',
      'import type { Client } from "lib";',
      'export type { Message } from "lib";',
      'type Library = typeof import("lib");',
      "interface Held { readonly thread: Worker; readonly run: Function; readonly server: Bun.Server<undefined> }",
      "export const read = (held: Held, library: Library, child: ChildProcess | Subprocess, client?: Client) => [held, library, child, client] as readonly (Function | Worker | object | undefined)[];",
    ].join("\n");
    expect(await mappingStops([fileOf("bridge.ts", text)], [])).toEqual([]);
  });

  test("passes for the whole fixture bridge", async () => {
    const folder = path.join(import.meta.dir, "..", "fixtures", "chat");
    const names = (await readdir(folder, { withFileTypes: true })).filter((entry) => entry.isFile()).map(({ name }) => name);
    const files = await Promise.all(names.map(async (file) => ({ file, bytes: await readFile(path.join(folder, file)) })));
    expect(names).toContain("bridge.ts");
    expect(await mappingStops(files, [])).toEqual([]);
  });
});

describe("a known place in the code of a bridge", () => {
  const plain = "export const load = undefined;\n";
  const twice = `${loader}export const again = (name) => import(name);\n`;
  const inLibrary = { ...known, file: "node_modules/lib/index.mjs" };

  test.each([
    ["whose file is gone", [["other.mjs", plain]], known, [stale(known)]],
    ["whose place is gone from the same file", [["bridge.mjs", plain]], { ...known, sha256: digestOf(plain) }, [stale(known)]],
    ["whose file has other bytes", [["bridge.mjs", `${loader}\n`]], known, [unknown, stale(known)]],
    ["whose file has one more place", [["bridge.mjs", twice]], { ...known, sha256: digestOf(twice) }, [has("bridge.mjs", computed, "1:31", "2:32"), stale(known)]],
    ["of another kind", [["bridge.mjs", loader]], { ...known, kind: "eval" }, [unknown, stale({ ...known, kind: "eval" })]],
    ["of a library with the same bytes", [["bridge.mjs", loader]], inLibrary, [unknown, stale(inLibrary)]],
  ] satisfies readonly (readonly [string, readonly (readonly [string, string])[], KnownPlace, readonly string[]])[])("stops the release for an entry %s", async (_, files, entry, stops) => {
    expect(await mappingStops(files.map(([name, text]) => fileOf(name, text)), [entry])).toEqual(stops);
  });
});
