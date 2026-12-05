import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, FileSystem, Layer, Path } from "effect";
import { checkDirectory } from "./directory.ts";

type Files = { readonly [name: string]: string };

const recipe = readFileSync(new URL("./fixture-recipe.json", import.meta.url), "utf8");
const cases = readFileSync(new URL("./fixture-cases.json", import.meta.url), "utf8");
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z"/></svg>\n';
const complete: Files = { "recipe.json": recipe, "icon.svg": icon, "cases.json": cases, "README.md": "# Fixture site\n" };

const edited = (text: string, edit: (document: { [name: string]: unknown }) => void) => {
  const document = JSON.parse(text) as { [name: string]: unknown };
  edit(document);
  return JSON.stringify(document);
};

const checked = (files: Files) =>
  Effect.runPromise(
    checkDirectory("/recipe").pipe(
      Effect.provide(
        Layer.merge(
          FileSystem.layerNoop({
            readDirectory: () => Effect.succeed(Object.keys(files)),
            readFile: (path) => Effect.succeed(new TextEncoder().encode(files[path.slice("/recipe/".length)] ?? "")),
          }),
          Path.layer,
        ),
      ),
    ),
  );

const refusalsOf = async (files: Files) => (await checked(files)).refusals.map(({ file, pointer }) => ({ file, pointer }));

describe("checkDirectory", () => {
  test("accepts a recipe directory with its required and optional files", async () => {
    const result = await checked(complete);
    expect({ refusals: result.refusals, recipe: result.recipe?.document.id, cases: result.cases?.cases.length }).toEqual({ refusals: [], recipe: "fixture-site", cases: 9 });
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

  test("refuses another kind and an unsupported format version by their fields", async () => {
    expect(await refusalsOf({ ...complete, "recipe.json": edited(recipe, (document) => void (document.format = "ownmcp.app")) })).toEqual([{ file: "recipe.json", pointer: "/format" }]);
    expect(await refusalsOf({ ...complete, "recipe.json": edited(recipe, (document) => void (document.version = 2)) })).toEqual([{ file: "recipe.json", pointer: "/version" }]);
    expect(await refusalsOf({ ...complete, "cases.json": edited(cases, (document) => void (document.version = 2)) })).toEqual([{ file: "cases.json", pointer: "/version" }]);
  });

  test("refuses a case of an undeclared tool, a repeated case id and a reply with both json and text", async () => {
    const repeated = edited(cases, (document) => {
      const list = document.cases as Array<{ [name: string]: unknown }>;
      list.push({ ...list[0], tool: "unknown_tool" }, { ...list[0] });
      const [first] = (list[3]?.["exchanges"] ?? []) as Array<{ reply: { [name: string]: unknown } }>;
      if (first !== undefined) first.reply.text = "{}";
    });
    expect(await refusalsOf({ ...complete, "cases.json": repeated })).toEqual([
      { file: "cases.json", pointer: "/cases/3/exchanges/0/reply" },
      { file: "cases.json", pointer: "/cases/9/tool" },
      { file: "cases.json", pointer: "/cases/10/id" },
    ]);
  });

  test("refuses an input-dependent field without two cases of distinct inputs that expect different values of it", async () => {
    const declared = (tool: string, field: string) =>
      edited(recipe, (document) => void ((document.tools as { [name: string]: { [name: string]: unknown } })[tool] = { ...(document.tools as { [name: string]: { [name: string]: unknown } })[tool], inputDependent: [field] }));
    const dependent = { ...complete, "recipe.json": declared("read_conversation", "title") };
    const caseNamed = (document: { [name: string]: unknown }, id: string) => (document.cases as Array<{ [name: string]: unknown }>).find((replayCase) => replayCase["id"] === id) ?? {};
    const sameTitle = edited(cases, (document) => void (caseNamed(document, "bob").expect = { result: { id: "c2", title: "Ada" } }));
    const sameInput = edited(cases, (document) => void (caseNamed(document, "bob").input = { with: "ada" }));
    const evidence = { file: "cases.json", pointer: "/cases" };
    expect([await refusalsOf(dependent), await refusalsOf({ ...dependent, "cases.json": sameTitle }), await refusalsOf({ ...dependent, "cases.json": sameInput })]).toEqual([[], [evidence], [evidence]]);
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
