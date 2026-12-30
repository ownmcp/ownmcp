import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { compileRecipe } from "@ownmcp.dev/core/recipe";
import { validateRecipe } from "@ownmcp.dev/format/document";
import { readLimit } from "@ownmcp.dev/views/view";
import { Result } from "effect";
import { viewsOf, withView } from "./views.ts";

const document = JSON.parse(readFileSync(path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "recipe", "recipe.json"), "utf8"));

const recipeWith = (view: object) => Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify({ ...document, views: { conversation: view } }))));

const viewed = (view: object) => {
  const recipe = recipeWith(view);
  const { definitions } = Result.getOrThrow(compileRecipe(recipe, { account: "", device: "", generation: 0, subject: undefined }));
  return { names: definitions.map(withView(recipe)).flatMap(({ name, view }) => (view === undefined ? [] : [name])), refused: viewsOf(recipe).refused };
};

const title = { title: "#/title" };

describe("the views of a recipe", () => {
  test("go to the tools that return one conversation, and to no list and no write", () => {
    expect(viewed({ html: "<p>{{ title }}</p>", bindings: title })).toEqual({ names: ["get_conversation", "read_conversation"], refused: [] });
  });

  test("stay off a write also when it has the name of a read that has one", () => {
    const recipe = recipeWith({ html: "<p>{{ title }}</p>", bindings: title });
    const { definitions } = Result.getOrThrow(compileRecipe(recipe, { account: "", device: "", generation: 0, subject: undefined }));
    const write = definitions.find(({ name }) => name === "send_message");
    if (write === undefined || write.annotations.readOnlyHint) throw new Error("The recipe has no write.");
    expect(withView(recipe)({ ...write, name: "get_conversation" }).view).toBeUndefined();
  });

  test("stay off with the reason when two fields select the same part of the result, or the page is over the limit of one read", () => {
    const refusals = [{ html: "<p>{{ title }}{{ again }}</p>", bindings: { ...title, again: "#/title" } }, { html: `<p>${"{{ title }}".repeat(readLimit / 40)}</p>`, bindings: title }].map(viewed);
    expect(refusals).toEqual(["overlapping-binding", "size"].map((reason) => ({ names: [], refused: [{ entity: "conversation", reason }] })));
  });
});
