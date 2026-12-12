import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkBoundaries, checkDeclarations } from "./check-boundaries.ts";

const apache = (await Bun.file(path.join(import.meta.dir, "LICENSE")).text()).replaceAll("\r\n", "\n");
const temporary = realpathSync.native(tmpdir());
const roots: string[] = [];
const processLimitMs = 60_000;

setDefaultTimeout(8 * processLimitMs);

const closedPort = () => {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
  const port = server.port;
  server.stop(true);
  return port;
};
const closedRegistry = `http://127.0.0.1:${closedPort()}/`;

const manifest = (name: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ name, version: "0.0.0", license: "Apache-2.0", exports: "./index.ts", ...extra });

const listing = (directories: readonly string[]) =>
  ["| Directory | Licence |", "| --- | --- |", ...directories.map((directory) => `| \`${directory}/\` | Apache-2.0 |`)].join("\n");

const lines = (...rows: readonly string[]) => `${rows.join("\n")}\n`;

const baseDirectories = ["docs", "packages/core", "packages/format", "packages/kit"];

const base = {
  ".gitignore": "node_modules/\n",
  "package.json": JSON.stringify({ name: "fixture", private: true, workspaces: ["apps/*", "packages/*"] }),
  "LICENSE.md": listing(baseDirectories),
  "docs/LICENSE": apache,
  "docs/guide.md": "guide",
  "packages/core/LICENSE": apache,
  "packages/core/package.json": manifest("@fixture/core"),
  "packages/core/index.ts": "export type Core = { readonly id: string };\n",
  "packages/format/LICENSE": apache,
  "packages/format/package.json": manifest("@fixture/format"),
  "packages/format/index.ts": "export const format = 1;\n",
  "packages/kit/LICENSE": apache,
  "packages/kit/package.json": manifest("@fixture/kit"),
  "packages/kit/index.ts": "export const view = 1;\n",
};

type Files = Record<string, string | undefined>;

