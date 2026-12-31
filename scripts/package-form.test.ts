import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { buildPackage, formErrors, sharedSources } from "./package-form.ts";

const folders: string[] = [];

const folder = async (files: Readonly<Record<string, string>>) => {
  const root = await mkdtemp(path.join(tmpdir(), "package-form-test-"));
  folders.push(root);
  await Promise.all(Object.entries(files).map(([file, text]) => Bun.write(path.join(root, file), text)));
  return root;
};

afterAll(() => Promise.all(folders.map((root) => rm(root, { recursive: true, force: true }))));

const manifest = {
  name: "@fixture/clock",
  version: "1.2.3",
  private: true,
  license: "Apache-2.0",
  type: "module",
  scripts: { test: "bun test" },
  exports: { ".": "./index.ts", "./face": "./face/round.ts" },
  dependencies: { "@fixture/hand": "workspace:*", other: "1.0.0" },
  peerDependencies: { effect: "^4.2.0" },
  devDependencies: { effect: "4.2.0" },
};

const repository = {
  "package.json": JSON.stringify(manifest),
  LICENSE: "licence\n",
  NOTICE: "notice\n",
  "README.md": "readme\n",
  "guide.txt": "guide\n",
  ".env": "TOKEN=synthetic\n",
  "index.ts": 'import { round } from "./face/round.ts";\nexport const schemaFile = new URL("./clock.schema.json", import.meta.url);\nexport const clock: string = round;\n',
  "index.test.ts": "export {};\n",
  "clock.schema.json": "{}\n",
  "unused.schema.json": "{}\n",
  "face/round.ts": 'export const round = "round";\n',
  "node_modules/@fixture/hand/package.json": JSON.stringify({ name: "@fixture/hand", version: "4.5.6" }),
};

const options: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, allowImportingTsExtensions: true, noEmit: true, lib: ["lib.esnext.d.ts", "lib.dom.d.ts"], types: [] };

const built = async (changes: Readonly<Record<string, string>> = {}) => {
  const root = await folder({ ...repository, ...changes });
  const stage = await folder({});
  return { stage, failure: await buildPackage(root, stage, options, sharedSources()) };
};

const filesOf = async (stage: string) =>
  (await readdir(stage, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(stage, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();

describe("the published form of a package", () => {
  test("holds the built files, their sources, the documents and the files that a source names, and nothing else", async () => {
    const { stage, failure } = await built();
    expect(failure).toBe("");
    expect(await filesOf(stage)).toEqual([
      "LICENSE",
      "NOTICE",
      "README.md",
      "dist/clock.schema.json",
      ...["dist/face/round", "dist/index"].flatMap((file) => [`${file}.d.ts`, `${file}.d.ts.map`, `${file}.js`, `${file}.js.map`]),
      "package.json",
      "src/face/round.ts",
      "src/index.ts",
    ]);
    expect(await formErrors(stage)).toEqual([]);
  });

  test("names a type and a JavaScript file for each entry, the version of a workspace package and no field of the repository", async () => {
    const { stage } = await built();
    expect(await Bun.file(path.join(stage, "package.json")).json()).toEqual({
      name: "@fixture/clock",
      version: "1.2.3",
      license: "Apache-2.0",
      type: "module",
      files: ["dist", "src"],
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" }, "./face": { types: "./dist/face/round.d.ts", default: "./dist/face/round.js" } },
      dependencies: { "@fixture/hand": "4.5.6", other: "1.0.0" },
      peerDependencies: { effect: "^4.2.0" },
    });
  });

  test("maps a built file in a folder to its source in the package", async () => {
    const { stage } = await built();
    for (const file of ["round.js.map", "round.d.ts.map"]) expect(await Bun.file(path.join(stage, "dist", "face", file)).json()).toMatchObject({ sources: ["../../src/face/round.ts"] });
  });

  test("reports a type error and an entry without a file, and writes nothing", async () => {
    const wrong = await built({ "face/round.ts": "export const round: string = 1;\n" });
    const absent = await built({ "package.json": JSON.stringify({ ...manifest, exports: { ".": "./index.ts", "./hand": "./hand.ts" } }) });
    expect([wrong.failure, absent.failure]).toEqual([expect.stringContaining("face/round.ts(1,14): error TS2322"), expect.stringContaining("error TS6053")]);
    expect([await filesOf(wrong.stage), await filesOf(absent.stage)]).toEqual([[], []]);
  });

  const map = (source: string) => JSON.stringify({ version: 3, sources: [source], mappings: "" });

  test.each<readonly [string, Readonly<Record<string, string>>]>([
    ["src/index.test.ts", { "src/index.test.ts": "" }],
    ["src/fixtures/one.ts", { "src/fixtures/one.ts": "" }],
    ["dist/.env", { "dist/.env": "" }],
    ["notes.txt", { "notes.txt": "" }],
    ["workspace:*", { "package.json": JSON.stringify({ dependencies: { other: "workspace:*" } }) }],
    ["dist/index.js.map", { "dist/index.js.map": map("/home/person/clock/index.ts") }],
    ["dist/index.js.map", { "dist/index.js.map": map("../../elsewhere/index.ts") }],
    ["dist/index.js.map", { "dist/index.js.map": map("../src/absent.ts") }],
  ])("is refused with %s", async (named, changes) => {
    const { stage } = await built();
    for (const [file, text] of Object.entries(changes)) await Bun.write(path.join(stage, file), text);
    expect(await formErrors(stage)).toEqual([expect.stringContaining(named)]);
  });

  test.each([
    ["Bun.version", "export const clock = () => Bun.version;", "dist/index.js uses Bun, which Node does not have"],
    ["await", "export const clock = await Promise.resolve(1);", "dist/index.js has a top-level await, so require() fails"],
    ["for await", "for await (const hour of []) void hour;", "dist/index.js has a top-level await, so require() fails"],
    ["await using", "await using clock = null;", "dist/index.js has a top-level await, so require() fails"],
  ])("is refused with %s in a built file", async (_name, code, error) => {
    const { stage } = await built();
    await Bun.write(path.join(stage, "dist", "index.js"), code);
    expect(await formErrors(stage)).toEqual([error]);
  });

  test("may wait inside a function", async () => {
    const { stage } = await built();
    await Bun.write(path.join(stage, "dist", "index.js"), "export const clock = async () => { for await (const hour of []) await hour; };\nexport class Hand { async turn() { await clock(); } }\n");
    expect(await formErrors(stage)).toEqual([]);
  });

  test.each([
    ["LICENSE", "LICENSE is missing"],
    ["dist/clock.schema.json", "dist/index.js names dist/clock.schema.json, which the package leaves out"],
  ])("is refused without %s", async (file, error) => {
    const { stage } = await built();
    await rm(path.join(stage, file));
    expect(await formErrors(stage)).toEqual([error]);
  });
});
