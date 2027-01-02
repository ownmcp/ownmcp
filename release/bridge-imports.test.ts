import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { builtinModules } from "node:module";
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
const has = (kind: string, ...places: readonly string[]) => `${folder}/index.mjs has ${kind}, places: ${places.length}, at ${places.join(", ")}.`;

describe("the imports of a library", () => {
  test.each([
    ["a package outside the tree", 'import "stray";', `${at} imports stray, which leads to nothing in the tree.`],
    ["a package outside the tree that is exported again", 'export * from "stray";', `${at} imports stray, which leads to nothing in the tree.`],
    ["a named export of a package outside the tree", 'export { a } from "stray";', `${at} imports stray, which leads to nothing in the tree.`],
    ["a package outside the tree in a call", 'await import("stray").catch(() => {});', `${at} imports stray, which leads to nothing in the tree.`],
    ["a package outside the tree in a template without a value", "await import(`stray`);", `${at} imports stray, which leads to nothing in the tree.`],
    ["a file of the system", `import ${JSON.stringify(import.meta.path)};`, `${at} imports ${import.meta.path}, which leads to a file outside the tree.`],
    ["an address", 'import "data:text/javascript,1";', `${at} imports data:text/javascript,1, which leads to a file outside the tree.`],
    ["an export that Bun replaces", 'export { a } from "undici";', has("import of a package that Bun replaces", "2:1")],
    ["a call for a package that Bun replaces", 'await import("undici");', has("import of a package that Bun replaces", "2:7")],
    ["the package ws that Bun replaces", 'import "ws";', has("import of a package that Bun replaces", "2:1")],
    ["a part of a package that Bun replaces", 'import "abort-controller/polyfill";', has("import of a package that Bun replaces", "2:1")],
    ["a name from a template", "const s = 1; await import(`${s}`);", has("import() of a computed name", "2:20")],
    ["a name from a sum", 'const s = "tray"; await import("s" + s);', has("import() of a computed name", "2:25")],
    ["a name from a variable", 'const n = "cluster"; await import(n);', has("import() of a computed name", "2:28")],
    ["a required name from a variable", 'const n = "cluster"; require(n);', has("require() of a computed name", "2:22")],
    ["a required name from a sum", 'require("clus" + "ter");', has("require() of a computed name", "2:1")],
    ["a required name from a template", "const s = 1; require(`${s}`);", has("require() of a computed name", "2:14")],
    ["a require without a name", "require();", has("require() of a computed name", "2:1")],
    ["a name for a made require", 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); require(name);', has("require() of a computed name", "2:94")],
    ["a name for the require of the module", "module.require(name);", has("require() of a computed name", "2:8")],
    ["a name for the require of the global object", 'globalThis["require"](name);', has("require() of a computed name", "2:1")],
    ["a name for a module of the process", "process.getBuiltinModule(name);", has("require() of a computed name", "2:9")],
    ["require through call", 'require.call(null, "cluster");', has("require() of a computed name", "2:1")],
    ["require under another name", 'const load = require; load("cluster");', has("require() of a computed name", "2:14")],
    ["require as an argument", "start(require);", has("require() of a computed name", "2:7")],
    ["require as an argument after a text", 'start("fs", require);', has("require() of a computed name", "2:13")],
    ["require out of the module", "const { require: load } = module;", has("require() of a computed name", "2:9")],
    ["a made require under another name", 'import { createRequire } from "node:module"; const load = createRequire(import.meta.url);', has("require() of a computed name", "2:59")],
    ["a made require with a computed name", 'import { createRequire } from "node:module"; createRequire(import.meta.url)(name);', has("require() of a computed name", "2:46")],
    ["the maker of a require under another name", 'import { createRequire as make } from "node:module";', has("require() of a computed name", "2:10")],
    ["eval", "eval(\"import('stray')\");", has("eval", "2:1")],
    ["eval under another name", "const run = (0, eval);", has("eval", "2:17")],
    ["eval of the global object", 'globalThis["eval"]("1");', has("eval", "2:1")],
    ["a new Function", 'new Function("s", "return import(s)");', has("Function", "2:5")],
    ["a call of Function", 'Function("return this")();', has("Function", "2:1")],
    ["Function of the global object", 'new globalThis.Function("return this");', has("Function", "2:16")],
    ["Function through call", 'Function.call(null, "return this");', has("Function", "2:1")],
    ["Function under another name", "const make = Function;", has("Function", "2:14")],
    ["the constructor of a function", '(() => {}).constructor("return this");', has("Function", "2:1")],
    ["a Worker under another name", 'import { Worker as Thread } from "node:worker_threads";', has("Worker", "2:10")],
    ["a module that compiles a text", 'import Module from "node:module"; new Module("a")._compile("1", "a");', has("_compile", "2:51")],
    ["each place of a line", 'eval("1"); eval("2");', has("eval", "2:1", "2:12")],
    ["node:vm", 'import vm from "node:vm";', has("node:vm", "2:16")],
    ["node:vm through require", 'import { createRequire } from "node:module"; createRequire(import.meta.url)("vm");', has("node:vm", "2:77")],
    ["a Worker", 'new Worker("./other.mjs");', has("Worker", "2:5")],
    ["a Worker of node:worker_threads", 'import threads from "node:worker_threads"; new threads.Worker("./other.mjs");', has("Worker", "2:56")],
    ["node:child_process", 'import { fork } from "node:child_process";', has("node:child_process", "2:22")],
    ["node:child_process through require", 'import { createRequire } from "node:module"; createRequire(import.meta.url)("child_process");', has("node:child_process", "2:77")],
    ["node:child_process of the process", 'process.getBuiltinModule("child_process");', has("node:child_process", "2:26")],
    ["node:cluster", 'import cluster from "node:cluster";', has("node:cluster", "2:21")],
    ["node:cluster through require", 'const cluster = require("cluster");', has("node:cluster", "2:25")],
    ["node:cluster through a made require", 'import { createRequire } from "node:module"; createRequire(import.meta.url)("cluster");', has("node:cluster", "2:77")],
    ["node:cluster of the module", 'module.require("cluster");', has("node:cluster", "2:16")],
    ["node:cluster of the process", 'process.getBuiltinModule("cluster");', has("node:cluster", "2:26")],
    ["a native file", 'process.dlopen({ exports: {} }, "/native.node");', has("dlopen", "2:9")],
    ["a native file under another name", "const { dlopen: load } = process;", has("dlopen", "2:9")],
    ["an extension of a database", 'db.loadExtension("/vec0.so");', has("loadExtension", "2:1")],
    ["an extension taken from a database", 'const { loadExtension } = db; loadExtension.call(db, "/vec0.so");', has("loadExtension", "2:9")],
    ["an extension taken under another name", 'const { loadExtension: load } = db; load.call(db, "/vec0.so");', has("loadExtension", "2:9")],
    ["an extension taken without a declaration", "let loadExtension; ({ loadExtension } = db);", has("loadExtension", "2:23")],
    ["another SQLite library", 'import { Database } from "bun:sqlite"; Database.setCustomSQLite("/x.so");', has("setCustomSQLite", "2:40")],
    ["another SQLite library, taken", "const { setCustomSQLite: use } = Database;", has("setCustomSQLite", "2:9")],
    ["a name in quotes in a pattern", 'const { "eval": run } = globalThis;', has("eval", "2:9")],
    ["a name in brackets in a pattern", "const { [`eval`]: run } = globalThis;", has("eval", "2:10")],
    ["a name in quotes in a pattern without a declaration", 'let run; ({ "eval": run } = globalThis);', has("eval", "2:13")],
    ["Bun in quotes in a pattern", 'const { "Bun": bun } = globalThis;', has("Bun", "2:9")],
    ["a loader in quotes in a pattern", 'const { "getBuiltinModule": load } = process;', has("require() of a computed name", "2:9")],
    ["an import in quotes", 'import { "createRequire" as make } from "node:module";', has("require() of a computed name", "2:10")],
    ["an export in quotes", 'export { "createRequire" as make } from "node:module";', has("require() of a computed name", "2:10")],
    ["a pattern in a pattern", "let run; ({ a: { eval: run } } = { a: globalThis });", has("eval", "2:18")],
    ["a pattern in a list", "let run; [{ eval: run }] = [globalThis];", has("eval", "2:13")],
    ["a pattern in the rest of a list", "let run; [...[{ eval: run }]] = [globalThis];", has("eval", "2:17")],
    ["a pattern with a value of its own", "let run; ({ a: { eval: run } = globalThis } = {});", has("eval", "2:18")],
    ["a pattern of a loop", "let run; for ({ eval: run } of [globalThis]);", has("eval", "2:17")],
    ["a program in place of the worker", 'process.execve("/bin/sh", ["sh"]);', has("execve", "2:9")],
    ["bun:ffi", 'import { linkSymbols } from "bun:ffi";', has("bun:ffi", "2:29")],
    ["bun:ffi of Bun", "Bun.FFI.linkSymbols({});", has("bun:ffi", "2:1")],
    ["a program of Bun", 'Bun.spawn(["a"]);', has("Bun", "2:1")],
    ["a program of Bun that ends first", 'globalThis.Bun["spawnSync"](["a"]);', has("Bun", "2:1")],
    ["a shell of Bun", "await Bun.$`a`;", has("Bun", "2:7")],
    ["a part of Bun", "const { spawn } = globalThis.Bun;", has("Bun", "2:19")],
    ["a job of the system", 'Bun.cron("./a.js", "0 * * * *", "a");', has("Bun", "2:1")],
    ["an editor", 'Bun.openInEditor("a");', has("Bun", "2:1")],
    ["a browser", "new Bun.WebView();", has("Bun", "2:5")],
    ["another graph of modules", "new Bun.ModuleGraph();", has("Bun", "2:5")],
    ["a plugin that finds packages", 'Bun.plugin({ name: "a", setup });', has("Bun", "2:1")],
    ["Bun assigned out of the global object", "({ Bun: other } = globalThis);", has("Bun", "2:4")],
    ["Function assigned out of the global object", "({ Function: make } = globalThis);", has("Function", "2:4")],
    ["Bun out of the global object", "const { Bun: other } = globalThis;", has("Bun", "2:9")],
    ["a computed member of Bun", 'const name = "sp" + "awn"; Bun[name](["a"]);', has("Bun", "2:28")],
    ["Bun under another name", "let other; other = Bun;", has("Bun", "2:20")],
    ["Bun as an argument", "start(Bun);", has("Bun", "2:7")],
    ["a copy of Bun", "const other = { ...Bun };", has("Bun", "2:20")],
    ["Bun or another value", "const b = globalThis.Bun || {};", has("Bun", "2:11")],
    ["Bun or another value in place of nothing", "if (globalThis.Bun ?? other) go();", has("Bun", "2:5")],
    ["Bun assigned in a condition", "if (b = globalThis.Bun) go();", has("Bun", "2:9")],
    ["Bun behind a comma in a condition", "if ((go(), globalThis.Bun)) go();", has("Bun", "2:12")],
    ["Bun compared in a condition", "if (x === globalThis.Bun) go();", has("Bun", "2:11")],
    ["Bun as a branch", "const b = c ? globalThis.Bun : 0;", has("Bun", "2:15")],
    ["Bun as the other branch", "const b = c ? 0 : globalThis.Bun;", has("Bun", "2:19")],
    ["Bun as an argument in a condition", "if (f(globalThis.Bun)) go();", has("Bun", "2:7")],
    ["Bun at the start of a loop", "for (b = 0, Bun; c; ) go();", has("Bun", "2:13")],
    ["Bun after each round of a loop", "for (; c; Bun) go();", has("Bun", "2:11")],
    ["Bun with another sign", "const b = +Bun;", has("Bun", "2:12")],
    ["the module bun", 'import { $ } from "bun";', has("Bun", "2:19")],
    ["the module bun that is exported again", 'export { spawn } from "bun";', has("Bun", "2:23")],
    ["the module bun in a call", 'await import("bun");', has("Bun", "2:14")],
    ["the variable that makes OwnMCP a plain Bun", 'const env = { BUN_BE_BUN: "1" };', has("BUN_BE_BUN", "2:15")],
    ["the same variable in quotes", 'process.env["BUN_BE_BUN"] = "1";', has("BUN_BE_BUN", "2:13")],
    ["the variable with options for Bun", 'process.env.BUN_OPTIONS = "--preload=./a.js";', has("BUN_OPTIONS", "2:13")],
    ["the network in an import", 'import net from "node:net";', has("network", "2:17")],
    ["the network through require", 'const http = require("http");', has("network", "2:22")],
    ["the network through a made require", 'import { createRequire } from "node:module"; createRequire(import.meta.url)("dns");', has("network", "2:77")],
    ["the network of the process", 'process.getBuiltinModule("tls");', has("network", "2:26")],
    ["the network in an import call", 'await import("node:dns/promises");', has("network", "2:14")],
    ["fetch", 'await fetch("https://example.com");', has("network", "2:7")],
    ["fetch of the global object", 'await globalThis.fetch("https://example.com");', has("network", "2:7")],
    ["fetch of the global object in brackets", 'await globalThis["fetch"]("https://example.com");', has("network", "2:7")],
    ["fetch as a default", "const open = (own = globalThis.fetch) => own;", has("network", "2:21")],
    ["fetch of the global object under another name", 'const root = typeof globalThis === "undefined" ? self : globalThis; root.fetch("a");', has("network", "2:69")],
    ["fetch under another name", "const send = own ?? fetch;", has("network", "2:21")],
    ["fetch out of the global object", 'const { fetch } = globalThis; fetch("a");', has("network", "2:9")],
    ["fetch out of the global object under another name", "const { fetch: send } = globalThis;", has("network", "2:9")],
    ["fetch assigned out of the global object", "let send; ({ fetch: send } = globalThis);", has("network", "2:14")],
    ["fetch in an object", "const own = { fetch };", has("network", "2:15")],
    ["a WebSocket", 'new WebSocket("wss://example.com");', has("network", "2:5")],
    ["a stream of events", 'new EventSource("https://example.com");', has("network", "2:5")],
    ["a request of a page", "new XMLHttpRequest();", has("network", "2:5")],
    ["fetch of Bun", 'await Bun.fetch("https://example.com");', has("network", "2:7")],
    ["a file that is no JavaScript", "const = ;", has("a syntax error", "2:7")],
  ])("stop at %s, with file and line", async (_, text, stop) => {
    expect(await stopsOf(text)).toContain(stop);
  });

  test("stop at a refused form in a .cjs file", async () => {
    expect(await importStops([tree({ "index.cjs": "eval(1);" })], [])).toEqual([`${folder}/index.cjs has eval, places: 1, at 1:1.`]);
  });

  test("stop at a native module", async () => {
    expect(await importStops([tree({ "index.js": 'import "./native.node";', "native.node": "" })], [])).toEqual([`${folder}/index.js:1 imports ./native.node, which leads to ${folder}/native.node, which is neither JavaScript nor JSON.`]);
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
      'const isBun = typeof Bun === "object" || typeof globalThis.Bun === "object" || "Bun" in globalThis || words === "bun" || words.includes("bun") || words.indexOf("cluster") > 0 || words === "cluster" || pick(words, "bun") || Bun.version === "" || Bun["revision"] === "";',
      "const written = { spawn: 1, Bun: 1, same: { eval: 1 } === held, set: (held.name = { eval: 1 }), fork: (writer) => writer.uint32(10).fork() };",
      "const loadExtension = (file) => file; loadExtension(held.name);",
      'const quoted = { "eval": 1, ["Bun"]: 1, "loadExtension": 1, list: [{ "eval": 1 }] };',
      "const [loadExtension] = held.list;",
      "let loadExtension; ({ run: loadExtension } = held);",
      'let one; for (one of [{ "eval": 1 }]);',
      "const found = /a/u.exec(held.name);",
      'import { createRequire } from "node:module";',
      "const require = createRequire(import.meta.url);",
      'const fromTree = [require("in-tree"), globalThis.require?.("node:crypto"), require.resolve(held.name), createRequire(import.meta.url)("fs")];',
      'const load = typeof require === "function" && !globalThis.require ? (require) => require("fs") : undefined;',
      'const { getBuiltinModule } = process; getBuiltinModule("fs"); class Reader { require() {} }',
      "/** @type {import('stray').Stray} */",
      "export const all = [a, fs, data, held, made, words, isBun, written, found, fromTree, load, Reader, import.meta.url];",
    ].join("\n");
    expect(await importStops([tree({ "index.mjs": text, "data.json": "{}", "other.js": "export const b = 2;" })], [])).toEqual([]);
  });

  test.each([
    ["a negation", "const isThere = !globalThis.Bun;"],
    ["a chain that ends in a negation", "const isThere = !(a && (globalThis.Bun || b));"],
    ["an if", "if (globalThis.Deno || globalThis.Bun || a) go();"],
    ["a while", "while (globalThis.Bun && a) go();"],
    ["a do", "do go(); while (Bun);"],
    ["a for", "for (; globalThis.Bun; ) go();"],
    ["a choice", "const kind = globalThis.Bun ? 1 : 2;"],
  ])("may ask in %s whether Bun is there", async (_, text) => {
    expect(await stopsOf(text)).toEqual([]);
  });

  test.each([
    ["a name of its own", "const start = (fetch) => fetch(1); function WebSocket() {} new WebSocket();"],
    ["a name from another file", 'import { fetch } from "./other.js"; fetch(1);'],
    ["a name that it exports", 'export { fetch } from "./other.js";'],
    ["a key", 'const held = { fetch: own, WebSocket: 1, "EventSource": 2, fetch() {} };'],
    ["a member of something else", "host.fetch(1); const { fetch } = host; fetch(2); class Client { fetch() { return this.fetch; } }"],
    ["a question", 'if (globalThis.fetch && typeof WebSocket === "function" && !fetch) go(held instanceof WebSocket);'],
    ["a word", 'const words = ["net", "node:http", "fetch"]; words.includes("dns"); go(words, "tls");'],
  ])("may have a word of the network as %s", async (_, text) => {
    expect(await importStops([tree({ "index.mjs": text, "other.js": "export const fetch = (a) => a;" })], [])).toEqual([]);
  });

  test("may stand beside octal numbers and escapes of CommonJS", async () => {
    expect(await importStops([tree({ "index.cjs": 'module.exports = ["\\033[40m", "\\8", 010, 09];' })], [])).toEqual([]);
  });

  test("are read in the tree of each target", async () => {
    const files = tree({ "index.mjs": 'import "in-tree";' });
    expect(await importStops([files, files.filter(({ file }) => !file.startsWith("node_modules/in-tree/"))], [])).toEqual([`${folder}/index.mjs:1 imports in-tree, which leads to nothing in the tree.`]);
  });
});

