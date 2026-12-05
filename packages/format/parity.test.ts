import { describe, expect, test } from "bun:test";
import { registerSchema, validate } from "@hyperjump/json-schema/draft-2020-12";
import Ajv2020 from "ajv/dist/2020";
import { Result, Schema } from "effect";
import { dialect, importAuthorSchema, type Role } from "./profile.ts";
import type { Json } from "./source.ts";

const largest = 9007199254740991;

interface Case {
  readonly name: string;
  readonly role: Role;
  readonly schema: Json;
  readonly accepted: ReadonlyArray<Json>;
  readonly rejected: ReadonlyArray<Json>;
}

const cases: ReadonlyArray<Case> = [
  {
    name: "call root with an open parent, a closed child, a nullable scalar and an omitted member",
    role: "call",
    schema: {
      type: "object",
      properties: {
        count: { type: "integer" },
        label: { type: ["string", "null"], maxLength: 2 },
        inner: { type: "object", properties: { x: { type: "string" } }, additionalProperties: false },
      },
      required: ["count"],
    },
    accepted: [
      { count: largest },
      { count: -largest, label: null },
      { count: 0, label: "\u{1f600}\u{1f600}" },
      { count: 1, extra: { any: [1] }, inner: { x: "y" } },
    ],
    rejected: [{ count: largest + 1 }, { count: -largest - 1 }, { count: 1.5 }, {}, { count: 0, label: "abc" }, { count: 0, inner: { x: "y", extra: 1 } }, { count: 0, inner: null }],
  },
  {
    name: "call root open through true and through an empty schema, with escaped definition names",
    role: "call",
    schema: {
      type: "object",
      properties: {
        explicit: { type: "object", properties: { a: { type: "string" } }, additionalProperties: true },
        empty: { type: "object", additionalProperties: {} },
        slash: { $ref: "#/$defs/a~1b" },
        tilde: { $ref: "#/$defs/t~0x" },
      },
      additionalProperties: true,
      $defs: { "a/b": { type: "integer", maximum: 3 }, "t~x": { type: ["string", "null"] } },
    },
    accepted: [{ explicit: { a: "x", extra: [1, { b: null }] }, empty: { any: true }, slash: 3, tilde: null, more: 1 }],
    rejected: [{ explicit: { a: 1 } }, { slash: 4 }, { tilde: 1 }],
  },
  {
    name: "output root integer with one bound",
    role: "output",
    schema: { type: "integer", minimum: 0 },
    accepted: [0, largest],
    rejected: [-1, largest + 1, "1", null],
  },
  {
    name: "value root typed dictionary with an intersection of enum and const",
    role: "value",
    schema: { type: "object", additionalProperties: { type: "string", enum: ["a", "b"], const: "a" } },
    accepted: [{}, { k: "a", "": "a" }],
    rejected: [{ k: "b" }, { k: null }, []],
  },
  {
    name: "value root string counted in code points",
    role: "value",
    schema: { type: "string", minLength: 2, maxLength: 3 },
    accepted: ["\u{1f600}\u{1f600}", "abc"],
    rejected: ["\u{1f600}", "abcd", 1],
  },
];

const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });

describe("author schema parity at the call, output and value roots", () => {
  cases.forEach((item, index) => {
    test(item.name, async () => {
      const imported = Result.getOrThrow(importAuthorSchema(`case.${index}`, item.role, item.schema));
      const ajvValidate = ajv.compile(imported.document);
      const uri = `https://ownmcp.test/parity/${index}`;
      registerSchema({ ...imported.document, $id: uri }, uri, dialect);
      const decode = Schema.decodeUnknownResult(imported.codec);
      const hyperjump = await validate(uri);
      const verdicts = (value: Json) => ({
        ajv: ajvValidate(value),
        hyperjump: hyperjump(value as Parameters<typeof hyperjump>[0]).valid,
        effect: Result.isSuccess(decode(value, { onExcessProperty: "error" })),
      });
      for (const value of item.accepted) expect({ value, ...verdicts(value) }).toEqual({ value, ajv: true, hyperjump: true, effect: true });
      for (const value of item.rejected) expect({ value, ...verdicts(value) }).toEqual({ value, ajv: false, hyperjump: false, effect: false });
    });
  });

  for (const [spelling, open] of [["omitted", {}], ["true", { additionalProperties: true }], ["an empty schema", { additionalProperties: {} }]] as const) {
    test(`extras survive decoding in an object that is open through ${spelling}`, () => {
      const imported = Result.getOrThrow(importAuthorSchema("case.extras", "call", { type: "object", properties: { a: { type: "string" } }, ...open }));
      expect(Result.getOrThrow(Schema.decodeUnknownResult(imported.codec)({ a: "x", extra: { nested: [1, null] } }, { onExcessProperty: "error" }))).toEqual({ a: "x", extra: { nested: [1, null] } });
    });
  }
});
