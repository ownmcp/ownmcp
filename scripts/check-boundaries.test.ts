import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkBoundaries, checkDeclarations, checkNamedDependencies, describeViolation, type Line, line } from "./check-boundaries.ts";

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
  JSON.stringify({ name, version: "0.0.0", license: "Apache-2.0", exports: "./index.ts", scripts: { test: "bun test" }, ...extra });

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

const lockOf = (id: string) => JSON.stringify({ lockfileVersion: 1, workspaces: {}, packages: { [id.slice(0, id.lastIndexOf("@"))]: [id, "", {}, "sha512-"] } });

const registryOf = async (name: string, versions: Readonly<Record<string, "served" | "missing">>) => {
  const folder = await mkdtemp(path.join(temporary, "check-boundaries-registry-"));
  roots.push(folder);
  const tarballs = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [version, state] of Object.entries(versions)) {
    if (state === "missing") continue;
    const file = path.join(folder, `${version}.tgz`);
    await Bun.write(path.join(folder, "package.json"), JSON.stringify({ name, version }));
    const packed = Bun.spawnSync([process.execPath, "pm", "pack", "--quiet", "--filename", file], { cwd: folder, timeout: processLimitMs });
    if (packed.exitCode !== 0) throw new Error(`${name}@${version} did not pack: ${packed.stderr.toString()}`);
    tarballs.set(`/${version}.tgz`, await Bun.file(file).bytes());
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ url }) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith(".tgz")) return new Response(tarballs.get(pathname) ?? null, { status: tarballs.has(pathname) ? 200 : 404 });
      const offered = Object.keys(versions).map((version) => [version, { name, version, dist: { tarball: new URL(`/${version}.tgz`, url).href } }]);
      return Response.json({ name, "dist-tags": { latest: Object.keys(versions).at(-1) }, versions: Object.fromEntries(offered) });
    },
  });
  return { url: server.url.href, [Symbol.asyncDispose]: () => server.stop(true) };
};

const reading = lines("export function read(): string {", '  return "";', "}", "export function write(input: string): void {", "  void input;", "}");

const twoEntries: Files = {
  "packages/format/package.json": manifest("@fixture/format", { exports: { ".": "./index.ts", "./read": "./read.ts" } }),
  "packages/format/read.ts": reading,
};

