import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { compileRecipe } from "@ownmcp/core/recipe";
import { validateRecipe } from "@ownmcp/format/document";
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

  test("stay off with the reason when the template is outside the grammar, shows an unbound field or loads a style sheet", () => {
    const refusals = [{ html: '<p data-bind="title"></p>', bindings: title }, { html: "<p>{{ author }}</p>", bindings: title }, { html: "<p>{{ title }}</p>", css: "@import 'https://example.com/a.css';", bindings: title }].map(viewed);
    expect(refusals).toEqual(["attribute", "unbound-field", "css-remote"].map((reason) => ({ names: [], refused: [{ entity: "conversation", reason }] })));
  });
});