describe("each name of Bun", () => {
  const stopsEach = async (texts: ReadonlyMap<string, string>) => {
    const stops = await importStops([tree(Object.fromEntries([...texts.values()].map((text, index) => [`${index}.mjs`, text])))], []);
    return [...texts.keys()].filter((_, index) => stops.some((stop) => stop.startsWith(`${folder}/${index}.mjs`))).toSorted();
  };

  const stoppedModules = [
    "_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing", "_http_server", "_tls_common", "_tls_wrap",
    "dgram", "dns", "dns/promises", "http", "http2", "https", "inspector", "inspector/promises", "net", "tls", "undici", "ws",
    "bun", "bun:ffi", "child_process", "cluster", "vm",
  ];
  const openModules = [
    "_stream_duplex", "_stream_passthrough", "_stream_readable", "_stream_transform", "_stream_wrap", "_stream_writable", "assert", "assert/strict", "async_hooks", "buffer", "bun:jsc", "bun:sqlite", "bun:test", "console", "constants", "crypto", "diagnostics_channel", "domain", "events", "fs", "fs/promises", "module", "node:sqlite", "os", "path", "path/posix", "path/win32", "perf_hooks", "process", "punycode", "querystring", "readline", "readline/promises", "repl", "stream", "stream/consumers", "stream/promises", "stream/web", "string_decoder", "sys", "timers", "timers/promises", "trace_events", "tty", "url", "util", "util/types", "v8", "wasi", "worker_threads", "zlib",
  ];
  const stoppedMembers = ["$", "FFI", "FetchSession", "ModuleGraph", "RedisClient", "S3Client", "SQL", "WebView", "connect", "cron", "dns", "fetch", "listen", "openInEditor", "plugin", "postgres", "redis", "s3", "serve", "spawn", "spawnSync", "sql", "udpSocket"];
  const openMembers = [
    "Archive", "ArrayBufferSink", "CSRF", "Cookie", "CookieMap", "CryptoHasher", "FileSystemRouter", "Glob", "Image", "JSON5", "JSONC", "JSONL", "MD4", "MD5", "SHA1", "SHA224", "SHA256", "SHA384", "SHA512", "SHA512_256", "TOML", "Terminal", "Transpiler", "XML", "YAML", "allocUnsafe", "argv", "build", "color", "concatArrayBuffers", "deepEquals", "deepMatch", "deflateSync", "diff", "embeddedFiles", "enableANSIColors", "env", "escapeHTML", "file", "fileURLToPath", "gc", "generateHeapSnapshot", "gunzipSync", "gzipSync", "hash", "indexOfLine", "inflateSync", "inspect", "isMainThread", "isStandaloneExecutable", "main", "markdown", "mmap", "nanoseconds", "password", "pathToFileURL", "peek", "randomUUIDv5", "randomUUIDv7", "readableStreamToArray", "readableStreamToArrayBuffer", "readableStreamToBlob", "readableStreamToBytes", "readableStreamToFormData", "readableStreamToJSON", "readableStreamToText", "resolve", "resolveSync", "revision", "secrets", "semver", "sha", "shrink", "sleep", "sleepSync", "sliceAnsi", "stderr", "stdin", "stdout", "stringWidth", "stripANSI", "unsafe", "version", "which", "wrapAnsi", "write", "zstdCompress", "zstdCompressSync", "zstdDecompress", "zstdDecompressSync",
  ];

  test("stops as a module that reaches the network or a program, or is known to do neither", async () => {
    expect(builtinModules.toSorted()).toEqual([...stoppedModules, ...openModules].toSorted());
    expect(await stopsEach(new Map(builtinModules.map((name) => [name, `import ${JSON.stringify(name)};`])))).toEqual(stoppedModules.toSorted());
  });

  test("stops as a member of Bun that reaches the network or a program, or is known to do neither", async () => {
    expect(Object.keys(Bun).toSorted()).toEqual([...stoppedMembers, ...openMembers].toSorted());
    expect(await stopsEach(new Map(Object.keys(Bun).map((name) => [name, `start(Bun.${name});`])))).toEqual(stoppedMembers.toSorted());
  });
});

