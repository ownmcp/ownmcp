import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { version } from "../../apps/engine/src/version.ts";
import { bundledPackages, npmPart, type Part, refused } from "./licence-parts.ts";
import { copyProblems, libraries, type Pins, sourceCopies } from "./licence-source-copies.ts";
import { absentProblems, cratesNamedIn, engineProblems, lgplProblems, parse, partProblems, render, vendoredProblems } from "./licences.ts";

const pins: Pins = { bun: "1.4.5", commit: "a".repeat(40), webkit: "b".repeat(40), tinycc: "c".repeat(40) };

const part = (name: string, changes: Partial<Part> = {}): Part => ({ name, version: "1.0.0", licence: "MIT", source: "https://example.com/source", texts: [`MIT License\n\nCopyright (c) ${name}`], ...changes });

const libraryGpl = "GNU LIBRARY GENERAL PUBLIC LICENSE\n\t\t       Version 2, June 1991";
const lesserGpl = "GNU LESSER GENERAL PUBLIC LICENSE\n\t\t       Version 2.1, February 1999";

const parts = [
  part("effect"),
  part("serde", { licence: "MIT OR Apache-2.0", texts: ["Apache License", "MIT License\n\nCopyright (c) effect"] }),
  part("JavaScriptCore, WTF and bmalloc of WebKit", { version: pins.webkit, licence: "LGPL-2.0-or-later", texts: [libraryGpl], within: "Bun" }),
  part("TinyCC", { version: pins.tinycc, licence: "LGPL-2.1-or-later", texts: [lesserGpl], within: "Bun" }),
];

const inPackage = [
  { name: "effect", version: "1.0.0" },
  { name: "serde", version: "1.0.0" },
];

const withFiles = (files: Readonly<Record<string, string>>, body: (directory: string) => void) => {
  const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-licences-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
      writeFileSync(path.join(directory, name), text);
    }
    body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

describe("licences.txt", () => {
  const text = render("linux-x86_64", pins, parts);

  test("gives a reader each part with its licence, its source and its texts", () => {
    expect(parse(text).toSorted((left, right) => left.name.localeCompare(right.name))).toEqual(parts.toSorted((left, right) => left.name.localeCompare(right.name)));
    expect(parse(text.replaceAll("\n", "\r\n"))).toEqual(parse(text));
  });

  test("starts with the release and names the libraries under the LGPL with the numbers of their texts", () => {
    const [heading, , webkit, tinycc] = text.split("\n");
    const numberOf = (wanted: string) => text.split(`\n${wanted}`)[0]?.match(/Text (\d+) =+$/u)?.[1];
    expect(heading).toBe(`Licences of the software of others in OwnMCP ${version} for linux-x86_64`);
    expect(webkit).toContain(`GNU Library General Public License, version 2, covers these libraries and their use (text ${numberOf(libraryGpl)})`);
    expect(tinycc).toContain(`GNU Lesser General Public License, version 2.1, covers this library and its use (text ${numberOf(lesserGpl)})`);
  });

  test("prints a text that two parts share once", () => {
    expect(text.split("Copyright (c) effect")).toHaveLength(2);
  });
});

