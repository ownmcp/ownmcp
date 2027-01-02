import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Linter } from "eslint";
import config from "../eslint.config.ts";

const root = path.join(import.meta.dir, "..");

const failuresOf = (source: string, file: string) =>
  new Linter({ configType: "flat", cwd: root })
    .verify(source, config, { filename: path.join(root, file), filterCodeBlock: () => true })
    .filter((message) => message.severity === 2);

const errorsOf = (source: string, file = "example.ts") => failuresOf(source, file).map((message) => message.ruleId);

describe("lint", () => {
  test("passes plain code", () => {
    expect(errorsOf("export const answer: number = 42;\n")).toEqual([]);
  });

  test("passes a shebang and comment markers inside strings", () => {
    expect(errorsOf('#!/usr/bin/env bun\nexport const url = "https://example.com/* x */";\n')).toEqual([]);
  });

  test("fails an explicit any", () => {
    expect(errorsOf("export const value: any = 1;\n")).toEqual(["@typescript-eslint/no-explicit-any"]);
  });

  test("leaves out the scratch folder at the root and reads one in a package", () => {
    const source = "export const value: any = 1;\n";
    expect([errorsOf(source, "scratch/probe.ts"), errorsOf(source, "packages/core/scratch/probe.ts")]).toEqual([[], ["@typescript-eslint/no-explicit-any"]]);
  });

  test.each([
    ["a line comment", "// note\nexport const a = 1;\n"],
    ["a block comment", "/* note */\nexport const a = 1;\n"],
    ["a doc comment", "/** note */\nexport const a = 1;\n"],
    ["a triple-slash directive", '/// <reference types="bun" />\nexport const a = 1;\n'],
    ["a type checker directive", "// @ts-expect-error\nexport const a: number = 'x';\n"],
  ])("fails %s", (_, source) => {
    expect(errorsOf(source)).toEqual(["ownmcp/no-comments"]);
  });

  test("ignores a disable directive and fails it as a comment", () => {
    expect(errorsOf("/* eslint-disable */\nexport const value: any = 1;\n").sort()).toEqual([
      "@typescript-eslint/no-explicit-any",
      "ownmcp/no-comments",
    ]);
  });

  const portableFiles = ["packages/core/catalog.ts", "packages/front/server.ts"];

  describe.each(portableFiles)("in %s", (file) => {
    test.each([
      ["an import of bun", 'import { file } from "bun";\nexport const read = file;\n', "no-restricted-imports"],
      ["an import of bun:sqlite", 'import { Database } from "bun:sqlite";\nexport const store = Database;\n', "no-restricted-imports"],
      ["an import of node:fs", 'import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n', "no-restricted-imports"],
      ["a side effect import of node:fs", 'import "node:fs";\n', "no-restricted-imports"],
      ["an import of the bare builtin fs", 'import fs from "fs";\nexport const read = fs;\n', "no-restricted-imports"],
      ["an import of the builtin subpath fs/promises", 'import { readFile } from "fs/promises";\nexport const read = readFile;\n', "no-restricted-imports"],
      ["a dynamic import", 'export const fs = import("node:fs");\n', "no-restricted-syntax"],
      ["a require call", 'export const fs = require("node:fs");\n', "no-restricted-globals"],
      ["the process global", "export const cwd = process.cwd();\n", "no-restricted-globals"],
      ["the Buffer global", "export const bytes = Buffer.alloc(4);\n", "no-restricted-globals"],
      ["the Bun global", 'export const read = Bun.file("x");\n', "no-restricted-globals"],
      ["Bun through globalThis", 'export const read = globalThis.Bun.file("x");\n', "no-restricted-globals"],
      ["import.meta", "export const dir = import.meta.dir;\n", "no-restricted-syntax"],
    ])("fails %s", (_, source, rule) => {
      expect(errorsOf(source, file)).toEqual([rule]);
    });

    test("passes a test file that imports bun:test and node:path", () => {
      expect(errorsOf('import { test } from "bun:test";\nimport path from "node:path";\nexport const both = [test, path];\n', file.replace(/\.ts$/, ".test.ts"))).toEqual([]);
    });
  });

  describe.each(["packages/core/kernel.ts", "packages/core/journal.ts", "packages/core/executor.ts"])("in the kernel file %s", (file) => {
    test.each(["./recipe-provider.ts", "./recipe.ts", "./dispatcher.ts", "@ownmcp.dev/format", "@ownmcp.dev/format/summary", "node:fs", "bun"])("fails an import of %s", (name) => {
      expect(errorsOf(`import { planted } from "${name}";\nexport const held = planted;\n`, file)).toEqual(["no-restricted-imports"]);
    });

    test("passes effect, the contracts and its neighbours", () => {
      expect(errorsOf('import { Effect } from "effect";\nimport { isToolResultError } from "@ownmcp.dev/contracts/errors";\nimport { admit } from "./schedule.ts";\nexport const held = [Effect, isToolResultError, admit];\n', file)).toEqual([]);
    });
  });

  test("passes the recipe provider that reads a summary", () => {
    expect(errorsOf('import { spentClasses } from "@ownmcp.dev/format/summary";\nexport const held = spentClasses;\n', "packages/core/recipe-provider.ts")).toEqual([]);
  });

  const bundledDirectories = ["apps/engine/src", ...fs.readdirSync(path.join(root, "packages"), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? [`packages/${entry.name}`] : []))];

  test.each(bundledDirectories)("fails an import by a computed name in %s", (directory) => {
    expect(errorsOf('const name = "planted";\nexport const loaded = import(name);\n', `${directory}/planted.ts`)).toEqual(["no-restricted-syntax"]);
  });

  describe.each(["apps/engine/src/planted.ts", "apps/engine/src/bridge/folder-bridge.ts", "packages/contracts/planted.ts"])("in %s", (file) => {
    test.each([
      ["a segmenter", "const letters = new Intl.Segmenter();\n"],
      ["a date format without new", 'export const days = Intl.DateTimeFormat("en");\n'],
      ["a plural rule through globalThis", "export const plurals = [new globalThis.Intl.PluralRules()];\n"],
      ["a segmenter in a static field", "export class Letters { static readonly all = new Intl.Segmenter(); }\n"],
    ])("fails %s that the module makes while it loads", (_, source) => {
      expect(errorsOf(source, file)).toEqual(["ownmcp/no-intl-at-load"]);
    });

    test("passes an Intl object in a function, a method and a field of an instance, and a type of Intl", () => {
      expect(errorsOf("export const lettersOf = (text: string) => new Intl.Segmenter().segment(text);\nexport class Letters { readonly all = new Intl.Segmenter(); days(options: Intl.DateTimeFormatOptions) { return Intl.DateTimeFormat(\"en\", options); } }\n", file)).toEqual([]);
    });
  });

  describe("in apps/engine/src/main.ts", () => {
    const file = "apps/engine/src/main.ts";

    test.each([
      ["an import by a template literal", 'export const loaded = import(`planted`);\n'],
      ["a require call", 'export const loaded = require("planted");\n'],
    ])("fails %s", (_, source) => {
      expect(errorsOf(source, file)).toEqual(["no-restricted-syntax"]);
    });

    test("passes an import by a literal path and the APIs of Bun and Node", () => {
      expect(errorsOf('import net from "node:net";\nexport const loaded = import("./engine.ts");\nexport const both = [net, Bun.file, process.argv];\n', file)).toEqual([]);
    });
  });

  describe("in a unit test of the engine", () => {
    const file = "apps/engine/src/planted.test.ts";

    test.each([
      ["the entry of the engine in its folder", 'const entry = path.join(import.meta.dir, "main.ts");\n'],
      ["the entry of the engine by a relative path", 'const entry = path.join(import.meta.dir, "../src/main.ts");\n'],
      ["the entry of the engine in a template literal", "const entry = `${import.meta.dir}/main.ts`;\n"],
    ])("fails %s", (_, source) => {
      expect(errorsOf(source, file)).toEqual(["no-restricted-syntax"]);
    });

    test("passes testEngine, and the entry of the engine in endpoint.test.ts", () => {
      expect([
        errorsOf('const child = Bun.spawn([process.execPath, ...testEngine, "daemon"]);\n', file),
        errorsOf('const entry = path.join(import.meta.dir, "main.ts");\n', "apps/engine/src/endpoint.test.ts"),
      ]).toEqual([[], []]);
    });
  });

  describe("in the desktop interface", () => {
    const view = "apps/desktop/src/effect/pages/Planted.ts";

    test.each([
      ["an import of the Tauri core in a view", 'import { invoke } from "@tauri-apps/api/core";\nexport const call = invoke;\n', view, "no-restricted-imports"],
      ["an import() in an event handler of a view", 'export const onClick = async () => (await import("@tauri-apps/api/core")).invoke("shown");\n', view, "no-restricted-syntax"],
      ["an import() of a parenthesized name in a view", 'export const late = () => import(("@tauri-apps/api/core"));\n', view, "no-restricted-syntax"],
      ["an import() of a called name in a view", 'const resolve = (name: string) => name;\nexport const late = () => import(resolve("planted"));\n', view, "no-restricted-syntax"],
      ["an import() by a computed name in a view", 'const name = "planted";\nexport const late = () => import(name);\n', view, "no-restricted-syntax"],
      ["an import() in a module", 'export const late = () => import("@tauri-apps/api/core");\n', "apps/desktop/src/lib/late.ts", "no-restricted-syntax"],
    ])("fails %s", (_, source, file, rule) => {
      expect(errorsOf(source, file)).toEqual([rule]);
    });

    test("passes the Tauri core in shell.ts and a view with ordinary expressions", () => {
      expect([
        errorsOf('import { invoke } from "@tauri-apps/api/core";\nexport { invoke };\n', "apps/desktop/src/lib/shell.ts"),
        errorsOf('import { engine } from "$lib/shell.ts";\nlet count = 0;\nexport const press = () => [engine, (count += 1)];\n', view),
      ]).toEqual([[], []]);
    });
  });

  describe("in an Effect view", () => {
    const view = "apps/desktop/src/effect/pages/Planted.ts";

    test.each([
      ["a raw img", 'export const view = (h: H) => h.img.attrs({ src: "a.png" });\n', "no-restricted-syntax"],
      ["an img by its tag name", 'export const view = (h: H) => h.el("img").attrs({ src: "a.png" });\n', "no-restricted-syntax"],
      ["a raw img of a builder with another name", 'export const view = (tags: H) => tags.img.attrs({ src: "a.png" });\n', "no-restricted-syntax"],
      ["an img by a computed method key", 'export const view = (h: H) => h["el"]("img").attrs({ src: "a.png" });\n', "no-restricted-syntax"],
      ["an img by a computed key", 'export const view = (h: H) => h["img"].attrs({ src: "a.png" });\n', "no-restricted-syntax"],
    ])("fails %s", (_, source, rule) => {
      expect(errorsOf(source, view)).toEqual([rule]);
    });

    test("passes Image in a view and the img inside Image", () => {
      expect([
        errorsOf('import { Image } from "../ui/image.ts";\nexport const view = (h: H) => Image(h, { src: "a.png", alt: "A" });\n', view),
        errorsOf('export const Image = (h: H) => h.img.attrs({ alt: "A" });\n', "apps/desktop/src/effect/ui/image.ts"),
      ]).toEqual([[], []]);
    });
  });
});