describe("a known place", () => {
  const text = 'export const run = () => Function("return this");\n';
  const known: KnownPlace = { file: `${folder}/index.mjs`, sha256: createHash("sha256").update(text).digest("hex"), kind: "Function", places: 1 };
  const stale = `The known Function of ${folder}/index.mjs does not fit the tree.`;
  const unknown = has("Function", "1:26");

  test("passes as it was read", async () => {
    expect(await importStops([tree({ "index.mjs": text })], [known])).toEqual([]);
  });

  test("can be a file with a syntax error", async () => {
    const broken = "const = ;";
    const entry: KnownPlace = { file: `${folder}/broken.js`, sha256: createHash("sha256").update(broken).digest("hex"), kind: "a syntax error", places: 1 };
    expect(await importStops([tree({ "broken.js": broken })], [entry])).toEqual([]);
  });

  test.each([
    ["in a file with one more byte", { "index.mjs": `${text}\n` }, known, [unknown, stale]],
    ["with another number of places", { "index.mjs": text }, { ...known, places: 2 }, [unknown, stale]],
    ["of another kind", { "index.mjs": text }, { ...known, kind: "eval" as const }, [unknown, `The known eval of ${folder}/index.mjs does not fit the tree.`]],
    ["in a file with the same bytes and another name", { "copy.mjs": text }, known, [`${folder}/copy.mjs has Function, places: 1, at 1:26.`, stale]],
  ])("stops %s", async (_, files, entry, stops) => {
    expect(await importStops([tree(files)], [entry])).toEqual(stops);
  });
});