describe("the check", () => {
  const checked = (installed: readonly Part[]) => partProblems(parse(render("linux-x86_64", pins, installed)));

  test("passes parts with texts and allowed licences", () => {
    expect(checked(parts)).toEqual([]);
  });

  test.each([
    ["no text", []],
    ["a blank text", [" \n"]],
  ])("names a part with %s", (_, texts) => {
    expect(checked([...parts, part("silent", { texts })])).toEqual(["silent 1.0.0 has no licence text."]);
  });

  test("names a part whose licence is not on the list", () => {
    expect(checked([...parts, part("strict", { licence: "GPL-3.0-only" })])).toEqual(["strict 1.0.0 is under GPL-3.0-only, which is not on the list of allowed licences."]);
    expect(checked([...parts, part("silent", { licence: "UNLICENSED" })])).toEqual(["silent 1.0.0 is under UNLICENSED, which is not on the list of allowed licences."]);
  });

  test("names a line that is no part", () => {
    const broken = render("linux-x86_64", pins, parts).replace("| MIT |", "| MIT");
    expect(partProblems(parse(broken))).toEqual([expect.stringMatching(/^effect 1\.0\.0 .* has no licence text\.$/u), expect.stringContaining("is under no licence")]);
  });

  test("names a crate or an npm package that the package holds and the file does not list", () => {
    expect(absentProblems(parse(render("linux-x86_64", pins, parts)), [...inPackage, { name: "new-crate", version: "0.1.0" }, { name: "effect", version: "1.0.1" }])).toEqual([
      "new-crate 0.1.0 is in the package, and licences.txt does not list it.",
      "effect 1.0.1 is in the package, and licences.txt does not list it.",
    ]);
  });

  test("reads the crates that a built program names on each system", () => {
    const binary = "\0/home/me/.cargo/registry/src/index.crates.io-1949cf8c/tao-macros-0.1.3/src/lib.rs\0C:\\Users\\me\\.cargo\\registry\\src\\index.crates.io-1949cf8c\\toml_edit-0.25.20+spec-1.1.0\\src\\de.rs\0/rustc/library/core";
    expect(cratesNamedIn(binary)).toEqual([
      { name: "tao-macros", version: "0.1.3" },
      { name: "toml_edit", version: "0.25.20+spec-1.1.0" },
    ]);
  });

  test("counts no part of Bun as a part of the shell", () => {
    expect(absentProblems(parts, [{ name: "TinyCC", version: pins.tinycc }])).toHaveLength(1);
  });

  test("names a library under the LGPL whose part or licence text is missing", () => {
    expect(lgplProblems(parts)).toEqual([]);
    expect(lgplProblems(parts.filter(({ name }) => name !== "TinyCC"))).toEqual(["TinyCC is part of the engine, and licences.txt lacks the text of its LGPL."]);
    expect(lgplProblems(parts.map((found) => (found.name.startsWith("JavaScriptCore") ? { ...found, texts: ["MIT License"] } : found)))).toEqual([expect.stringContaining("JavaScriptCore")]);
  });

  test("names an engine with another Bun, WebKit or TinyCC", () => {
    const versions = { bun: pins.bun, webkit: pins.webkit, tinycc: pins.tinycc };
    expect(engineProblems(pins, versions)).toEqual([]);
    expect(engineProblems(pins, { ...versions, bun: "1.4.6" })).toEqual([expect.stringContaining("The engine holds bun 1.4.6, and the licence texts are those of 1.4.5.")]);
    expect(engineProblems(pins, { ...versions, webkit: "d".repeat(40) })).toEqual([expect.stringContaining(`The engine holds webkit ${"d".repeat(40)}`)]);
    expect(engineProblems(pins, { bun: pins.bun, webkit: pins.webkit })).toEqual([expect.stringContaining("The engine holds tinycc without a version")]);
  });

  test("names a vendored source, a font and a logo without an entry, and an entry without a part", () => {
    const files = ["packages/sqlcipher/vendor/libtomcrypt/src/hashes/sha1.c", "packages/sqlcipher/LICENSE", "packages/core/index.ts"];
    expect(vendoredProblems(files, [{ name: "LibTomCrypt" }])).toEqual([]);
    expect(vendoredProblems(files, [])).toEqual(["LibTomCrypt is in the repository, and licences.txt has no part with this name."]);
    expect(vendoredProblems([...files, "packages/core/vendor/tiny/tiny.c", "packages/actions/logos/gemini.svg", "apps/desktop/src/other.woff2", "packages/views/COPYING"], [{ name: "LibTomCrypt" }])).toEqual([
      "packages/core/vendor/tiny/tiny.c comes from others, and no part of licences.txt covers it.",
      "packages/actions/logos/gemini.svg comes from others, and no part of licences.txt covers it.",
      "apps/desktop/src/other.woff2 comes from others, and no part of licences.txt covers it.",
      "packages/views/COPYING comes from others, and no part of licences.txt covers it.",
    ]);
  });
});

