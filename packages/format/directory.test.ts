import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ByteSize, Effect, FileSystem, Layer, Option, Path } from "effect";
import { checkDirectory } from "./directory.ts";

type Files = { readonly [name: string]: string };

const recipe = readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8");
const cases = readFileSync(new URL("../../fixtures/site/recipe/cases.json", import.meta.url), "utf8");
const caseCount = (JSON.parse(cases) as { cases: ReadonlyArray<unknown> }).cases.length;
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z"/></svg>\n';
const complete: Files = { "recipe.json": recipe, "icon.svg": icon, "cases.json": cases, "README.md": "# Fixture site\n" };

const edited = (text: string, edit: (document: { [name: string]: unknown }) => void) => {
  const document = JSON.parse(text) as { [name: string]: unknown };
  edit(document);
  return JSON.stringify(document);
};

const entry = (type: FileSystem.File.Type, size: number): FileSystem.File.Info => ({
  type,
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 0n,
  ino: Option.none(),
  mode: 0o644,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(size),
  blksize: Option.none(),
  blocks: Option.none(),
});

const checked = (files: Files, directories: ReadonlyArray<string> = [], links: ReadonlyArray<string> = []) => {
  const opened: string[] = [];
  const nameOf = (path: string) => path.slice("/recipe/".length);
  const bytesOf = (path: string) => new TextEncoder().encode(files[nameOf(path)] ?? "");
  return Effect.runPromise(
    checkDirectory("/recipe").pipe(
      Effect.provide(
        Layer.merge(
          FileSystem.layerNoop({
            readDirectory: () => Effect.succeed([...Object.keys(files), ...directories]),
            stat: (path) => Effect.succeed(entry(directories.includes(nameOf(path)) ? "Directory" : "File", bytesOf(path).length)),
            readLink: (path) => (links.includes(nameOf(path)) ? Effect.succeed("/elsewhere") : FileSystem.makeNoop({}).readLink(path)),
            readFile: (path) => {
              opened.push(nameOf(path));
              return Effect.succeed(bytesOf(path));
            },
          }),
          Path.layer,
        ),
      ),
      Effect.map((result) => ({ ...result, opened })),
    ),
  );
};

const refusalsOf = async (files: Files) => (await checked(files)).refusals.map(({ file, pointer }) => ({ file, pointer }));

