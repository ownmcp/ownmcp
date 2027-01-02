import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { importAuthorSchema } from "./profile.ts";
import { compileSelector, evaluate, type Field, readBody, select, type Projection } from "./selector.ts";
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

  test("joins the parts of a text with one space and leaves out the blank ones", () => {
    const name: Field = { name: "name", selector: compiled("#"), join: ["#/first", "#/middle", "#/last"].map(compiled), required: false };
    const named = (reply: Json) => evaluate({ _tag: "fields", fields: [name] }, JSON.stringify(reply), codec({ type: "object", properties: { name: { type: "string" } } }));
    expect([named({ first: "Ada", middle: " ", last: "Test " }), named({ first: " ", middle: "", last: null })]).toEqual([Result.succeed({ name: "Ada Test" }), Result.succeed({})]);
  });

  test("omits a missing optional value and keeps a present null", () => {
    expect(evaluate(fields, '{"id": "a"}', output)).toEqual(Result.succeed({ id: "a" }));
    expect(evaluate(fields, '{"id": "a", "meta": {"note": null}}', output)).toEqual(Result.succeed({ id: "a", note: null }));
  });

  test("counts a null on the way to a value as missing, and a text or a number there as ill-typed", () => {
    const nested: Projection = { _tag: "fields", fields: [{ name: "id", selector: compiled("#/account/id"), required: true }, { name: "note", selector: compiled("#/meta/note/text"), required: false }] };
    expect(evaluate(nested, '{"account": {"id": "a"}, "meta": null}', output)).toEqual(Result.succeed({ id: "a" }));
    expect(evaluate(nested, '{"account": {"id": "a"}, "meta": {"note": null}}', output)).toEqual(Result.succeed({ id: "a" }));
    expect(evaluate(nested, '{"account": null}', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/account/id", cause: "missing" }));
    for (const way of ['"flat"', "7", "false"]) expect(evaluate(nested, `{"account": {"id": "a"}, "meta": ${way}}`, output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/meta/note/text", cause: "illTyped" }));
  });

  test("returns UpstreamChanged for a missing required, an ambiguous, an ill-typed and an out-of-contract value", () => {
    expect(evaluate(fields, '{"meta": {}}', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/id", cause: "missing" }));
    expect(evaluate(fields, '{"id": "a", "id": "b"}', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/id", cause: "ambiguous" }));
    expect(evaluate(fields, '{"id": "a", "meta": "flat"}', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/meta/note", cause: "illTyped" }));
    expect(evaluate(fields, '{"id": 7}', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/id", cause: "contract" }));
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

describe("evaluate with a list", () => {
  const people: Field = { name: "people", selector: compiled("#/members"), required: false, each: [{ name: "name", selector: compiled("#/profile/name"), required: true }] };
  const rows: Projection = { _tag: "each", selector: compiled("#/data/rows"), each: [{ name: "id", selector: compiled("#/urn"), required: true }, { name: "unread", selector: compiled("#/count"), required: false }, people] };
  const output = codec({
    type: "array",
    items: {
      type: "object",
      properties: { id: { type: "string" }, unread: { type: "integer" }, people: { type: "array", items: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } } },
      required: ["id"],
    },
  });
  const read = (list: string) => evaluate(rows, `{"data": {"rows": ${list}}}`, output);
  const failure = (list: string) => Result.match(read(list), { onSuccess: () => "read", onFailure: ({ selector, cause }) => `${selector} ${cause}` });

  test("returns the declared fields of each item and of each item in a list below it", () => {
    const list = '[{"urn": "a", "count": 2, "secret": "x", "members": [{"profile": {"name": "Ada", "phone": "1"}}, {"profile": {"name": "Bo"}}]}, {"urn": "b"}]';
    expect(read(list)).toEqual(Result.succeed([{ id: "a", unread: 2, people: [{ name: "Ada" }, { name: "Bo" }] }, { id: "b" }]));
  });

  test("returns an empty list as a result", () => {
    expect(read("[]")).toEqual(Result.succeed([]));
    expect(read('[{"urn": "a", "members": []}]')).toEqual(Result.succeed([{ id: "a", people: [] }]));
  });

  test("names the place in the reply for each failure, with the index of the item", () => {
    expect(failure('[{"urn": "a"}, {"count": 1}]')).toBe("#/data/rows/1/urn missing");
    expect(failure('[{"urn": "a"}, {"urn": "b", "urn": "c"}]')).toBe("#/data/rows/1/urn ambiguous");
    expect(failure('[{"urn": "a"}, {"urn": "b", "count": 9007199254740993}]')).toBe("#/data/rows/1/count illTyped");
    expect(failure('[{"urn": "a"}, {"urn": 7}]')).toBe("#/data/rows/1/urn contract");
    expect(failure('[{"urn": "a"}, "b"]')).toBe("#/data/rows/1/urn illTyped");
    expect(failure('[{"urn": "a", "members": [{"profile": {"name": "Ada"}}, {"profile": {}}]}]')).toBe("#/data/rows/0/members/1/profile/name missing");
    expect(failure('[{"urn": "a", "members": [{"profile": null}]}]')).toBe("#/data/rows/0/members/0/profile/name missing");
    expect(failure('[{"urn": "a", "members": [{"profile": {"name": "Ada"}}, {"profile": {"name": 5}}]}]')).toBe("#/data/rows/0/members/1/profile/name contract");
  });

  test("refuses a list that is absent, repeated or no array", () => {
    for (const list of ["7", '"a"', '{"0": {"urn": "a"}}']) expect({ list, failure: failure(list) }).toEqual({ list, failure: "#/data/rows illTyped" });
    expect(failure('[], "rows": []')).toBe("#/data/rows ambiguous");
    expect(failure('[{"urn": "a", "members": "Ada"}]')).toBe("#/data/rows/0/members illTyped");
    expect(evaluate(rows, '{"data": {}}', output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/data/rows", cause: "missing" }));
  });

  test("counts a null in place of a list as missing: an optional list is left out, and a required one is named", () => {
    const required: Projection = { ...rows, each: [{ name: "id", selector: compiled("#/urn"), required: true }, { ...people, required: true }] };
    const list = '[{"urn": "a", "members": [{"profile": {"name": "Ada"}}]}, {"urn": "b", "members": null}]';
    expect(read(list)).toEqual(Result.succeed([{ id: "a", people: [{ name: "Ada" }] }, { id: "b" }]));
    expect(evaluate(required, `{"data": {"rows": ${list}}}`, output)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/data/rows/1/members", cause: "missing" }));
    expect(failure("null")).toBe("#/data/rows missing");
  });

  test("reads past a repeated member and an inexact number in a field the recipe leaves out", () => {
    expect(read('[{"urn": "a", "other": 1, "other": 2, "ratio": 1e-324}]')).toEqual(Result.succeed([{ id: "a" }]));
  });

  test("names each item of a list of plain values", () => {
    const tags: Projection = { _tag: "fields", fields: [{ name: "tags", selector: compiled("#/tags"), required: true, each: [{ name: "label", selector: compiled("#"), required: true }] }] };
    const labels = codec({ type: "object", properties: { tags: { type: "array", items: { type: "object", properties: { label: { type: "string" } }, required: ["label"] } } }, required: ["tags"] });
    expect(evaluate(tags, '{"tags": ["x", "y"]}', labels)).toEqual(Result.succeed({ tags: [{ label: "x" }, { label: "y" }] }));
    expect(evaluate(tags, '{"tags": ["x", 2]}', labels)).toEqual(Result.fail({ _tag: "UpstreamChanged", selector: "#/tags/1", cause: "contract" }));
  });
});
