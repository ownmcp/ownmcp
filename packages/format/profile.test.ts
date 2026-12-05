import { describe, expect, test } from "bun:test";
import { JsonSchema, Result, SchemaRepresentation } from "effect";
import { canonical, checkProfile, documentSizeLimit, importAuthorSchema, type Importers } from "./profile.ts";
import type { Json } from "./source.ts";

const refusalsOf = (document: Json, role: "call" | "output" | "value" = "value") => checkProfile("tools.send.input", role, document).map(({ field, pointer }) => ({ field, pointer }));

const counting = () => {
  const calls = { draft: 0, document: 0 };
  const importers: Importers = {
    fromSchemaDraft2020_12: (schema) => (calls.draft++, JsonSchema.fromSchemaDraft2020_12(schema)),
    fromJsonSchemaDocument: (document, options) => (calls.document++, SchemaRepresentation.fromJsonSchemaDocument(document, options)),
  };
  return { calls, importers };
};

const sized = (bytes: number) => {
  const base = { type: "object", properties: { text: { type: "string", description: "" } } };
  const padding = bytes - new TextEncoder().encode(JSON.stringify(base)).length;
  return { type: "object", properties: { text: { type: "string", description: "x".repeat(padding) } } };
};

describe("checkProfile", () => {
  test("passes a plain string, an object without required members and a typed dictionary", () => {
    expect(refusalsOf({ type: "string" })).toEqual([]);
    expect(refusalsOf({ type: "object", properties: { a: { type: "integer" } } }, "call")).toEqual([]);
    expect(refusalsOf({ type: "object", additionalProperties: { type: ["number", "null"] } })).toEqual([]);
  });

  test("refuses each unsupported form with the declaration, the field and the escaped pointer", () => {
    const document = {
      $schema: "https://json-schema.org/draft/2019-09/schema",
      type: "object",
      $comment: "ignored by importers",
      properties: {
        "a/b": { $ref: "https://example.com/schema.json" },
        code: { type: "string", pattern: "^[a-z]+$" },
        size: { type: "integer", maximun: 3 },
        "type~kind": { type: "object", default: { type: "not-a-type", pattern: "*" }, properties: { minimum: { type: "string" } } },
      },
      $defs: { Loop: { $ref: "#/$defs/Back" }, Back: { type: "array", items: { $ref: "#/$defs/Loop" } } },
    };
    const refusals = checkProfile("tools.send.input", "call", document);
    expect(refusals.map(({ declaration }) => declaration)).toEqual(Array(refusals.length).fill("tools.send.input"));
    expect(refusals.map(({ field, pointer }) => ({ field, pointer }))).toEqual([
      { field: "$comment", pointer: "/$comment" },
      { field: "$schema", pointer: "/$schema" },
      { field: "$ref", pointer: "/properties/a~1b/$ref" },
      { field: "pattern", pointer: "/properties/code/pattern" },
      { field: "maximun", pointer: "/properties/size/maximun" },
      { field: "$ref", pointer: "/$defs/Back/items/$ref" },
    ]);
  });

  test("refuses a reference with an assertion beside it and a nested resource identifier", () => {
    expect(refusalsOf({ type: "object", properties: { a: { $ref: "#/$defs/A", minLength: 1, description: "kept" } }, $defs: { A: { type: "string", $id: "x" } } })).toEqual([
      { field: "minLength", pointer: "/properties/a/minLength" },
      { field: "$id", pointer: "/$defs/A/$id" },
    ]);
  });

  test("refuses $defs below the root and an unresolved reference", () => {
    expect(refusalsOf({ type: "object", properties: { a: { type: "string", $defs: {} }, b: { $ref: "#/$defs/Missing" } } })).toEqual([
      { field: "$defs", pointer: "/properties/a/$defs" },
      { field: "$ref", pointer: "/properties/b/$ref" },
    ]);
  });

  test("refuses a reference at the root and a percent-encoded reference", () => {
    expect(refusalsOf({ $ref: "#/$defs/Text", $defs: { Text: { type: "string" } } }, "call")).toEqual([{ field: "$ref", pointer: "/$ref" }]);
    expect(refusalsOf({ type: "object", properties: { a: { $ref: "#/$defs/A%25B" } }, $defs: { "A%25B": { type: "string" }, "A%B": { type: "string" } } })).toEqual([{ field: "$ref", pointer: "/properties/a/$ref" }]);
    for (const name of ["a b", "a#b"]) expect(refusalsOf({ type: "object", properties: { x: { $ref: `#/$defs/${name}` } }, $defs: { [name]: { type: "string" } } })).toEqual([{ field: "$ref", pointer: "/properties/x/$ref" }]);
    expect(refusalsOf({ type: "object", properties: { x: { $ref: "#/$defs/a~1b:c@d" } }, $defs: { "a/b:c@d": { type: "string" } } })).toEqual([]);
  });

  test("checks annotation shapes beside a reference", () => {
    expect(refusalsOf({ type: "object", properties: { x: { $ref: "#/$defs/A", title: 17, examples: "not an array" }, y: { $ref: "#/$defs/A", title: "ok", examples: [1] } }, $defs: { A: { type: "string" } } })).toEqual([
      { field: "title", pointer: "/properties/x/title" },
      { field: "examples", pointer: "/properties/x/examples" },
    ]);
  });

  test("requires an object at the call root and one type per position", () => {
    expect(refusalsOf({ type: "string" }, "call")).toEqual([{ field: "type", pointer: "/type" }]);
    expect(refusalsOf({ type: ["object", "null"] })).toEqual([{ field: "type", pointer: "/type" }]);
    expect(refusalsOf({ type: "object", properties: { a: {} } })).toEqual([{ field: "type", pointer: "/properties/a/type" }]);
  });

  test("fails an array without items and an object with an undeclared required name", () => {
    expect(refusalsOf({ type: "array" })).toEqual([{ field: "items", pointer: "/items" }]);
    expect(refusalsOf({ type: "object", properties: { a: { type: "string" } }, required: ["a", "b"] })).toEqual([{ field: "required", pointer: "/required/1" }]);
  });

  test("allows a schema-valued catchall only in a pure dictionary", () => {
    expect(refusalsOf({ type: "object", properties: { a: { type: "string" } }, additionalProperties: { type: "string" } })).toEqual([{ field: "additionalProperties", pointer: "/additionalProperties" }]);
    expect(refusalsOf({ type: "object", properties: { a: { type: "string" } }, additionalProperties: {} })).toEqual([]);
  });

  test("checks integer bounds against the safe range and an empty intersection of const, enum and type", () => {
    expect(refusalsOf({ type: "integer", minimum: -9007199254740991, maximum: 9007199254740991 })).toEqual([]);
    expect(refusalsOf({ type: "integer", maximum: 9007199254740992 })).toEqual([{ field: "maximum", pointer: "/maximum" }]);
    expect(refusalsOf({ type: "string", enum: ["ab", "abc"], const: "abc", maxLength: 3 })).toEqual([]);
    expect(refusalsOf({ type: "string", enum: ["ab"], const: "abc" })).toEqual([{ field: "const", pointer: "/const" }]);
    expect(refusalsOf({ type: "integer", enum: [1.5, 20], maximum: 10 })).toEqual([{ field: "enum", pointer: "/enum" }]);
    expect(refusalsOf({ type: ["integer", "null"], enum: [null] })).toEqual([]);
  });

  test("counts string bounds in code points when it checks const", () => {
    expect(refusalsOf({ type: "string", maxLength: 1, const: "\u{1f600}" })).toEqual([]);
  });
});

