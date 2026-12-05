import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020";
import { casesSchemaFile, recipeSchemaFile, renderCasesSchema, renderRecipeSchema } from "./schema.ts";

const read = (url: URL) => readFileSync(url, "utf8").replaceAll("\r\n", "\n");
const recipe = JSON.parse(read(new URL("./fixture-recipe.json", import.meta.url)));
const cases = JSON.parse(read(new URL("./fixture-cases.json", import.meta.url)));
const ajv = new Ajv2020({ strict: false, allowUnionTypes: true });
const validateRecipe = ajv.compile(JSON.parse(read(recipeSchemaFile)));
const validateCases = ajv.compile(JSON.parse(read(casesSchemaFile)));

describe("the emitted JSON Schema documents", () => {
  test("recipe.schema.json and cases.schema.json equal the output of bun packages/format/schema.ts", () => {
    expect({ recipe: read(recipeSchemaFile), cases: read(casesSchemaFile) }).toEqual({ recipe: renderRecipeSchema(), cases: renderCasesSchema() });
  });

  test("let an independent reader accept the fixture recipe and its replay cases", () => {
    expect({ recipe: validateRecipe(recipe), cases: validateCases(cases) }).toEqual({ recipe: true, cases: true });
  });

  test("let an independent reader refuse another version, an undeclared member and a malformed brand colour", () => {
    expect([validateRecipe({ ...recipe, version: 2 }), validateRecipe({ ...recipe, extra: true }), validateRecipe({ ...recipe, brandColor: "#abc" })]).toEqual([false, false, false]);
    expect([validateCases({ ...cases, version: 2 }), validateCases({ ...cases, cases: [{ ...cases.cases[0], expect: { result: 1, error: "SignedOut" } }] })]).toEqual([false, false]);
  });

  test("let an independent reader refuse a reply with both json and text, and accept one with either or neither", () => {
    const withReply = (reply: object) => ({ ...cases, cases: [{ ...cases.cases[0], exchanges: [{ ...cases.cases[0].exchanges[0], reply }] }] });
    expect([{ status: 200, json: {}, text: "{}" }, { status: 204 }, { status: 200, json: null }, { status: 200, text: "{}" }].map((reply) => validateCases(withReply(reply)))).toEqual([false, true, true, true]);
  });
});
