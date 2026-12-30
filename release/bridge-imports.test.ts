import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { importStops, type KnownPlace, type TreeFile } from "./bridge-imports.ts";

const folder = "node_modules/lib";
const fileOf = (name: string, text: string): TreeFile => ({ file: `${folder}/${name}`, bytes: new TextEncoder().encode(text) });
const tree = (files: Readonly<Record<string, string>>) => [
  { file: "node_modules/in-tree/package.json", bytes: new TextEncoder().encode('{"name":"in-tree","version":"1.0.0","exports":{"import":"./e.mjs","require":"./r.cjs"}}') },
  { file: "node_modules/in-tree/e.mjs", bytes: new TextEncoder().encode("export const a = 1;") },
  { file: "node_modules/in-tree/r.cjs", bytes: new TextEncoder().encode("exports.a = 1;") },
  ...Object.entries({ "package.json": '{"name":"lib","version":"1.0.0"}', ...files }).map(([name, text]) => fileOf(name, text)),
];
const stopsOf = (text: string) => importStops([tree({ "index.mjs": `"first";\n${text}\n` })], []);
const at = `${folder}/index.mjs:2`;

describe("the imports of a library", () => {
  test.each([
    ["a package outside the tree", 'import "stray";', `${at} imports stray, which leads to nothing in the tree.`],
    ["a package outside the tree that is exported again", 'export * from "stray";', `${at} imports stray, which leads to nothing in the tree.`],
    ["a named export of a package outside the tree", 'export { a } from "stray";', `${at} imports stray, which leads to nothing in the tree.`],
    ["a package outside the tree in a call", 'await import("stray").catch(() => {});', `${at} imports stray, which leads to nothing in the tree.`],
    ["a package outside the tree in a template without a value", "await import(`stray`);", `${at} imports stray, which leads to nothing in the tree.`],
    ["a file of the system", 'import "/etc/hostname";', `${at} imports /etc/hostname, which leads to a file outside the tree.`],
    ["an address", 'import "data:text/javascript,1";', `${at} imports data:text/javascript,1, which leads to a file outside the tree.`],
    ["an export that Bun replaces", 'export { a } from "undici";', `${at} has import of a package that Bun replaces.`],
    ["a call for a package that Bun replaces", 'await import("undici");', `${at} has import of a package that Bun replaces.`],
    ["a name from a template", "const s = 1; await import(`${s}`);", `${at} has import() of a computed name.`],
    ["a name from a sum", 'const s = "tray"; await import("s" + s);', `${at} has import() of a computed name.`],
    ["eval", "eval(\"import('stray')\");", `${at} has eval.`],
    ["eval under another name", "const run = (0, eval);", `${at} has eval.`],
    ["eval of the global object", 'globalThis["eval"]("1");', `${at} has eval.`],
    ["a new Function", 'new Function("s", "return import(s)");', `${at} has Function.`],
    ["a call of Function", 'Function("return this")();', `${at} has Function.`],
    ["Function of the global object", 'new globalThis.Function("return this");', `${at} has Function.`],
    ["Function through call", 'Function.call(null, "return this");', `${at} has Function.`],
    ["Function under another name", "const make = Function;", `${at} has Function.`],
    ["the constructor of a function", '(() => {}).constructor("return this");', `${at} has Function.`],
    ["a Worker under another name", 'import { Worker as Thread } from "node:worker_threads";', `${at} has Worker.`],
    ["node:vm", 'import vm from "node:vm";', `${at} has node:vm.`],
    ["node:vm through require", 'import { createRequire } from "node:module"; createRequire(import.meta.url)("vm");', `${at} has node:vm.`],
    ["a Worker", 'new Worker("./other.mjs");', `${at} has Worker.`],
    ["a Worker of node:worker_threads", 'import threads from "node:worker_threads"; new threads.Worker("./other.mjs");', `${at} has Worker.`],
    ["a file that is no JavaScript", "const = ;", `${at} is no JavaScript that the release can read.`],
  ])("stop at %s, with file and line", async (_, text, stop) => {
    expect(await stopsOf(text)).toContain(stop);
  });

  test("stop at a file that the release does not read", async () => {
    expect(await importStops([tree({ "index.js": 'import "./source.ts";', "source.ts": 'import "stray";' })], [])).toEqual([`${folder}/index.js:1 imports ./source.ts, which leads to ${folder}/source.ts, which is neither JavaScript nor JSON.`]);
  });

  test("may lead to the tree and to built-in modules, beside words that look like a refused form", async () => {
    const text = [
      'import { a } from "in-tree";',
      'import fs from "fs";',
      'import "node:crypto";',
      'import data from "./data.json" with { type: "json" };',
      'export { b } from "./other.js";',
      'const held = { eval: 1, isFunction: (value) => value instanceof Function, name: Function.prototype.name, kind: this?.constructor };',
      "const made = (constructor) => constructor(1);",
      'const words = "import(stray) eval() new Worker() new Function()";',
      "/** @type {import('stray').Stray} */",
      "export const all = [a, fs, data, held, made, words, import.meta.url];",
    ].join("\n");
    expect(await importStops([tree({ "index.mjs": text, "data.json": "{}", "other.js": "export const b = 2;" })], [])).toEqual([]);
  });

  test("are read in the tree of each target", async () => {
    const files = tree({ "index.mjs": 'import "in-tree";' });
    expect(await importStops([files, files.filter(({ file }) => !file.startsWith("node_modules/in-tree/"))], [])).toEqual([`${folder}/index.mjs:1 imports in-tree, which leads to nothing in the tree.`]);
  });
});

describe("a known place", () => {
  const text = 'export const run = () => Function("return this");\n';
  const known: KnownPlace = { file: `${folder}/index.mjs`, sha256: createHash("sha256").update(text).digest("hex"), kind: "Function", places: 1 };
  const stale = `The known Function of ${folder}/index.mjs does not fit the tree.`;
  const unknown = `${folder}/index.mjs:1 has Function.`;

  test("passes as it was read", async () => {
    expect(await importStops([tree({ "index.mjs": text })], [known])).toEqual([]);
  });

  test.each([
    ["in a file with one more byte", { "index.mjs": `${text}\n` }, known, [unknown, stale]],
    ["with another number of places", { "index.mjs": text }, { ...known, places: 2 }, [unknown, stale]],
    ["of another kind", { "index.mjs": text }, { ...known, kind: "eval" as const }, [unknown, `The known eval of ${folder}/index.mjs does not fit the tree.`]],
    ["in a file with the same bytes and another name", { "copy.mjs": text }, known, [`${folder}/copy.mjs:1 has Function.`, stale]],
  ])("stops %s", async (_, files, entry, stops) => {
    expect(await importStops([tree(files)], [entry])).toEqual(stops);
  });
});
