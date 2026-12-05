import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { importAuthorSchema } from "./profile.ts";
import { compileSelector, evaluate, readBody, select, type Projection } from "./selector.ts";
import type { Json } from "./source.ts";

const compiled = (fragment: string) => Result.getOrThrow(compileSelector(fragment));
const pathOf = (fragment: string) => Result.map(compileSelector(fragment), ({ path }) => path);
const selected = (text: string, fragment: string) => {
  const body = readBody(text);
  if (body === undefined) throw new Error("the body is malformed");
  return Result.match(select(body, compiled(fragment)), { onSuccess: (value) => ({ value }), onFailure: (cause) => ({ cause }) });
};
const codec = (schema: Json) => Result.getOrThrow(importAuthorSchema("test.output", "output", schema)).codec;

const document = JSON.stringify({ "": { "": 1, a: 2 }, "/": "slash", "%7E1": "percent", "~1": "tilde", café: "composed", "café": "decomposed", items: [10, 20], text: "x" });

describe("compileSelector", () => {
  test("requires the leading # and keeps the root, the empty key and the escapes", () => {
    expect(pathOf("#")).toEqual(Result.succeed([]));
    expect(pathOf("#/")).toEqual(Result.succeed([""]));
    expect(pathOf("#/~1")).toEqual(Result.succeed(["/"]));
    expect(pathOf("#/%2F")).toEqual(Result.succeed(["", ""]));
    expect(pathOf("#/~01")).toEqual(Result.succeed(["~1"]));
    for (const fragment of ["", "/a", "~1", "%2F", "#/%", "#/a#b", "#/~2", "#/a b"]) expect({ fragment, compiled: Result.isFailure(compileSelector(fragment)) }).toEqual({ fragment, compiled: true });
  });

  test("decodes the fragment once", () => {
    expect(pathOf("#/%257E1")).toEqual(Result.succeed(["%7E1"]));
    expect(pathOf("#/%7E1")).toEqual(Result.succeed(["/"]));
    expect(compiled("#/%7E1").fragment).toBe("#/~1");
    expect(compiled("#/%257E1").fragment).toBe("#/%257E1");
  });
});

describe("select", () => {
  test("selects the root, the empty key, escaped names and exact Unicode names", () => {
    expect(selected(document, "#")).toEqual({ value: JSON.parse(document) });
    expect(selected(document, "#/")).toEqual({ value: { "": 1, a: 2 } });
    expect(selected(document, "#/%2F")).toEqual({ value: 1 });
    expect(selected(document, "#/~1")).toEqual({ value: "slash" });
    expect(selected(document, "#/%7E1")).toEqual({ value: "slash" });
    expect(selected(document, "#/%257E1")).toEqual({ value: "percent" });
    expect(selected(document, "#/~01")).toEqual({ value: "tilde" });
    expect(selected(document, "#/caf%C3%A9")).toEqual({ value: "composed" });
    expect(selected(document, "#/cafe%CC%81")).toEqual({ value: "decomposed" });
  });

  test("reads canonical array indices inside the range alone", () => {
    expect(selected(document, "#/items/1")).toEqual({ value: 20 });
    expect(selected(document, "#/items/2")).toEqual({ value: undefined });
    expect(selected(document, "#/items/01")).toEqual({ cause: "illTyped" });
    expect(selected(document, "#/items/-")).toEqual({ cause: "illTyped" });
    expect(selected(document, "#/text/0")).toEqual({ cause: "illTyped" });
    expect(selected(document, "#/missing/x")).toEqual({ value: undefined });
  });

  test("finds a duplicated addressed member in the raw text, also through an escape", () => {
    expect(selected('{"a": {"b": 1}, "a": {"b": 2}, "c": 3}', "#/a/b")).toEqual({ cause: "ambiguous" });
    expect(selected('{"x": 1, "\\u0078": 2}', "#/x")).toEqual({ cause: "ambiguous" });
    expect(selected('{"x": 1, "x": 2, "y": {"z": 3}}', "#/y/z")).toEqual({ value: 3 });
  });

  test("finds a duplicated member at or below the selected value, also under the root", () => {
    expect(selected('{"a": {"b": {"c": 1, "c": 2}}}', "#")).toEqual({ cause: "ambiguous" });
    expect(selected('{"a": {"b": {"c": 1, "c": 2}}}', "#/a")).toEqual({ cause: "ambiguous" });
    expect(selected('{"a": [{"c": 1, "c": 2}]}', "#/a")).toEqual({ cause: "ambiguous" });
    expect(selected('{"a": {"b": 1}, "ab": {"c": 1, "c": 2}}', "#/a")).toEqual({ value: { b: 1 } });
  });

  test("refuses a selected number whose literal is not exactly the integer it converts to", () => {
    for (const literal of ["1.00000000000000001", "1e-324", "9007199254740993", "1e400"]) expect({ literal, selection: selected(`{"n": ${literal}, "m": 2}`, "#/n") }).toEqual({ literal, selection: { cause: "illTyped" } });
    expect(selected('{"n": {"deep": [1e-324]}}', "#/n")).toEqual({ cause: "illTyped" });
    for (const [literal, value] of [["1.5", 1.5], ["1e2", 100], ["-0.0", -0], ["9007199254740991", 9007199254740991]] as const) expect(selected(`{"n": ${literal}}`, "#/n")).toEqual({ value });
    expect(selected('{"n": 1e-324, "m": 2}', "#/m")).toEqual({ value: 2 });
  });
});