describe("importAuthorSchema", () => {
  test("a schema at the size limit reaches both importers and passes", () => {
    const document = sized(documentSizeLimit);
    expect(new TextEncoder().encode(JSON.stringify(document)).length).toBe(documentSizeLimit);
    const { calls, importers } = counting();
    expect(Result.isSuccess(importAuthorSchema("tools.send.input", "call", document, { importers }))).toBe(true);
    expect(calls).toEqual({ draft: 1, document: 1 });
  });

  test("measures the compact UTF-8 serialization, so multibyte text counts in bytes", () => {
    const document = { type: "object", properties: { text: { type: "string", description: "\u00e9".repeat(31_990) } } };
    expect(JSON.stringify(document).length).toBeLessThan(documentSizeLimit);
    const { calls, importers } = counting();
    expect(Result.isFailure(importAuthorSchema("tools.send.input", "call", document, { importers }))).toBe(true);
    expect(calls).toEqual({ draft: 0, document: 0 });
  });

  test("a schema one byte above the limit fails with zero importer calls", () => {
    const { calls, importers } = counting();
    const result = importAuthorSchema("tools.send.input", "call", sized(documentSizeLimit + 1), { importers });
    expect(Result.isFailure(result)).toBe(true);
    expect(calls).toEqual({ draft: 0, document: 0 });
  });

  test("a refused schema fails with zero importer calls", () => {
    const { calls, importers } = counting();
    expect(Result.isFailure(importAuthorSchema("tools.send.input", "call", { type: "object", properties: { a: { type: "string", format: "email" } } }, { importers }))).toBe(true);
    expect(calls).toEqual({ draft: 0, document: 0 });
  });

  test("keeps data keys unchanged and fills the opposite safe-integer bound", () => {
    const document = { type: "object", properties: { "type~kind": { type: "integer", minimum: 0, default: 1, examples: [{ type: "x", $ref: "y" }] } } };
    expect(canonical(document)).toEqual({ type: "object", properties: { "type~kind": { type: "integer", minimum: 0, default: 1, examples: [{ type: "x", $ref: "y" }], maximum: 9007199254740991 } } });
  });
});