describe("a licence expression", () => {
  test.each([
    ["MIT", []],
    ["MIT OR GPL-3.0-only", []],
    ["MIT/Apache-2.0", []],
    ["(MIT OR GPL-3.0-only) AND Unicode-3.0", []],
    ["Apache-2.0 WITH LLVM-exception", []],
    ["MIT AND GPL-3.0-only", ["GPL-3.0-only"]],
    ["GPL-2.0-only OR GPL-3.0-only AND MIT", ["GPL-2.0-only", "GPL-3.0-only"]],
    ["GPL-2.0-only WITH Classpath-exception-2.0", ["GPL-2.0-only WITH Classpath-exception-2.0"]],
    ["MIT OR", ["MIT OR"]],
    ["(MIT", ["(MIT"]],
    ["", ["no licence"]],
  ])("%p leaves %p outside the list", (expression, expected) => {
    expect(refused(expression)).toEqual(expected);
  });
});

describe("the inputs of a bundler", () => {
  const manifest = (name: string) => JSON.stringify({ name, version: "2.0.0", license: "MIT" });

  test("lead to each package they come from, through scripts, style imports and the tool that adds code", () => {
    withFiles(
      {
        "node_modules/@scope/lib/package.json": manifest("@scope/lib"),
        "node_modules/@scope/lib/LICENSE": "MIT License\n\nCopyright (c) lib\n",
        "node_modules/styles/package.json": manifest("styles"),
        "node_modules/vite/package.json": manifest("vite"),
        "src/own.ts": "",
        "src/app.css": '@import "./deep.css";',
        "src/deep.css": '@import "styles";',
      },
      (directory) => {
        const found = bundledPackages(["src/own.ts", "src/app.css", "node_modules/@scope/lib/dist/index.js?used", "\0vite/preload-helper.js"], directory);
        expect(found.map((from) => npmPart(from).name)).toEqual(["@scope/lib", "styles", "vite"]);
        expect(npmPart(path.join(directory, "node_modules", "@scope", "lib")).texts).toEqual(["MIT License\n\nCopyright (c) lib"]);
        expect(partProblems([npmPart(path.join(directory, "node_modules", "styles"))])).toEqual(["styles 2.0.0 has no licence text."]);
      },
    );
  });
});

describe("the copies of the sources under the LGPL", () => {
  const tags = new Map<string, string>([
    [libraries.webkit.copy, pins.webkit],
    [libraries.tinycc.copy, pins.tinycc],
    [libraries.commit.copy, pins.commit],
  ]);
  const commitOf = (found: ReadonlyMap<string, string>) => async (repository: string, tag: string) => (tag === "bun-v1.4.5" ? found.get(repository) : undefined);

  test("pass with a tag for this Bun at each commit it is built from", async () => {
    expect(await copyProblems(pins, commitOf(tags))).toEqual([]);
  });

  test.each(Object.values(libraries).map(({ copy }) => [copy] as const))("name a missing and a moved tag of %s", async (copy) => {
    const rest = new Map([...tags].filter(([repository]) => repository !== copy));
    expect(await copyProblems(pins, commitOf(rest))).toEqual([expect.stringContaining(`The tag bun-v1.4.5 of ${copy} is missing`)]);
    expect(await copyProblems(pins, commitOf(new Map([...tags, [copy, "e".repeat(40)]])))).toEqual([expect.stringContaining(`The tag bun-v1.4.5 of ${copy} is ${"e".repeat(40)}`)]);
  });

  test("name all three tags for another Bun", async () => {
    expect(await copyProblems({ ...pins, bun: "1.4.6" }, commitOf(tags))).toHaveLength(3);
  });

  test("link each copy at the tag", () => {
    for (const { copy } of Object.values(libraries)) expect(sourceCopies(pins)).toContain(`${copy}/tree/bun-v1.4.5`);
  });
});