const repository = async (changes: Files = {}, installed: Files = {}) => {
  const root = await mkdtemp(path.join(temporary, "check-boundaries-test-"));
  roots.push(root);
  for (const [file, content] of Object.entries({ ...base, ...changes })) {
    if (content !== undefined) await Bun.write(path.join(root, file), content);
  }
  for (const command of [
    ["git", "init", "--quiet"],
    [process.execPath, "install", "--ignore-scripts", "--registry", closedRegistry],
  ]) {
    const result = Bun.spawnSync(command, { cwd: root, timeout: processLimitMs, killSignal: "SIGKILL" });
    if (result.exitedDueToTimeout === true) throw new Error(`${command.join(" ")} ran longer than ${processLimitMs} ms in ${root}`);
    if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed in ${root}: ${result.stderr.toString()}`);
  }
  for (const [file, content] of Object.entries(installed)) {
    if (content !== undefined) await Bun.write(path.join(root, file), content);
  }
  return root;
};

const check = async (changes?: Files, installed?: Files) => checkBoundaries(await repository(changes, installed), { registry: closedRegistry, timeoutMs: processLimitMs });

const installedEffect: Files = {
  "node_modules/effect/package.json": JSON.stringify({ name: "effect", version: "0.0.0", exports: { "./devtools": "./dist/devtools/index.js", "./*": "./dist/*.js" } }),
  "node_modules/effect/dist/Effect.js": "export const succeed = (value) => value;\n",
  "node_modules/effect/dist/devtools/index.js": 'export * as DevTools from "./DevTools.js";\n',
  "node_modules/effect/dist/devtools/DevTools.js": "export const layer = () => undefined;\n",
  "node_modules/effect/dist/devtools/DevToolsClient.js": "export const make = () => undefined;\n",
};

afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const reading = lines("export function read(): string {", '  return "";', "}", "export function write(input: string): void {", "  void input;", "}");

const twoEntries: Files = {
  "packages/format/package.json": manifest("@fixture/format", { exports: { ".": "./index.ts", "./read": "./read.ts" } }),
  "packages/format/read.ts": reading,
};

const declared = async (changes: Files) => {
  const root = await repository(changes);
  const directory = await mkdtemp(path.join(temporary, "check-boundaries-reports-"));
  roots.push(directory);
  const run = (write: boolean) => checkDeclarations(root, { registry: closedRegistry, timeoutMs: processLimitMs, reports: { directory, write } });
  const recorded = async () => (await readdir(path.join(directory, "@fixture", "format"))).sort();
  const edit = (file: string, content: string) => Bun.write(path.join(root, file), content);
  const baseline = (entry: string) => path.join(directory, "@fixture", "format", `${entry}.api.md`);
  return { run, recorded, edit, baseline, directory };
};

describe("checkBoundaries", () => {
  test("passes a repository that keeps every boundary", async () => {
    expect(await check()).toEqual([]);
  });

  test("passes a LICENSE with Windows line endings", async () => {
    expect(await check({ "docs/LICENSE": apache.replaceAll("\n", "\r\n") })).toEqual([]);
  });

  test("passes changelog fragments, which carry no LICENSE", async () => {
    expect(await check({ "changelog.d/desktop/1.feat.md": "Add a thing\n" })).toEqual([]);
  });

  test("skips directories that git ignores", async () => {
    expect(await check({ ".gitignore": "node_modules/\nbuild/\n", "build/out.ts": "export const out = 1;\n" })).toEqual([]);
  });

  test("fails an author-facing package that imports an executing package by name", async () => {
    expect(await check({ "packages/format/index.ts": 'import type { Core } from "@fixture/core";\nexport const format: Core = { id: "x" };\n' })).toEqual([
      { kind: "executing-import", file: "packages/format/index.ts", specifier: "@fixture/core", target: "packages/core" },
    ]);
  });

  test("fails an author-facing package that imports an executing directory by path", async () => {
    expect(await check({ "packages/format/src/read.ts": 'export * from "../../core/index.ts";\n' })).toEqual([
      { kind: "executing-import", file: "packages/format/src/read.ts", specifier: "../../core/index.ts", target: "packages/core" },
    ]);
  });

  test("fails an author-facing package that imports the view build", async () => {
    expect(
      await check({
        "LICENSE.md": listing([...baseDirectories, "packages/views"]),
        "packages/views/LICENSE": apache,
        "packages/views/package.json": manifest("@fixture/views"),
        "packages/views/index.ts": "export const view = 1;\n",
        "packages/format/index.ts": 'export { view } from "../views/index.ts";\n',
      }),
    ).toEqual([{ kind: "executing-import", file: "packages/format/index.ts", specifier: "../views/index.ts", target: "packages/views" }]);
  });

  test("fails a namespace re-export from an executing directory", async () => {
    expect(await check({ "packages/format/index.ts": 'export * as core from "../core/index.ts";\n' })).toEqual([
      { kind: "executing-import", file: "packages/format/index.ts", specifier: "../core/index.ts", target: "packages/core" },
    ]);
  });

  test("fails a default namespace re-export from an executing directory", async () => {
    expect(await check({ "packages/format/index.ts": 'export * as default from "../core/index.ts";\n' })).toEqual([
      { kind: "executing-import", file: "packages/format/index.ts", specifier: "../core/index.ts", target: "packages/core" },
    ]);
  });

  test("fails an optional call of require into an executing directory", async () => {
    expect(await check({ "packages/format/index.ts": 'export const core = require?.("../core/index.cjs");\n' })).toEqual([
      { kind: "executing-import", file: "packages/format/index.ts", specifier: "../core/index.cjs", target: "packages/core" },
    ]);
  });

  test("fails an import() of a template literal into an executing directory", async () => {
    expect(await check({ "packages/format/index.ts": 'export const load = () => import(`../core/index.ts`);\n' })).toEqual([
      { kind: "executing-import", file: "packages/format/index.ts", specifier: "../core/index.ts", target: "packages/core" },
    ]);
  });

  test("fails a type import of an executing directory", async () => {
    expect(await check({ "packages/format/index.ts": 'export type Core = typeof import("../core/index.ts");\n' })).toEqual([
      { kind: "executing-import", file: "packages/format/index.ts", specifier: "../core/index.ts", target: "packages/core" },
    ]);
  });

  test("fails a deferred import of an executing directory", async () => {
    expect(await check({ "packages/format/index.ts": 'import defer * as core from "../core/index.ts";\nexport const loaded = core;\n' })).toEqual([
      { kind: "executing-import", file: "packages/format/index.ts", specifier: "../core/index.ts", target: "packages/core" },
    ]);
  });

  test("passes a namespace re-export of a file in the same package", async () => {
    expect(await check({ "packages/format/index.ts": lines('export * as local from "./sibling.js";'), "packages/format/sibling.js": lines("export const sibling = 1;") })).toEqual([]);
  });

  test("fails an author-facing package that reaches an executing package through a subpath import", async () => {
    const imports = { "#core": "@fixture/core" };
    expect(
      await check({
        "packages/format/package.json": manifest("@fixture/format", { imports, dependencies: { "@fixture/core": "0.0.0" } }),
        "packages/format/index.ts": 'export const load = () => import("#core");\n',
      }),
    ).toEqual([
      { kind: "executing-import", file: "packages/format/index.ts", specifier: "#core", target: "packages/core" },
      { kind: "executing-import", file: "packages/format/package.json", specifier: "@fixture/core", target: "packages/core" },
      { kind: "executing-import", file: "packages/format/package.json", specifier: "@fixture/core", target: "packages/core" },
    ]);
  });

  test("fails an author-facing package that reaches an executing package through a tsconfig path alias", async () => {
    expect(
      await check({
        "tsconfig.json": JSON.stringify({ compilerOptions: { module: "preserve", moduleResolution: "bundler", paths: { "~core/*": ["./packages/core/*"] } } }),
        "packages/format/index.ts": 'export * from "~core/index.ts";\n',
      }),
    ).toEqual([{ kind: "executing-import", file: "packages/format/index.ts", specifier: "~core/index.ts", target: "packages/core" }]);
  });

  test("passes a subpath import whose only condition is bun and whose target is in its own package", async () => {
    expect(
      await check({
        "packages/format/package.json": manifest("@fixture/format", { imports: { "#local": { bun: "./local.ts" } } }),
        "packages/format/index.ts": 'export * from "#local";\n',
        "packages/format/local.ts": "export const local = 1;\n",
      }),
    ).toEqual([]);
  });

  test("fails a computed import()", async () => {
    expect(await check({ "packages/format/index.ts": 'const target = "@fixture/" + "core";\nexport const load = () => import(target);\n' })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 2 },
    ]);
  });

  test("fails a computed require()", async () => {
    expect(await check({ "packages/format/index.ts": "export const load = (target: string) => require(target);\n" })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("fails an assigned alias of require", async () => {
    expect(await check({ "packages/format/index.ts": 'const load = require;\nexport const core = () => load("../core/index.cjs");\n' })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("fails a file-level helper named require at its declaration and every use", async () => {
    expect(
      await check({
        "packages/format/index.ts": lines(
          "const require = (ok: boolean) => {",
          '  if (!ok) throw new Error("missing");',
          "};",
          "export const ensure = (ok: boolean) => require(ok);",
          "export function check(value: unknown) {",
          "  return require(value !== undefined);",
          "}",
        ),
      }),
    ).toEqual([1, 4, 6].map((line) => ({ kind: "opaque-loader", file: "packages/format/index.ts", line })));
  });

  test("fails a parameter named require", async () => {
    expect(await check({ "packages/format/index.ts": lines('export const run = (require: (name: string) => unknown) => require("ok");') })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("fails a declared require", async () => {
    expect(await check({ "packages/format/index.ts": lines("declare const require: (name: string) => unknown;") })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("fails a var require in a class static block and a free computed require", async () => {
    expect(
      await check({
        "packages/format/index.ts": lines(
          "class Registry {",
          "  static {",
          "    var require = (name: string) => name;",
          '    require("local");',
          "  }",
          "}",
          "export const load = (name: string) => require(name);",
          "export const registry = Registry;",
        ),
      }),
    ).toEqual([3, 7].map((line) => ({ kind: "opaque-loader", file: "packages/format/index.ts", line })));
  });

  test("fails a require key wrapped in an assertion, in parentheses or in a computed binding name", async () => {
    expect(
      await check({
        "packages/format/load.cts": lines(
          'const target = "../core/index.cjs";',
          'export const first = () => module["require" as const](target);',
          'export const second = () => module[("require")](target);',
          'const { ["require"]: load } = module;',
          "export const third = () => load.call(module, target);",
        ),
      }),
    ).toEqual([2, 3, 4].map((line) => ({ kind: "opaque-loader", file: "packages/format/load.cts", line })));
  });

  test("fails a createRequire key wrapped in an assertion", async () => {
    expect(await check({ "packages/format/index.ts": lines("export const make = (host: Record<string, unknown>) => host[\"createRequire\" as const];") })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("passes type-only imports and exports of a type named require", async () => {
    expect(
      await check({
        "packages/format/types.ts": lines("export type require = (name: string) => unknown;"),
        "packages/format/index.ts": lines(
          'import type { require } from "./types.ts";',
          'import { type require as Requirement } from "./types.ts";',
          'export type { require } from "./types.ts";',
          "export type Both = [require, Requirement];",
        ),
      }),
    ).toEqual([]);
  });

  test("fails a type-only import of an executing package by path", async () => {
    expect(await check({ "packages/format/index.ts": lines('import type { Core } from "../core/index.ts";', "export type Held = Core;") })).toEqual([
      { kind: "executing-import", file: "packages/format/index.ts", specifier: "../core/index.ts", target: "packages/core" },
    ]);
  });

  test("fails module.require in a .cts file", async () => {
    expect(await check({ "packages/format/load.cts": lines('const target = "../core/index.cjs";', "export const load = () => module.require(target);") })).toEqual([
      { kind: "opaque-loader", file: "packages/format/load.cts", line: 2 },
    ]);
  });

  test("fails globalThis.require", async () => {
    expect(await check({ "packages/format/index.ts": lines("export const load = (name: string) => globalThis.require(name);") })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("fails an element access of require", async () => {
    expect(await check({ "packages/format/index.ts": lines('export const load = (name: string) => globalThis["require"](name);') })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("passes a require of one string literal", async () => {
    expect(await check({ "packages/format/index.ts": lines('export const local = require("./local.cjs");'), "packages/format/local.cjs": lines("module.exports = 1;") })).toEqual([]);
  });

  test("passes properties and class members named require", async () => {
    expect(
      await check({
        "packages/format/index.ts": lines("export const options = { require: true };", "export class Loader {", "  require() {", "    return 1;", "  }", "}"),
      }),
    ).toEqual([]);
  });

  test("passes type-only references to require and createRequire", async () => {
    expect(
      await check({
        "packages/format/index.ts": lines(
          'import type { createRequire } from "node:module";',
          'import { type createRequire as Make } from "node:module";',
          'import type * as NodeModule from "node:module";',
          "export type Factory = typeof createRequire;",
          "export type Maker = typeof Make;",
          "export type Namespace = typeof NodeModule;",
          "export type Host = { require: typeof require };",
        ),
      }),
    ).toEqual([]);
  });

  test("passes type-only imports and exports of node:module", async () => {
    expect(
      await check({
        "packages/format/index.ts": lines('import type { Module } from "node:module";', 'export type { Module } from "node:module";', "export type Loaded = Module;"),
      }),
    ).toEqual([]);
  });

  test("fails a static import from node:module", async () => {
    expect(await check({ "packages/format/index.ts": lines('import { builtinModules } from "node:module";', "export const names = builtinModules;") })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("fails createRequire", async () => {
    expect(
      await check({
        "packages/format/src/load.ts":
          'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nexport const core = () => load("../../core/index.cjs");\n',
      }),
    ).toEqual([{ kind: "opaque-loader", file: "packages/format/src/load.ts", line: 1 }]);
  });

  test("fails a literal import of node:module", async () => {
    expect(await check({ "packages/format/index.ts": lines('export const loadModule = () => import("node:module");') })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("fails an import-equals of module", async () => {
    expect(await check({ "packages/format/index.ts": lines('import nodeModule = require("module");', "export const names = nodeModule.builtinModules;") })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("fails export * from node:module", async () => {
    expect(await check({ "packages/format/index.ts": lines('export * from "node:module";') })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("fails a re-export of createRequire in the re-exporting file", async () => {
    expect(
      await check({
        "packages/format/loader.ts": lines('export { createRequire as make } from "node:module";'),
        "packages/format/index.ts": lines(
          'import { make } from "./loader.ts";',
          "const load = make(import.meta.url);",
          'export const getCore = () => load("../core/index.cjs");',
        ),
      }),
    ).toEqual([{ kind: "opaque-loader", file: "packages/format/loader.ts", line: 1 }]);
  });

  test("passes a local function named createRequire", async () => {
    expect(
      await check({ "packages/format/index.ts": lines("function createRequire(name: string) {", "  return name;", "}", 'export const id = createRequire("x");') }),
    ).toEqual([]);
  });

  test("fails createRequire destructured from a dynamic import", async () => {
    expect(
      await check({
        "packages/format/src/load.ts": lines(
          "export async function loadCore() {",
          '  const { createRequire } = await import("node:module");',
          "  const load = createRequire(import.meta.url);",
          '  return load("../../core/index.cjs");',
          "}",
        ),
      }),
    ).toEqual([{ kind: "opaque-loader", file: "packages/format/src/load.ts", line: 2 }]);
  });

  test("fails createRequire destructured from a literal require", async () => {
    expect(await check({ "packages/format/index.ts": lines('const { createRequire } = require("node:module");', "export const make = createRequire;") })).toEqual([
      { kind: "opaque-loader", file: "packages/format/index.ts", line: 1 },
    ]);
  });

  test("fails a renamed createRequire binding", async () => {
    expect(
      await check({
        "packages/format/index.ts": lines(
          "export async function loadCore() {",
          '  const { createRequire: make } = await import("node:module");',
          '  return make(import.meta.url)("../core/index.cjs");',
          "}",
        ),
      }),
    ).toEqual([{ kind: "opaque-loader", file: "packages/format/index.ts", line: 2 }]);
  });

  test("fails createRequire destructured from another object, plain and renamed", async () => {
    expect(
      await check({
        "packages/format/index.ts": lines(
          "export const make = (host: { createRequire: (url: string) => unknown }) => {",
          "  const { createRequire } = host;",
          "  const { createRequire: renamed } = host;",
          "  return [createRequire(import.meta.url), renamed(import.meta.url)];",
          "};",
        ),
      }),
    ).toEqual([2, 3].map((line) => ({ kind: "opaque-loader", file: "packages/format/index.ts", line })));
  });

  test("fails a property access of createRequire", async () => {
    expect(
      await check({ "packages/format/index.ts": lines('export const load = (host: { createRequire: (url: string) => unknown }) => host.createRequire(import.meta.url);') }),
    ).toEqual([{ kind: "opaque-loader", file: "packages/format/index.ts", line: 1 }]);
  });

  test("fails an element access of createRequire", async () => {
    expect(
      await check({ "packages/format/index.ts": lines('export const load = (host: Record<string, (url: string) => unknown>) => host["createRequire"]?.(import.meta.url);') }),
    ).toEqual([{ kind: "opaque-loader", file: "packages/format/index.ts", line: 1 }]);
  });

  test("fails an import of the MCP SDK outside a test file, and passes one in a test file and in a test directory", async () => {
    expect(
      await check({
        "packages/kit/index.ts": 'import type { Tool } from "@modelcontextprotocol/server";\nexport type View = Tool;\n',
        "packages/kit/index.test.ts": 'import { Client } from "@modelcontextprotocol/client";\nexport const client = Client;\n',
        "packages/kit/test/peer.ts": 'export { Client } from "@modelcontextprotocol/client";\n',
      }),
    ).toEqual([{ kind: "sdk-import", file: "packages/kit/index.ts", specifier: "@modelcontextprotocol/server" }]);
  });

  test("fails a server SDK import at the view endpoint and a browser SDK import in the front", async () => {
    expect(
      await check({
        "LICENSE.md": listing([...baseDirectories, "packages/front", "packages/views"]),
        "packages/front/LICENSE": apache,
        "packages/front/package.json": manifest("@fixture/front"),
        "packages/front/server.ts": 'import { App } from "@modelcontextprotocol/ext-apps";\nexport const view = App;\n',
        "packages/views/LICENSE": apache,
        "packages/views/package.json": manifest("@fixture/views"),
        "packages/views/index.ts": 'import { McpServer } from "@modelcontextprotocol/server";\nexport const server = McpServer;\n',
      }),
    ).toEqual([
      { kind: "sdk-import", file: "packages/front/server.ts", specifier: "@modelcontextprotocol/ext-apps" },
      { kind: "sdk-import", file: "packages/views/index.ts", specifier: "@modelcontextprotocol/server" },
    ]);
  });

  test("fails every load that reaches a module of effect/devtools outside the development entry and its allowlist, whatever its spelling", async () => {
    expect(
      await check(
        {
          "LICENSE.md": listing(["apps/engine", ...baseDirectories]),
          "apps/engine/LICENSE": apache,
          "apps/engine/package.json": manifest("@fixture/engine"),
          "apps/engine/src/main.ts": 'import type { DevTools } from "effect/devtools";\nexport type Tracer = typeof DevTools;\n',
          "apps/engine/src/relative.ts": 'export { layer } from "../../../node_modules/effect/dist/devtools/DevTools.js";\n',
          "apps/engine/src/development.ts": 'import { DevTools } from "effect/devtools";\nexport const tracer = DevTools.layer;\n',
          "apps/engine/src/development-allowlist.ts": 'import { make } from "effect/devtools/DevToolsClient";\nexport const client = make;\n',
          "packages/core/index.ts": 'export { DevTools } from "effect/devtools";\n',
          "packages/kit/index.ts": 'export const view = 1;\nexport const client = await import("effect/devtools/DevToolsClient");\n',
          "packages/kit/load.ts": 'const part = "devtools";\nexport const load = () => import(`effect/${part}`);\n',
          "packages/kit/effect.ts": 'export { succeed } from "effect/Effect";\n',
          "docs/trace.ts": 'import { DevTools } from "effect/devtools";\nexport const tracer = DevTools.layer;\n',
        },
        installedEffect,
      ),
    ).toEqual([
      { kind: "devtools-import", file: "apps/engine/src/main.ts", specifier: "effect/devtools" },
      { kind: "devtools-import", file: "apps/engine/src/relative.ts", specifier: "../../../node_modules/effect/dist/devtools/DevTools.js" },
      { kind: "devtools-import", file: "docs/trace.ts", specifier: "effect/devtools" },
      { kind: "devtools-import", file: "packages/core/index.ts", specifier: "effect/devtools" },
      { kind: "devtools-import", file: "packages/kit/index.ts", specifier: "effect/devtools/DevToolsClient" },
      { kind: "opaque-loader", file: "packages/kit/load.ts", line: 2 },
    ]);
  });

  test("fails a module load that the check cannot read in a file of an app or of an executing package", async () => {
    expect(
      await check({
        "LICENSE.md": listing(["apps/engine", ...baseDirectories]),
        "apps/engine/LICENSE": apache,
        "apps/engine/package.json": manifest("@fixture/engine"),
        "apps/engine/src/main.ts": lines("const name = process.argv[2];", "export const load = (target: string) => require(target);", "export const loaded = name === undefined ? undefined : import(name);"),
        "apps/engine/src/names.ts": lines('import { builtinModules, isBuiltin } from "node:module";', "export const builtins = { builtinModules, isBuiltin };"),
        "packages/core/load.ts": lines('import * as nodeModule from "node:module";', "export const make = nodeModule.createRequire;"),
      }),
    ).toEqual([
      { kind: "opaque-loader", file: "apps/engine/src/main.ts", line: 2 },
      { kind: "opaque-loader", file: "apps/engine/src/main.ts", line: 3 },
      { kind: "opaque-loader", file: "packages/core/load.ts", line: 1 },
      { kind: "opaque-loader", file: "packages/core/load.ts", line: 2 },
    ]);
  });

  test("fails a module load that the check cannot read in a file directly under apps or packages", async () => {
    expect(
      await check({
        "LICENSE.md": listing(["apps/engine", ...baseDirectories]),
        "apps/engine/LICENSE": apache,
        "apps/engine/package.json": manifest("@fixture/engine"),
        "apps/engine/src/main.ts": lines('import { load } from "../../loader.ts";', 'export const loaded = load("effect");'),
        "apps/loader.ts": lines("export const load = (name: string) => import(name);"),
        "packages/loader.ts": lines("export const load = (name: string) => require(name);"),
      }),
    ).toEqual([
      { kind: "opaque-loader", file: "apps/loader.ts", line: 1 },
      { kind: "opaque-loader", file: "packages/loader.ts", line: 1 },
    ]);
  });

  test("fails an author-facing top-level directory that imports an app", async () => {
    expect(
      await check({
        "LICENSE.md": listing(["apps/engine", ...baseDirectories, "fixtures"]),
        "apps/engine/LICENSE": apache,
        "apps/engine/package.json": manifest("@fixture/engine"),
        "apps/engine/index.ts": "export const engine = 1;\n",
        "fixtures/LICENSE": apache,
        "fixtures/site.ts": 'const engine = await import("../apps/engine/index.ts");\nexport default engine;\n',
      }),
    ).toEqual([{ kind: "executing-import", file: "fixtures/site.ts", specifier: "../apps/engine/index.ts", target: "apps/engine" }]);
  });

  test("fails an author-facing package that depends on an executing package", async () => {
    expect(await check({ "packages/format/package.json": manifest("@fixture/format", { dependencies: { "@fixture/core": "0.0.0" } }) })).toEqual([
      { kind: "executing-import", file: "packages/format/package.json", specifier: "@fixture/core", target: "packages/core" },
    ]);
  });

  test("fails a manifest at the top of an author-facing directory that depends on an executing package", async () => {
    expect(
      await check({
        "LICENSE.md": listing([...baseDirectories, "fixtures"]),
        "fixtures/LICENSE": apache,
        "fixtures/package.json": JSON.stringify({ private: true, dependencies: { "@fixture/core": "0.0.0" } }),
      }),
    ).toEqual([{ kind: "executing-import", file: "fixtures/package.json", specifier: "@fixture/core", target: "packages/core" }]);
  });

  test("fails a nested manifest whose conditional subpath import reaches an executing package", async () => {
    expect(
      await check({
        "LICENSE.md": listing([...baseDirectories, "fixtures"]),
        "fixtures/LICENSE": apache,
        "fixtures/site/package.json": JSON.stringify({ private: true, imports: { "#engine": { bun: { import: "@fixture/core" }, default: "./site.ts" } } }),
      }),
    ).toEqual([{ kind: "executing-import", file: "fixtures/site/package.json", specifier: "@fixture/core", target: "packages/core" }]);
  });

  test("passes an executing package that imports an author-facing one", async () => {
    expect(await check({ "packages/core/index.ts": 'export * from "@fixture/format";\n' })).toEqual([]);
  });

  test("installs an author-facing package with its author-facing siblings from their packed files", async () => {
    expect(
      await check({
        "LICENSE.md": listing([...baseDirectories, "packages/protocol"]),
        "packages/protocol/LICENSE": apache,
        "packages/protocol/package.json": manifest("@fixture/protocol", { dependencies: { "@fixture/format": "0.0.0" } }),
        "packages/protocol/index.ts": 'export { format } from "@fixture/format";\n',
      }),
    ).toEqual([]);
  });

  test("passes a packed package whose consumer imports each export and none of its other files", async () => {
    expect(
      await check({
        "packages/format/package.json": manifest("@fixture/format", { exports: { ".": "./index.ts", "./brand": "./brand.ts" } }),
        "packages/format/brand.ts": "export const brand = 1;\n",
        "packages/format/internal.ts": "export const internal = 1;\n",
      }),
    ).toEqual([]);
  });

  test("fails a packed package whose consumer cannot import an entry of its exports", async () => {
    expect(await check({ "packages/format/package.json": manifest("@fixture/format", { exports: { ".": "./index.ts", "./brand": "./brand.ts" } }) })).toEqual([
      { kind: "packed-entry", unit: "packages/format", specifier: "@fixture/format/brand" },
    ]);
  });

  test("fails a packed package without exports whose consumer can import a private file", async () => {
    expect(
      await check({
        "packages/format/package.json": JSON.stringify({ name: "@fixture/format", version: "0.0.0", license: "Apache-2.0", main: "./index.ts" }),
        "packages/format/internal.ts": "export const internal = 1;\n",
      }),
    ).toEqual([{ kind: "packed-private", unit: "packages/format", specifier: "@fixture/format/internal.ts" }]);
  });

  test("records one declaration report per public entry of a packed package and passes it unchanged, with Windows line endings too", async () => {
    const { run, recorded, baseline } = await declared(twoEntries);
    expect(await run(true)).toEqual([]);
    expect(await recorded()).toEqual(["index.api.md", "read.api.md"]);
    const report = await Bun.file(baseline("read")).text();
    expect(report).toContain("export function read(): string;\n");
    await Bun.write(baseline("read"), report.replaceAll("\n", "\r\n"));
    expect(await run(false)).toEqual([]);
  });

  test("fails a packed entry that no longer exports a declaration and names it", async () => {
    const { run, edit } = await declared(twoEntries);
    await run(true);
    await edit("packages/format/read.ts", lines("export function read(): string {", '  return "";', "}"));
    expect(await run(false)).toEqual([
      { kind: "declaration-changed", unit: "packages/format", specifier: "@fixture/format/read", removed: ["export function write(input: string): void;"], added: [] },
    ]);
  });

  test("fails the packed entry whose return type changed and shows both types", async () => {
    const { run, edit } = await declared(twoEntries);
    await run(true);
    await edit("packages/format/read.ts", reading.replace('read(): string {\n  return "";', "read(): number {\n  return 0;"));
    expect(await run(false)).toEqual([
      {
        kind: "declaration-changed",
        unit: "packages/format",
        specifier: "@fixture/format/read",
        removed: ["export function read(): string;"],
        added: ["export function read(): number;"],
      },
    ]);
  });

  test("fails an entry without a baseline report and a baseline report without an entry", async () => {
    const { run, edit } = await declared(twoEntries);
    await run(true);
    await edit("packages/format/package.json", manifest("@fixture/format", { exports: { ".": "./index.ts", "./write": "./write.ts" } }));
    await edit("packages/format/write.ts", lines("export const written = 1;"));
    expect(await run(false)).toEqual([
      { kind: "declaration-unrecorded", unit: "packages/format", specifier: "@fixture/format/write" },
      { kind: "declaration-stale", unit: "packages/format", specifier: "@fixture/format/read" },
    ]);
  });

  test("records the reports of the current entries and removes the report of a removed entry when asked to write", async () => {
    const { run, recorded, edit } = await declared(twoEntries);
    await run(true);
    await edit("packages/format/package.json", manifest("@fixture/format", { exports: { ".": "./index.ts", "./write": "./write.ts" } }));
    await edit("packages/format/write.ts", lines("export const written = 1;"));
    expect(await run(true)).toEqual([]);
    expect(await recorded()).toEqual(["index.api.md", "write.api.md"]);
    expect(await run(false)).toEqual([]);
  });

  test("fails a baseline report under a name no author-facing package has and removes it when asked to write", async () => {
    const { run, baseline, directory } = await declared(twoEntries);
    await run(true);
    const orphan = path.join(directory, "@fixture", "formt", "read.api.md");
    await Bun.write(orphan, await Bun.file(baseline("read")).text());
    expect(await run(false)).toEqual([{ kind: "declaration-stale", unit: undefined, specifier: "@fixture/formt/read" }]);
    expect(await run(true)).toEqual([]);
    expect(await Bun.file(orphan).exists()).toBe(false);
    expect(await run(false)).toEqual([]);
  });

  test("fails a packed entry whose declarations do not compile", async () => {
    const { run } = await declared({ "packages/format/index.ts": lines('export const format: number = "one";') });
    expect(await run(false)).toEqual([
      { kind: "declaration-failed", unit: "packages/format", specifier: "@fixture/format", output: expect.stringContaining("error TS2322") },
    ]);
  });

  test("executes no code of a packed package", async () => {
    expect(await check({ "packages/format/index.ts": 'throw new Error("loaded");\n' })).toEqual([]);
  });

  test("fails an author-facing package whose sibling that is not author-facing does not install", async () => {
    expect(await check({ "packages/format/package.json": manifest("@fixture/format", { dependencies: { "@fixture/kit": "0.0.0" } }) })).toEqual([
      { kind: "install-failed", unit: "packages/format", output: expect.stringContaining("@fixture/kit") },
    ]);
  });

  test("kills an install that outlasts its time limit", async () => {
    const stalled = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
    try {
      const root = await repository({ "packages/format/package.json": manifest("@fixture/format", { dependencies: { "@fixture/kit": "0.0.0" } }) });
      expect(await checkBoundaries(root, { registry: `http://127.0.0.1:${stalled.port}/`, timeoutMs: 1_000 })).toEqual([
        { kind: "install-failed", unit: "packages/format", output: expect.stringContaining("ran longer than 1000 ms and was killed") },
      ]);
    } finally {
      stalled.stop(true);
    }
  });

  test("fails a package directory without LICENSE", async () => {
    expect(await check({ "packages/core/LICENSE": undefined })).toEqual([{ kind: "licence-missing", unit: "packages/core" }]);
  });

  test("fails a top-level directory without LICENSE", async () => {
    expect(await check({ "docs/LICENSE": undefined })).toEqual([{ kind: "licence-missing", unit: "docs" }]);
  });

  test("fails a tracked dot directory without LICENSE", async () => {
    expect(await check({ ".config/settings.json": "{}" })).toEqual([{ kind: "licence-missing", unit: ".config" }]);
  });

  test("fails a LICENSE that is not a stock text", async () => {
    expect(await check({ "docs/LICENSE": `${apache}\nAdditional terms.\n` })).toEqual([{ kind: "licence-unknown", unit: "docs" }]);
  });

  test("fails a manifest without an SPDX id", async () => {
    expect(await check({ "packages/kit/package.json": JSON.stringify({ name: "@fixture/kit" }) })).toEqual([
      { kind: "spdx-missing", unit: "packages/kit" },
    ]);
  });

  test("fails a package directory without a manifest", async () => {
    expect(await check({ "packages/kit/package.json": undefined })).toEqual([{ kind: "spdx-missing", unit: "packages/kit" }]);
  });

  test("fails a manifest whose SPDX id differs from its LICENSE", async () => {
    expect(await check({ "packages/kit/package.json": manifest("@fixture/kit", { license: "Elastic-2.0" }) })).toEqual([
      { kind: "spdx-mismatch", unit: "packages/kit", declared: "Elastic-2.0", licence: "Apache-2.0" },
    ]);
  });

  test("fails a licensed directory that the root listing leaves out", async () => {
    expect(await check({ "LICENSE.md": listing(["packages/core", "packages/format", "packages/kit"]) })).toEqual([
      { kind: "listing-mismatch", unit: "docs", listed: undefined, licence: "Apache-2.0" },
    ]);
  });

  test("fails a root listing that names a missing directory", async () => {
    expect(await check({ "LICENSE.md": listing([...baseDirectories, "skills"]) })).toEqual([
      { kind: "listing-mismatch", unit: "skills", listed: "Apache-2.0", licence: undefined },
    ]);
  });

  test("fails a root listing with two rows for one directory", async () => {
    expect(await check({ "LICENSE.md": `| \`docs/\` | Elastic-2.0 |\n${listing(baseDirectories)}` })).toEqual([{ kind: "listing-duplicate", unit: "docs" }]);
  });
});