const declared = async (changes: Files, { registry = closedRegistry, installed }: { readonly registry?: string; readonly installed?: Files } = {}) => {
  const root = await repository(changes, installed);
  const directory = await mkdtemp(path.join(temporary, "check-boundaries-reports-"));
  roots.push(directory);
  const run = (write: boolean) => checkDeclarations(root, { registry, timeoutMs: processLimitMs, reports: { directory, write } });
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
        "packages/format/package.json": JSON.stringify({ name: "@fixture/format", version: "0.0.0", license: "Apache-2.0", main: "./index.ts", scripts: { test: "bun test" } }),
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

  test.each([
    {
      brought: "a global type",
      files: {
        clock: lines("declare global {", "  interface Clock {", "    readonly hour: number;", "  }", "}", "export const clock: Clock = { hour: 1 };"),
        dial: lines('export { clock } from "./clock.ts";', "export const hourOn = (dial: Clock): number => dial.hour;"),
        hand: lines("export const hourOf = (clock: Clock): number => clock.hour;"),
      },
      dependent: "hand",
      output: "Cannot find name 'Clock'",
    },
    {
      brought: "an augmentation",
      files: {
        face: lines("export interface Face {", "  readonly size: number;", "}"),
        paint: lines('import type {} from "./face.ts";', 'declare module "./face.ts" {', "  interface Face {", "    readonly colour: string;", "  }", "}", "export const paint = 1;"),
        colour: lines('import type { Face } from "./face.ts";', "export const colourOf = (face: Face): Face[\"colour\"] => face.colour;"),
      },
      dependent: "colour",
      output: "Property 'colour' does not exist",
    },
    {
      brought: "a global type, which its import in the source brings and its declaration leaves out,",
      files: {
        clock: lines("declare global {", "  interface Clock {", "    readonly hour: number;", "  }", "}", "export const clock: Clock = { hour: 1 };"),
        dial: lines('import { clock } from "./clock.ts";', "export const dial: Clock = clock;"),
      },
      dependent: "dial",
      output: "Cannot find name 'Clock'",
    },
  ])("fails a packed entry that needs $brought of another entry", async ({ files, dependent, output }) => {
    const exports = Object.fromEntries(Object.keys(files).map((entry) => [`./${entry}`, `./${entry}.ts`]));
    const sources = Object.fromEntries(Object.entries(files).map(([entry, source]) => [`packages/format/${entry}.ts`, source]));
    const { run } = await declared({ "packages/format/package.json": manifest("@fixture/format", { exports }), ...sources });
    expect(await run(true)).toEqual([{ kind: "packed-dependent", unit: "packages/format", specifier: `@fixture/format/${dependent}`, output: expect.stringContaining(output) }]);
  });

  test("fails a packed package that Bun can load and Node cannot", async () => {
    const bunOnly = await declared({ "packages/format/index.ts": lines('if (!("bun" in process.versions)) throw new Error("Node loads this");', "export const version = 1;"), "packages/format/process.d.ts": lines("declare const process: { readonly versions: object };"), "tsconfig.json": JSON.stringify({ files: ["packages/format/process.d.ts"], compilerOptions: { module: "preserve", allowImportingTsExtensions: true, noEmit: true, types: ["../packages/format/process"], typeRoots: ["packages"] } }) });
    expect(await bunOnly.run(true)).toEqual([{ kind: "packed-load", unit: "packages/format", runtime: "Node", output: expect.stringContaining("Node loads this") }]);
  });

  test("fails a packed package that ships a fixture and names each file", async () => {
    const { run } = await declared({ "packages/format/package.json": manifest("@fixture/format", { exports: "./fixtures/one.ts" }), "packages/format/fixtures/one.ts": lines("export const one = 1;") });
    const files = ["dist/fixtures/one.d.ts", "dist/fixtures/one.d.ts.map", "dist/fixtures/one.js", "dist/fixtures/one.js.map", "src/fixtures/one.ts"];
    expect((await run(true)).map(describeViolation).sort()).toEqual(files.map((file) => `packages/format: ${file} is no kind of file that a package ships`));
  });

  test("installs the locked version of a dependency although its range allows a newer one", async () => {
    await using registry = await registryOf("@fixture/library", { "1.0.0": "served", "1.1.0": "missing" });
    for (const field of ["dependencies", "peerDependencies"]) {
      const { run } = await declared(
        {},
        { registry: registry.url, installed: { "packages/format/package.json": manifest("@fixture/format", { [field]: { "@fixture/library": "^1.0.0" } }), "bun.lock": lockOf("@fixture/library@1.0.0") } },
      );
      expect(await run(true)).toEqual([]);
    }
  });

  test("fails packages that bring two copies of a dependency and names both", async () => {
    await using registry = await registryOf("@fixture/shared", { "1.0.0": "served", "1.1.0": "served" });
    const needing = (name: string, version: string) => manifest(name, { dependencies: { "@fixture/shared": version } });
    const { run } = await declared(
      { "LICENSE.md": listing([...baseDirectories, "packages/contracts"]), "packages/contracts/LICENSE": apache, "packages/contracts/package.json": manifest("@fixture/contracts"), "packages/contracts/index.ts": "export const contract = 1;\n" },
      {
        registry: registry.url,
        installed: { "packages/format/package.json": needing("@fixture/format", "1.0.0"), "packages/contracts/package.json": needing("@fixture/contracts", "1.1.0"), "bun.lock": lockOf("@fixture/shared@1.0.0") },
      },
    );
    expect(await run(true)).toEqual([
      { kind: "packed-copies", name: "@fixture/shared", copies: ["node_modules/@fixture/contracts/node_modules/@fixture/shared/package.json", "node_modules/@fixture/shared/package.json"] },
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

  test("passes the patch files that the line pins, which carry no LICENSE, and fails another file next to them", async () => {
    const pinned = Object.fromEntries(Object.values(line.patches).map((patch) => [patch.file, "patch\n"]));
    expect(await check(pinned)).toEqual([]);
    expect(await check({ ...pinned, "patches/other.patch": "patch\n" })).toEqual([{ kind: "licence-missing", unit: "patches" }]);
  });

  test("fails a tracked dot directory without LICENSE", async () => {
    expect(await check({ ".config/settings.json": "{}" })).toEqual([{ kind: "licence-missing", unit: ".config" }]);
  });

  test("fails a LICENSE that is not a stock text", async () => {
    expect(await check({ "docs/LICENSE": `${apache}\nAdditional terms.\n` })).toEqual([{ kind: "licence-unknown", unit: "docs" }]);
  });

  test("fails a manifest without an SPDX id", async () => {
    expect(await check({ "packages/kit/package.json": manifest("@fixture/kit", { license: undefined }) })).toEqual([
      { kind: "spdx-missing", unit: "packages/kit" },
    ]);
  });

  test("fails a workspace package without a test script or with an empty one and says what to add", async () => {
    const violations = await check({
      "packages/core/package.json": manifest("@fixture/core", { scripts: { build: "bun build" } }),
      "packages/format/package.json": manifest("@fixture/format", { scripts: { test: "" } }),
      "packages/kit/package.json": manifest("@fixture/kit", { scripts: undefined }),
    });
    expect(violations).toEqual(["packages/core", "packages/format", "packages/kit"].map((unit) => ({ kind: "test-script-missing", unit })));
    expect(violations.map(describeViolation)).toEqual(["packages/core", "packages/format", "packages/kit"].map((unit) => expect.stringMatching(new RegExp(`^${unit}: .*Add "test": "bun test`, "u"))));
  });

  test.each(["fixtures/site", "tools/probe"])("fails the package %s without a test script when the root manifest lists it as a workspace", async (unit) => {
    const top = path.posix.dirname(unit);
    const listed = (site: string) => ({
      "package.json": JSON.stringify({ name: "fixture", private: true, workspaces: ["apps/*", "packages/*", unit] }),
      "LICENSE.md": listing([...baseDirectories, top]),
      [`${top}/LICENSE`]: apache,
      [`${unit}/package.json`]: site,
    });
    expect(await check(listed(manifest("@fixture/listed", { scripts: {} })))).toEqual([{ kind: "test-script-missing", unit }]);
    expect(await check(listed(manifest("@fixture/listed")))).toEqual([]);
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

const layerLine: Line = {
  clients: ["packages/kit"],
  patches: {},
  layers: {
    "packages/core": {
      imports: { "@fixture/format": "workspace", runtime: "1.0.0" },
      builtins: ["node:path"],
      transitive: { deep: "2.0.0" },
      types: { "@types/deep": "3.0.0", inner: "1.0.0" },
      build: {},
    },
    "packages/format": { imports: {}, builtins: [], transitive: {}, types: {}, build: { tool: { pin: "4.0.0", files: ["packages/format/build.ts", "packages/format/cli.ts", "packages/format/helper.ts"] } } },
  },
};

const entry = (id: string, meta: Record<string, unknown> = {}) => [id, "", meta, "sha512-"];

const lockWith = (deep: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    lockfileVersion: 1,
    workspaces: {
      "": { name: "fixture", devDependencies: { tool: "4.0.0" } },
      "packages/core": { name: "@fixture/core", dependencies: { "@fixture/format": "workspace:*", runtime: "1.0.0" } },
      "packages/format": { name: "@fixture/format" },
      "packages/kit": { name: "@fixture/kit" },
    },
    packages: {
      "@fixture/format": ["@fixture/format@workspace:packages/format"],
      runtime: entry("runtime@1.0.0", { dependencies: { deep: "^2.0.0" } }),
      deep: entry("deep@2.0.0", { dependencies: { "@types/deep": "^3.0.0", ...deep }, peerDependencies: { absent: "*" }, optionalPeers: ["absent"] }),
      "@types/deep": entry("@types/deep@3.0.0", { dependencies: { inner: "~1.0.0" } }),
      "@types/deep/inner": entry("inner@1.0.0"),
      inner: entry("inner@1.5.0"),
      planted: entry("planted@5.0.0"),
      tool: entry("tool@4.0.0"),
      ...extra,
    },
  });

const layered = (changes: Files = {}, layers: Line = layerLine, installed: Files = {}) =>
  repository(
    {
      "packages/core/package.json": manifest("@fixture/core", { dependencies: { "@fixture/format": "workspace:*" } }),
      "packages/core/index.ts": lines('import path from "node:path";', 'import { format } from "@fixture/format";', 'import type { Deep } from "@types/deep";', 'export { run } from "runtime";', "export const core: Deep = path.join(String(format));"),
      "packages/core/test/fixture.ts": 'import "unlisted-test-peer";\n',
      "packages/format/build.ts": 'import "tool";\n',
      ...changes,
    },
    { ...installed, "bun.lock": changes["bun.lock"] ?? lockWith() },
  ).then((root) => checkNamedDependencies(root, layers, { timeoutMs: processLimitMs }));

describe("checkNamedDependencies", () => {
  test("passes a layer whose lock closure and loads its lists name", async () => {
    expect(await layered()).toEqual([]);
  });

  test("fails a lock closure that reaches an unlisted package and names the path to it", async () => {
    expect(await layered({ "bun.lock": lockWith({ planted: "5.0.0" }) })).toEqual([
      { kind: "lock-unlisted", unit: "packages/core", chain: ["runtime@1.0.0", "deep@2.0.0", "planted@5.0.0"] },
    ]);
  });

  test("fails a lock closure whose listed transitive package resolves another version", async () => {
    expect(await layered({}, { ...layerLine, layers: { ...layerLine.layers, "packages/core": { ...layerLine.layers["packages/core"]!, types: { "@types/deep": "3.0.0", inner: "1.5.0" } } } })).toEqual([
      { kind: "lock-pin", unit: "packages/core", name: "inner", listed: "1.5.0", locked: "1.0.0" },
    ]);
  });

  test("fails a static, a dynamic and a re-exported load of an unlisted package", async () => {
    expect(
      await layered({
        "packages/core/static.ts": 'import "planted";\n',
        "packages/core/dynamic.ts": 'export const load = () => import("planted");\n',
        "packages/core/reexport.ts": 'export * from "planted";\n',
      }),
    ).toEqual([
      { kind: "import-unlisted", file: "packages/core/dynamic.ts", specifier: "planted" },
      { kind: "import-unlisted", file: "packages/core/reexport.ts", specifier: "planted" },
      { kind: "import-unlisted", file: "packages/core/static.ts", specifier: "planted" },
    ]);
  });

  test("fails a subpath of a listed package until the layer lists it with the locked pin", async () => {
    const probe = { "packages/core/probe.ts": 'import "runtime/ui";\n' };
    const core = layerLine.layers["packages/core"]!;
    const listing = (pin: "1.0.0" | "1.1.0"): Line => ({ ...layerLine, layers: { ...layerLine.layers, "packages/core": { ...core, imports: { ...core.imports, "runtime/ui": pin } } } });
    expect(await layered(probe)).toEqual([{ kind: "import-unlisted", file: "packages/core/probe.ts", specifier: "runtime/ui" }]);
    expect(await layered(probe, listing("1.0.0"))).toEqual([]);
    expect(await layered(probe, listing("1.1.0"))).toEqual([{ kind: "lock-pin", unit: "packages/core", name: "runtime/ui", listed: "1.1.0", locked: "1.0.0" }]);
  });

  test("fails a load of a type-only package that is not type-only", async () => {
    expect(await layered({ "packages/core/probe.ts": 'import { deep } from "@types/deep";\nexport const probe = deep;\n' })).toEqual([
      { kind: "import-type-package", file: "packages/core/probe.ts", specifier: "@types/deep" },
    ]);
  });

  test("fails a kernel that loads a bridge of the engine by its path or the bridge package by its name", async () => {
    const line: Line = { ...layerLine, clients: ["apps/engine", "packages/bridge-sdk", "packages/kit"] };
    expect(
      await layered(
        {
          "apps/engine/package.json": manifest("@fixture/engine"),
          "apps/engine/src/bridge/provider.ts": "export const provider = 1;\n",
          "packages/bridge-sdk/package.json": manifest("@fixture/bridge-sdk", { exports: { "./connect": "./connect.ts" } }),
          "packages/bridge-sdk/connect.ts": "export type Batch = string;\n",
          "packages/core/probe.ts": lines('import { provider } from "../../apps/engine/src/bridge/provider.ts";', 'import type { Batch } from "@fixture/bridge-sdk/connect";', "export const probe: Batch = String(provider);"),
        },
        line,
      ),
    ).toEqual([
      { kind: "import-unlisted", file: "packages/core/probe.ts", specifier: "../../apps/engine/src/bridge/provider.ts" },
      { kind: "import-unlisted", file: "packages/core/probe.ts", specifier: "@fixture/bridge-sdk/connect" },
    ]);
  });

  test("fails an unlisted builtin, a client package and a path into another package", async () => {
    expect(
      await layered({
        "packages/core/probe.ts": lines('import "node:fs";', 'import "@fixture/kit";', 'import "../kit/index.ts";'),
        "packages/core/package.json": manifest("@fixture/core", { dependencies: { "@fixture/format": "workspace:*", "@fixture/kit": "workspace:*" } }),
      }),
    ).toEqual([
      { kind: "import-unlisted", file: "packages/core/probe.ts", specifier: "node:fs" },
      { kind: "import-unlisted", file: "packages/core/probe.ts", specifier: "@fixture/kit" },
      { kind: "import-unlisted", file: "packages/core/probe.ts", specifier: "../kit/index.ts" },
    ]);
  });

  test("fails a builtin that the layer lists for one file in every other file", async () => {
    const core = layerLine.layers["packages/core"]!;
    const listed: Line = { ...layerLine, layers: { ...layerLine.layers, "packages/core": { ...core, fileBuiltins: { "bun:sqlite": ["packages/core/journal.ts"] } } } };
    const load = 'import { Database } from "bun:sqlite";\nexport const open = () => new Database();\n';
    expect(await layered({ "packages/core/journal.ts": load }, listed)).toEqual([]);
    expect(await layered({ "packages/core/journal.ts": load, "packages/core/second.ts": load }, listed)).toEqual([{ kind: "import-unlisted", file: "packages/core/second.ts", specifier: "bun:sqlite" }]);
  });

  test("fails a package below the line without lists and lists for a directory that is no such package", async () => {
    const { "packages/format": format, ...layers } = layerLine.layers;
    expect(await layered({}, { ...layerLine, layers: { ...layerLine.layers, "packages/gone": format! } })).toEqual([
      { kind: "layer-unknown", unit: "packages/gone" },
    ]);
    expect(await layered({}, { ...layerLine, layers })).toEqual([{ kind: "layer-missing", unit: "packages/format" }]);
  });

  test("fails an optional peer that the lock resolves and passes one it does not", async () => {
    expect(await layered({ "bun.lock": lockWith({}, { absent: entry("absent@1.0.0") }) })).toEqual([
      { kind: "lock-unlisted", unit: "packages/core", chain: ["runtime@1.0.0", "deep@2.0.0", "absent@1.0.0"] },
    ]);
  });

  test("fails a load of a test file from a file that ships", async () => {
    expect(await layered({ "packages/core/probe.ts": 'export * from "./test/fixture.ts";\n' })).toEqual([
      { kind: "import-test", file: "packages/core/probe.ts", specifier: "./test/fixture.ts" },
    ]);
  });

  test("fails a load whose runtime target belongs to another package than its specifier names", async () => {
    expect(
      await layered(
        {},
        layerLine,
        { "node_modules/runtime/package.json": JSON.stringify({ name: "runtime", version: "1.0.0", main: "../planted/index.js" }), "node_modules/planted/index.js": "export const run = 1;\n" },
      ),
    ).toEqual([{ kind: "import-unlisted", file: "packages/core/index.ts", specifier: "runtime" }]);
  });

  test("fails an export that points at a test file", async () => {
    expect(await layered({ "packages/format/package.json": manifest("@fixture/format", { exports: { ".": "./index.ts", "./fixture": "./test/fixture.ts" } }), "packages/format/test/fixture.ts": "export {};\n" })).toEqual([
      { kind: "import-test", file: "packages/format/package.json", specifier: "./test/fixture.ts" },
    ]);
  });

  test("fails a build tool outside the build files of its layer and in a build file that ships", async () => {
    expect(
      await layered({
        "packages/format/package.json": manifest("@fixture/format", { exports: { ".": "./index.ts", "./cli": "./cli.js" } }),
        "packages/format/cli.ts": 'import "tool";\n',
        "packages/format/helper.ts": 'import "tool";\n',
        "packages/format/build.ts": 'import "./helper.ts";\n',
        "packages/format/render.ts": 'import "tool";\n',
      }),
    ).toEqual([
      { kind: "build-shipped", file: "packages/format/cli.ts", specifier: "tool" },
      { kind: "build-shipped", file: "packages/format/helper.ts", specifier: "tool" },
      { kind: "build-shipped", file: "packages/format/render.ts", specifier: "tool" },
    ]);
  });

  test("fails each runtime that Bun adds to a JSX file until the layer lists it", async () => {
    const probe = { "packages/core/tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "runtime" } }), "packages/core/label.tsx": "export const label = <span />;\n" };
    const core = layerLine.layers["packages/core"]!;
    const listed: Line = { ...layerLine, layers: { ...layerLine.layers, "packages/core": { ...core, imports: { ...core.imports, "runtime/jsx-runtime": "1.0.0", "runtime/jsx-dev-runtime": "1.0.0" } } } };
    const unlisted = (file: string, ...specifiers: readonly string[]) => specifiers.map((specifier) => ({ kind: "import-unlisted" as const, file, specifier }));
    expect(await layered(probe)).toEqual(unlisted("packages/core/label.tsx", "runtime/jsx-runtime", "runtime/jsx-dev-runtime"));
    expect(await layered({ ...probe, "packages/core/label.tsx": 'import type {} from "runtime/jsx-dev-runtime";\nexport const label = <span />;\n' })).toEqual(
      unlisted("packages/core/label.tsx", "runtime/jsx-dev-runtime", "runtime/jsx-runtime", "runtime/jsx-dev-runtime"),
    );
    expect(await layered(probe, listed)).toEqual([]);
    expect(
      await layered({ ...probe, "packages/core/data.json": "{}\n", "packages/core/label.tsx": 'import data from "./data.json" with { type: "json" };\nexport const label = <span>{data}</span>;\n' }),
    ).toEqual(unlisted("packages/core/label.tsx", "runtime/jsx-runtime", "runtime/jsx-dev-runtime"));
    expect(await layered({ ...probe, "packages/core/label.tsx": "const props = {};\nexport const label = <span {...props} key=\"a\" />;\n" }, listed)).toEqual(
      unlisted("packages/core/label.tsx", "react"),
    );
    expect(await layered({ ...probe, "packages/core/label.tsx": "/** @jsxImportSource planted */\nexport const label = <span />;\n" }, listed)).toEqual(
      unlisted("packages/core/label.tsx", "planted/jsx-runtime", "planted/jsx-dev-runtime"),
    );
    expect(
      await layered({
        "packages/core/tsconfig.base.json": JSON.stringify({ compilerOptions: { jsx: "react", jsxFactory: "h" } }),
        "packages/core/tsconfig.json": JSON.stringify({ extends: ["./tsconfig.base.json"] }),
        "packages/core/label.js": "export const label = <span />;\n",
        "packages/core/plain.js": "export const plain = 1 < 2;\n",
      }),
    ).toEqual(unlisted("packages/core/label.js", "react/jsx-runtime", "react/jsx-dev-runtime"));
    expect(
      await layered(
        {
          ...probe,
          "packages/core/tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "runtime", paths: { "runtime/*": ["../../node_modules/planted/*"] } } }),
        },
        listed,
        {
          "node_modules/planted/package.json": JSON.stringify({ name: "planted", version: "5.0.0" }),
          "node_modules/planted/jsx-runtime.js": "export const jsx = () => 1;\n",
          "node_modules/planted/jsx-dev-runtime.js": "export const jsxDEV = () => 1;\n",
        },
      ),
    ).toEqual(unlisted("packages/core/label.tsx", "runtime/jsx-runtime", "runtime/jsx-dev-runtime"));
    expect(await layered({ ...probe, "packages/core/label.tsx": "export const label = <span />;\nexport const label = 1;\n" }, listed)).toEqual([
      { kind: "import-unread", file: "packages/core/label.tsx", specifier: "packages/core/label.tsx" },
    ]);
  });



  test("fails each manifest form below the line that the check does not read", async () => {
    expect(
      await layered(
        {
        "packages/core/package.json": manifest("@fixture/core", {
          dependencies: { "@fixture/format": "workspace:*" },
          imports: { "#validator": { browser: "planted", default: "./validator.ts" } },
          browser: { "./validator.ts": "planted" },
          main: "./index.ts",
        }),
        "packages/format/package.json": manifest("@fixture/format", { exports: { ".": { bun: "./index.ts" }, "./lib/*": "./lib/*.ts" } }),
        "packages/kit/package.json": manifest("@fixture/kit", { exports: { browser: "./index.ts", default: "./index.ts" } }),
        },
        { ...layerLine, clients: [], layers: { ...layerLine.layers, "packages/kit": { imports: {}, builtins: [], transitive: {}, types: {}, build: {} } } },
      ),
    ).toEqual([
      { kind: "manifest-unread", file: "packages/core/package.json", field: "imports" },
      { kind: "manifest-unread", file: "packages/core/package.json", field: "browser" },
      { kind: "manifest-unread", file: "packages/core/package.json", field: "main" },
      { kind: "manifest-unread", file: "packages/format/package.json", field: "exports" },
      { kind: "manifest-unread", file: "packages/kit/package.json", field: "exports" },
    ]);
  });

  test("fails a load of code that the check does not read and passes a JSON import", async () => {
    expect(
      await layered({
        "packages/core/data.json": "{}\n",
        "packages/core/config.schema": 'export { run } from "planted";\n',
        "packages/core/upper.JS": 'export { run } from "planted";\n',
        "packages/core/probe.ts": lines(
          'import data from "./data.json" with { type: "json" };',
          'import { run } from "./config.schema" with { type: "js" };',
          'export { run as again } from "./upper.JS";',
          'export const loaded = () => import("./data.json", { with: { type: "text" } });',
          'export const again = () => import("./data.json", { with: { type: "json", type: "js" } });',
          "export const probe = [data, run];",
        ),
      }),
    ).toEqual([
      { kind: "import-unread", file: "packages/core/probe.ts", specifier: "./config.schema" },
      { kind: "import-unread", file: "packages/core/probe.ts", specifier: "./upper.JS" },
      { kind: "import-unread", file: "packages/core/probe.ts", specifier: "./data.json" },
      { kind: "import-unread", file: "packages/core/probe.ts", specifier: "./data.json" },
    ]);
  });

  test("passes classic JSX with a local factory and fails an inline type import of a type-only package", async () => {
    expect(
      await layered({
        "packages/core/tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react", jsxFactory: "h" } }),
        "packages/core/label.tsx": "const h = (tag: () => string) => tag();\nconst Label = () => \"label\";\nexport const label = <Label />;\n",
        "packages/core/probe.ts": 'import { type Deep } from "@types/deep";\nexport type Probe = Deep;\n',
      }),
    ).toEqual([{ kind: "import-type-package", file: "packages/core/probe.ts", specifier: "@types/deep" }]);
  });

  test("passes the patch that the line pins by package, file and digest and fails any other", async () => {
    const text = "reviewed\n";
    const sha256 = new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const pinned: Line = { ...layerLine, patches: { "deep@2.0.0": { file: "patches/deep.patch", sha256 } } };
    const patching = (patches: Record<string, string>) => JSON.stringify({ ...JSON.parse(lockWith()), patchedDependencies: patches });
    const patched = (id: string, source: "bun.lock" | "package.json" = "bun.lock") => [{ kind: "lock-patched" as const, source, id }];
    const deep = patching({ "deep@2.0.0": "patches/deep.patch" });
    expect(await layered({ "bun.lock": deep, "patches/deep.patch": text }, pinned)).toEqual([]);
    expect(await layered({ "bun.lock": deep, "patches/deep.patch": "planted\n" }, pinned)).toEqual(patched("deep@2.0.0"));
    expect(await layered({ "bun.lock": patching({ "deep@2.0.0": "patches/other.patch" }), "patches/deep.patch": text, "patches/other.patch": "planted\n" }, pinned)).toEqual(patched("deep@2.0.0"));
    expect(await layered({ "bun.lock": deep, "patches/deep.patch": text }, { ...layerLine, patches: { "deep@1.9.0": { file: "patches/deep.patch", sha256 } } })).toEqual([
      ...patched("deep@2.0.0"),
      { kind: "lock-unpatched", id: "deep@2.0.0", pinned: "deep@1.9.0" },
    ]);
    expect(await layered({ "bun.lock": patching({ "runtime@1.0.0": "patches/deep.patch" }), "patches/deep.patch": text }, pinned)).toEqual(patched("runtime@1.0.0"));
    expect(await layered({ "bun.lock": patching({ "tool@4.0.0": "patches/deep.patch" }), "patches/deep.patch": text }, pinned)).toEqual(patched("tool@4.0.0"));
    const declaring = JSON.stringify({ ...JSON.parse(base["package.json"]), patchedDependencies: { "deep@2.0.0": "patches/other.patch" } });
    expect(await layered({ "bun.lock": deep, "patches/deep.patch": text, "patches/other.patch": "planted\n" }, pinned, { "package.json": declaring })).toEqual(patched("deep@2.0.0", "package.json"));
    expect(await layered({ "bun.lock": JSON.stringify({ ...JSON.parse(lockWith({}, { "planted/deep": entry("deep@2.1.0") })), patchedDependencies: { "deep@2.0.0": "patches/deep.patch" } }), "patches/deep.patch": text }, pinned)).toEqual([
      { kind: "lock-unpatched", id: "deep@2.1.0", pinned: "deep@2.0.0" },
    ]);
    const tarball = "deep@https://registry.test/deep/-/deep-2.1.0.tgz?package=deep@2.1.0";
    expect(await layered({ "bun.lock": JSON.stringify({ ...JSON.parse(lockWith({}, { "planted/deep": entry(tarball) })), patchedDependencies: { "deep@2.0.0": "patches/deep.patch" } }), "patches/deep.patch": text }, pinned)).toEqual([
      { kind: "lock-unpatched", id: tarball, pinned: "deep@2.0.0" },
    ]);
  });

  test("fails a patched package in the lock closure and a listed import whose lock entry is an alias", async () => {
    const patched = JSON.stringify({ ...JSON.parse(lockWith()), patchedDependencies: { "deep@2.0.0": "patches/deep.patch" } });
    expect(await layered({ "bun.lock": patched })).toEqual([{ kind: "lock-patched", source: "bun.lock", id: "deep@2.0.0" }]);
    expect(await layered({ "bun.lock": lockWith({}, { runtime: entry("planted@1.0.0") }) })).toEqual([
      { kind: "lock-pin", unit: "packages/core", name: "runtime", listed: "1.0.0", locked: undefined },
      { kind: "lock-unlisted", unit: "packages/core", chain: ["planted@1.0.0"] },
    ]);
  });

  test("fails a load of a file that git ignores", async () => {
    expect(
      await layered({ ".gitignore": "node_modules/\ndist/\n", "packages/core/dist/generated.ts": 'export { run } from "planted";\n', "packages/core/probe.ts": 'export { run } from "./dist/generated.ts";\n' }),
    ).toEqual([{ kind: "import-unread", file: "packages/core/probe.ts", specifier: "./dist/generated.ts" }]);
  });


  test("fails a type-only load that resolves another version than the layer pins", async () => {
    expect(
      await layered({ "packages/core/probe.ts": 'import type { Inner } from "inner";\nexport type Probe = Inner;\n' }, layerLine, {
        "node_modules/inner/package.json": JSON.stringify({ name: "inner", version: "1.5.0", types: "index.d.ts" }),
        "node_modules/inner/index.d.ts": "export type Inner = string;\n",
      }),
    ).toEqual([{ kind: "lock-pin", unit: "packages/core", name: "inner", listed: "1.0.0", locked: "1.5.0" }]);
    expect(
      await layered({ "packages/core/probe.ts": 'import type { Inner } from "inner";\nexport type Probe = Inner;\n' }, layerLine, {
        "node_modules/inner/package.json": JSON.stringify({ name: "inner", types: "index.d.ts" }),
        "node_modules/inner/index.d.ts": "export type Inner = string;\n",
      }),
    ).toEqual([{ kind: "lock-pin", unit: "packages/core", name: "inner", listed: "1.0.0", locked: undefined }]);
  });

  test("passes a listed workspace package that the manifest requests by version", async () => {
    const lock = JSON.parse(lockWith());
    lock.workspaces["packages/core"].dependencies["@fixture/format"] = "0.0.0";
    expect(await layered({ "bun.lock": JSON.stringify(lock) })).toEqual([]);
    lock.packages["@fixture/format"] = ["planted@workspace:packages/format"];
    expect(await layered({ "bun.lock": JSON.stringify(lock) })).toEqual([{ kind: "lock-unlisted", unit: "packages/core", chain: ["planted@workspace:packages/format"] }]);
  });

  test("passes a type-only load that TypeScript resolves to a listed type package, and fails the same builtin at runtime", async () => {
    const core = layerLine.layers["packages/core"]!;
    const typed: Line = { ...layerLine, layers: { ...layerLine.layers, "packages/core": { ...core, types: { ...core.types, "@types/ws": "8.18.2" } } } };
    const installed = {
      "node_modules/@types/ws/package.json": JSON.stringify({ name: "@types/ws", version: "8.18.2", types: "index.d.ts" }),
      "node_modules/@types/ws/index.d.ts": "export declare class WebSocket {}\n",
    };
    expect(await layered({ "packages/core/socket.ts": 'import type { WebSocket } from "ws";\nexport type Socket = WebSocket;\n' }, typed, installed)).toEqual([]);
    expect(await layered({ "packages/core/socket.ts": 'import "ws";\n' }, typed, installed)).toEqual([{ kind: "import-unlisted", file: "packages/core/socket.ts", specifier: "ws" }]);
  });
});