describe("evaluate", () => {
  const fields: Projection = {
    _tag: "fields",
    fields: [
      { name: "id", selector: compiled("#/id"), required: true },
      { name: "note", selector: compiled("#/meta/note"), required: false },
    ],
  };
  const output = codec({ type: "object", properties: { id: { type: "string" }, note: { type: ["string", "null"] } }, required: ["id"], additionalProperties: false });

  test("omits a missing optional value and keeps a present null", () => {
    expect(evaluate(fields, '{"id": "a"}', output)).toEqual(Result.succeed({ id: "a" }));
    expect(evaluate(fields, '{"id": "a", "meta": {"note": null}}', output)).toEqual(Result.succeed({ id: "a", note: null }));
  });

  test("returns UpstreamChanged for a missing required, an ambiguous, an ill-typed and an out-of-contract value", () => {
    expect(evaluate(fields, '{"meta": {}}', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/id", cause: "missing" }));
    expect(evaluate(fields, '{"id": "a", "id": "b"}', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/id", cause: "ambiguous" }));
    expect(evaluate(fields, '{"id": "a", "meta": "flat"}', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/meta/note", cause: "illTyped" }));
    expect(evaluate(fields, '{"id": 7}', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#", cause: "contract" }));
    expect(evaluate(fields, '{"id": "a"', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#", cause: "malformed" }));
  });

  test("returns UpstreamChanged for a duplicate inside a whole selected object and for an inexact integer", () => {
    const open = codec({ type: "object", properties: { id: { type: "string" } }, required: ["id"] });
    const whole: Projection = { _tag: "whole", selector: compiled("#/conversation") };
    expect(evaluate(whole, '{"conversation": {"id": "first", "id": "second"}}', open)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/conversation", cause: "ambiguous" }));
    const root: Projection = { _tag: "whole", selector: compiled("#") };
    expect(evaluate(root, "1.00000000000000001", codec({ type: "integer" }))).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#", cause: "illTyped" }));
    expect(evaluate(root, "1", codec({ type: "integer" }))).toEqual(Result.succeed(1));
  });

  test("copies the named fields alone and keeps the extra JSON of a whole open object", () => {
    const open = codec({ type: "object", properties: { id: { type: "string" } }, required: ["id"] });
    const named: Projection = { _tag: "fields", fields: [{ name: "id", selector: compiled("#/conversation/id"), required: true }] };
    const whole: Projection = { _tag: "whole", selector: compiled("#/conversation") };
    const text = '{"conversation": {"id": "c", "extra": [1, {"n": null}]}}';
    expect(evaluate(named, text, open)).toEqual(Result.succeed({ id: "c" }));
    expect(evaluate(whole, text, open)).toEqual(Result.succeed({ id: "c", extra: [1, { n: null }] }));
  });
});
