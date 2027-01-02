import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result, Schema } from "effect";
import { importAuthorSchema } from "../profile.ts";
import type { Json } from "../source.ts";
import { isObject } from "../values.ts";
import { inferred, inferredOutput } from "./inferred.ts";

const online = (...replies: ReadonlyArray<Json>) => (inferred(replies.map((value) => ({ online: value }))) as { readonly properties: { readonly online?: Json } }).properties.online;
const fits = (schema: Json, value: Json) => {
  const imported = importAuthorSchema("reply", "output", schema);
  return Result.isFailure(imported) ? imported.failure : Result.isSuccess(Schema.decodeUnknownResult(imported.success.codec)(value, { onExcessProperty: "error" }));
};

const reactions = { url: "/x", total_count: 3, "+1": 2, "-1": 0, laugh: 0 };

describe("the schema of recorded replies", () => {
  test.each([
    ["a full name", [{ "Odalys Brandt": { since: 2026 } }], { type: "object", additionalProperties: { type: "object", properties: { since: { type: "integer" } }, required: ["since"] } }],
    ["names in other letters", [{ "山田太郎": "a" }, { "王小明": "b" }], { type: "object", additionalProperties: { type: "string" } }],
    ["ids", [{ "urn:person:48151623": true, "urn:person:48151624": false }], { type: "object", additionalProperties: { type: "boolean" } }],
  ])("leaves out the names of a map with %s", (_, replies, schema) => {
    expect(online(...replies)).toEqual(schema);
  });

  test("keeps the fields of an entry, also when a reply lacks one or has an odd one", () => {
    expect(online({ name: "a", url: "b", note: "c" }, { name: "d", url: "e" })).toEqual({ type: "object", properties: { name: { type: "string" }, url: { type: "string" }, note: { type: "string" } }, required: ["name", "url"] });
    expect(online({ headline: "a", summary: "b" }, { headline: "c", website: "d" }, { headline: "e", location: "f" })).toMatchObject({ properties: { headline: {}, summary: {}, website: {}, location: {} }, required: ["headline"] });
    expect(online(reactions)).toMatchObject({ properties: { url: { type: "string" }, "+1": { type: "integer" } }, required: Object.keys(reactions) });
    expect(online({ "+1": 2, "-1": 0, laugh: 0 })).toMatchObject({ properties: { "+1": { type: "integer" }, laugh: { type: "integer" } } });
    expect(online({ "Meta Data": "a", "Time Series": { open: 1 } })).toMatchObject({ properties: { "Meta Data": { type: "string" } } });
  });

  const replies = (JSON.parse(readFileSync(new URL("../../../fixtures/site/recipe/cases.json", import.meta.url), "utf8")) as { readonly cases: ReadonlyArray<{ readonly exchanges: ReadonlyArray<{ readonly reply?: { readonly json?: Json } }> }> }).cases.flatMap(({ exchanges }) => exchanges.flatMap(({ reply }) => reply?.json ?? []));
  const odd: ReadonlyArray<Json> = [reactions, { headline: "a", summary: "b" }, { headline: 1, next: null }, { entries: [] }, { entries: [1, "a"] }, { entries: [{ author: null }, { author: { name: "a" } }] }, { "Odalys Brandt": true }, { "Odalys Brandt": null }, { "Odalys Brandt": [] }, [], [[], [1.5, 2]], {}, { error: { code: 1 } }, { error: "a" }, null, 7];
  const inside = (value: Json): ReadonlyArray<Json> => [value, ...(Array.isArray(value) ? (value as ReadonlyArray<Json>).flatMap(inside) : isObject(value) ? Object.values(value).flatMap(inside) : [])];

  test("is one that a recipe may have, and each reply fits it", () => {
    const all = [...new Map([...replies, ...odd].flatMap(inside).map((value) => [JSON.stringify(value), value])).values()];
    const samples = all.flatMap((one, at) => [[one], ...[...odd, ...all.slice(at + 1, at + 4)].map((other) => [one, other])]);
    const wrong = samples.flatMap((sample) => {
      const schema = inferred(sample);
      return schema === undefined ? [] : sample.filter((value) => fits(schema, value) !== true).map((value) => ({ sample, schema, value }));
    });
    expect(samples.length).toBeGreaterThan(1_000);
    expect(wrong).toEqual([]);
  }, 60_000);

  test("of a list that is empty in every recording takes the entries that a later reply has", () => {
    const empty = JSON.stringify({ rows: [] });
    const schema = inferredOutput("#/rows", [empty, empty]);
    expect([[], [{ name: "a" }]].map((rows) => fits(schema, rows))).toEqual([true, true]);
    expect(inferredOutput("#/rows", [empty, JSON.stringify({ rows: [{ name: "a" }] })])).toMatchObject({ items: { properties: { name: { type: "string" } } } });
  });

  test("leaves out a field whose values have no common type in a recipe, and keeps the others", () => {
    const reply = (author: Json) => JSON.stringify({ id: "a", author, tags: [] });
    const answers = [reply({ name: "b" }), reply(null)];
    const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
    expect(inferredOutput("#", answers)).toEqual(schema);
    expect(inferredOutput({ id: "#/id", author: "#/author" }, answers)).toEqual(schema);
    expect(fits(schema, JSON.parse(reply({ name: "b" })) as Json)).toBe(true);
  });
});