describe("checkDirectory", () => {
  test("accepts a recipe directory with its required and optional files", async () => {
    const result = await checked(complete);
    expect({ refusals: result.refusals, recipe: result.recipe?.document.id, cases: result.cases?.cases.length }).toEqual({ refusals: [], recipe: "fixture-site", cases: 44 });
    const { "cases.json": _cases, "README.md": _readme, ...required } = complete;
    expect(await refusalsOf(required)).toEqual([]);
  });

  test("refuses a missing file and names it", async () => {
    for (const missing of ["recipe.json", "icon.svg"]) {
      const files = Object.fromEntries(Object.entries(complete).filter(([name]) => name !== missing));
      expect({ missing, refusals: await refusalsOf(files) }).toEqual({ missing, refusals: [{ file: missing, pointer: "" }] });
    }
  });

  test("refuses an extra file and a file of another kind", async () => {
    expect(await refusalsOf({ ...complete, "notes.txt": "", ".DS_Store": "" })).toEqual([
      { file: ".DS_Store", pointer: "" },
      { file: "notes.txt", pointer: "" },
    ]);
    const other = (await checked({ ...complete, "app.json": "{}" })).refusals;
    expect(other.map(({ file, reason }) => ({ file, otherKind: reason.includes("another kind") }))).toEqual([{ file: "app.json", otherKind: true }]);
  });

  test("refuses a directory at the name of an allowed file, once", async () => {
    const refused = async (files: Files, directory: string) => (await checked(files, [directory])).refusals.map(({ file, reason }) => ({ file, regular: reason.includes("regular file") }));
    expect(await refused(complete, "README.md")).toEqual([{ file: "README.md", regular: true }]);
    const { "recipe.json": _recipe, ...withoutRecipe } = complete;
    expect(await refused(withoutRecipe, "recipe.json")).toEqual([{ file: "recipe.json", regular: true }]);
  });

  test("accepts each file at its limit and refuses one byte more, once and without opening the file", async () => {
    const limits = { "icon.svg": 8192, "recipe.json": 1_000_000, "cases.json": 4_000_000, "README.md": 64_000 };
    const readByName = Object.keys(limits).filter((name) => name !== "README.md");
    const filled = (extra: number) => Object.fromEntries(Object.entries(limits).map(([name, limit]) => [name, (complete[name] ?? "").padEnd(limit + extra)]));
    const outcome = async (files: Files) => {
      const { refusals, opened } = await checked(files);
      return { refusals: refusals.map(({ file, reason }) => ({ file, reason })), opened };
    };
    expect(await outcome(filled(0))).toEqual({ refusals: [], opened: readByName });
    for (const [name, limit] of Object.entries(limits)) {
      expect(await outcome({ ...complete, [name]: filled(1)[name] ?? "" })).toEqual({
        refusals: [{ file: name, reason: `the file has ${limit + 1} bytes, above the limit of ${limit} bytes` }],
        opened: readByName.filter((other) => other !== name),
      });
    }
  });

  test("refuses a symbolic link once and without opening it", async () => {
    const { refusals, opened } = await checked(complete, [], ["cases.json"]);
    expect({ refusals: refusals.map(({ file, reason }) => ({ file, reason })), opened }).toEqual({
      refusals: [{ file: "cases.json", reason: "a recipe directory holds this name as a regular file" }],
      opened: ["icon.svg", "recipe.json"],
    });
  });

  test("refuses another kind and an unsupported format version by their fields", async () => {
    expect(await refusalsOf({ ...complete, "recipe.json": edited(recipe, (document) => void (document.format = "ownmcp.app")) })).toEqual([{ file: "recipe.json", pointer: "/format" }]);
    expect(await refusalsOf({ ...complete, "recipe.json": edited(recipe, (document) => void (document.version = 2)) })).toEqual([{ file: "recipe.json", pointer: "/version" }]);
    expect(await refusalsOf({ ...complete, "cases.json": edited(cases, (document) => void (document.version = 2)) })).toEqual([{ file: "cases.json", pointer: "/version" }]);
  });

  test("refuses a reply with both json and text by its members", async () => {
    const both = edited(cases, (document) => {
      const [first] = ((document.cases as Array<{ [name: string]: unknown }>)[3]?.["exchanges"] ?? []) as Array<{ reply: { [name: string]: unknown } }>;
      if (first !== undefined) first.reply.text = "{}";
    });
    const pointers = new Set((await refusalsOf({ ...complete, "cases.json": both })).map(({ pointer }) => pointer));
    expect([...pointers].toSorted()).toEqual(["/cases/3/exchanges/0/reply/json", "/cases/3/exchanges/0/reply/text"]);
  });

  test("refuses a case of an undeclared tool and a repeated case id", async () => {
    const repeated = edited(cases, (document) => {
      const list = document.cases as Array<{ [name: string]: unknown }>;
      list.push({ ...list[0], tool: "unknown_tool" }, { ...list[0] });
    });
    expect(await refusalsOf({ ...complete, "cases.json": repeated })).toEqual([
      { file: "cases.json", pointer: `/cases/${caseCount}/tool` },
      { file: "cases.json", pointer: `/cases/${caseCount + 1}/id` },
    ]);
  });

  test("refuses an input-dependent field without two cases of distinct inputs that expect different values of it", async () => {
    const declared = (tool: string, field: string) =>
      edited(recipe, (document) => void ((document.tools as { [name: string]: { [name: string]: unknown } })[tool] = { ...(document.tools as { [name: string]: { [name: string]: unknown } })[tool], inputDependent: [field] }));
    const dependent = { ...complete, "recipe.json": declared("read_conversation", "title") };
    const caseNamed = (document: { [name: string]: unknown }, id: string) => (document.cases as Array<{ [name: string]: unknown }>).find((replayCase) => replayCase["id"] === id) ?? {};
    const resultOf = (document: { [name: string]: unknown }, id: string) => (caseNamed(document, id)["expect"] as { result: { [name: string]: unknown } }).result;
    const sameTitle = edited(cases, (document) => void (caseNamed(document, "lee").expect = { result: { ...resultOf(document, "lee"), title: resultOf(document, "pat")["title"] } }));
    const sameInput = edited(cases, (document) => void (caseNamed(document, "lee").input = { with: "pat" }));
    const evidence = { file: "cases.json", pointer: "/cases" };
    expect([await refusalsOf(dependent), await refusalsOf({ ...dependent, "cases.json": sameTitle }), await refusalsOf({ ...dependent, "cases.json": sameInput })]).toEqual([[], [evidence], [evidence]]);
    const witness = (first: unknown, second: unknown) =>
      edited(cases, (document) => {
        const signedIn = caseNamed(document, "signed-in");
        const other = structuredClone(signedIn);
        signedIn.input = first;
        Object.assign(other, { id: "other", input: second, expect: { result: { id: "you" } } });
        (other.exchanges as Array<{ reply: { [name: string]: unknown } }>).forEach((exchange) => void (exchange.reply = { status: 200, json: { account: { id: "you" } } }));
        (document.cases as Array<unknown>).push(other);
      });
    const byId = { ...complete, "recipe.json": declared("whoami", "id") };
    expect([await refusalsOf({ ...byId, "cases.json": witness([], 42) }), await refusalsOf({ ...byId, "cases.json": witness({ a: 1 }, { b: 1 }) })]).toEqual([[evidence], [evidence]]);
    expect(await refusalsOf({ ...complete, "recipe.json": declared("read_conversation", "subject") })).toEqual([{ file: "recipe.json", pointer: "/tools/read_conversation/inputDependent/0" }]);
    const listed = (await checked({ ...complete, "recipe.json": declared("list_conversations", "items") })).refusals;
    expect(listed.map(({ pointer, reason }) => ({ pointer, kind: reason.includes("single or lookupThenRead") }))).toEqual([{ pointer: "/tools/list_conversations/inputDependent/0", kind: true }]);
  });

  test("refuses a logo outside the one-colour form by its file and issue", async () => {
    const result = await checked({ ...complete, "icon.svg": icon.replace("<path", '<path fill="red"') });
    expect(result.refusals.map(({ file, field }) => ({ file, field }))).toEqual([{ file: "icon.svg", field: "attribute" }]);
  });

  test("refuses a directory that cannot be read", async () => {
    const result = await Effect.runPromise(checkDirectory("/missing").pipe(Effect.provide(Layer.merge(FileSystem.layerNoop({}), Path.layer))));
    expect(result.refusals.map(({ file }) => file)).toEqual(["/missing"]);
  });
});
