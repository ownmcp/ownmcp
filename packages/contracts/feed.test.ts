import { describe, expect, test } from "bun:test";
import { Exit, Schema } from "effect";
import { FeedEvent, FeedGap, FeedHead, FeedRead, FeedReset, FeedSnapshot, FeedUpdated, Gap } from "./feed.ts";

type Sample = Readonly<Record<string, Schema.Json>>;

type Rule = "text" | "count" | "generation" | "flag" | { readonly only: ReadonlyArray<Schema.Json> } | { readonly listed: ReadonlyArray<string> } | { readonly nested: Schema.Json };

type Shape = {
  readonly sample: Sample;
  readonly rules: Readonly<Record<string, Rule>>;
  readonly optional?: ReadonlyArray<string>;
  readonly nullable?: ReadonlyArray<string>;
  readonly refuses?: Sample;
};

const at = { position: "p44", sequence: 44, logGeneration: 2 };
const atRules = { position: "text", sequence: "count", logGeneration: "generation" } as const;
const named = { kind: "message", id: "7" };
const namedRules = { kind: "text", id: "text" } as const;
const gap = { after: "p44", sourceExtent: "unknown" };
const event = { _tag: "event", ...at, projection: "applied" };
const eventRules = { _tag: { only: ["event"] }, ...atRules, projection: { listed: ["applied", "kept"] } } as const;
const updated = { _tag: "updated", ...at };
const updatedRules = { _tag: { only: ["updated"] }, ...atRules } as const;

const entities = (head: Sample, rules: Readonly<Record<string, Rule>>, refuses: Sample = {}): Readonly<Record<string, Shape>> => ({
  live: { sample: { ...head, ...named, removed: false, body: "hello" }, rules: { ...rules, ...namedRules, removed: { only: [false] }, body: "text" }, refuses },
  removal: { sample: { ...head, ...named, removed: true }, rules: { ...rules, ...namedRules, removed: { only: [true] } }, refuses: { ...refuses, body: "hello" } },
  marker: { sample: { ...head, ...named, removed: false, skipped: "ResultTooLarge" }, rules: { ...rules, ...namedRules, removed: "flag", skipped: { listed: ["ResultTooLarge"] } }, refuses: { ...refuses, body: "hello" } },
});

const members = (shapes: Readonly<Record<string, Shape>>) => Object.values(shapes).map(({ sample }) => sample);

const eventShapes = entities(event, eventRules);
const updatedShapes = entities(updated, updatedRules, { projection: "applied" });
const entityShapes = entities({ sequence: 9 }, { sequence: "count" }, { position: "p44", logGeneration: 2 });

const accepts = (schema: Schema.Codec<unknown, unknown>, value: unknown) => Exit.isSuccess(Schema.decodeUnknownExit(schema, { onExcessProperty: "error" })(value));

const values: ReadonlyArray<readonly [string, Schema.Codec<unknown, unknown>, Shape]> = [
  ...Object.entries(eventShapes).map(([name, shape]) => [`event, ${name}`, FeedEvent, shape] as const),
  ...Object.entries(updatedShapes).map(([name, shape]) => [`updated, ${name}`, FeedUpdated, shape] as const),
  ["head", FeedHead, { sample: { _tag: "head", head: "p44", retained: "p30", logGeneration: 2, delivered: null }, rules: { _tag: { only: ["head"] }, head: "text", retained: "text", logGeneration: "generation", delivered: "text" }, nullable: ["delivered"], refuses: { sequence: 44 } }],
  ["gap", FeedGap, { sample: { _tag: "gap", logGeneration: 2, gap }, rules: { _tag: { only: ["gap"] }, logGeneration: "generation", gap: { nested: 7 } }, refuses: { position: "p44" } }],
  ["reset", FeedReset, { sample: { _tag: "reset", logGeneration: 2 }, rules: { _tag: { only: ["reset"] }, logGeneration: "generation" }, refuses: { position: "p44" } }],
  ["the nested gap", Gap, { sample: { ...gap, resumeAfterGap: "p51" }, rules: { after: "text", sourceExtent: { listed: ["unknown"] }, resumeAfterGap: "text" }, optional: ["resumeAfterGap"], refuses: { kinds: ["message"] } }],
  ["snapshot", FeedSnapshot, { sample: { ...at, entities: [], notSearched: ["contact"], continuation: null }, rules: { ...atRules, entities: { nested: [7] }, notSearched: { nested: [7] }, continuation: "text" }, nullable: ["continuation"], refuses: { gap } }],
  ["read", FeedRead, { sample: { items: [], ...at, notSearched: [], gap }, rules: { items: { nested: [7] }, ...atRules, notSearched: { nested: [7] }, gap: { nested: 7 } }, optional: ["gap"], refuses: { continuation: null } }],
];

const without = (sample: Sample, field: string) => Object.fromEntries(Object.entries(sample).filter(([name]) => name !== field));

const broken = (rule: Rule): ReadonlyArray<Schema.Json> => {
  if (rule === "text") return [44, ["p44"]];
  if (rule === "count") return ["44", 1.5, -1, 2 ** 53];
  if (rule === "generation") return ["2", 1.5, 0, -1, 2 ** 53];
  if (rule === "flag") return ["false", 0];
  if ("listed" in rule) return [7, ["applied"]];
  return "only" in rule ? ["other", 7] : [rule.nested, "other"];
};

const legal = (rule: Rule): ReadonlyArray<Schema.Json> => {
  if (rule === "text") return ["", "p1"];
  if (rule === "count") return [0, Number.MAX_SAFE_INTEGER];
  if (rule === "generation") return [1, Number.MAX_SAFE_INTEGER];
  if (rule === "flag") return [true, false];
  if ("listed" in rule) return [...rule.listed, "a name of a newer version"];
  return "only" in rule ? rule.only : [];
};

describe("the values of a feed", () => {
  test.each(values)("%s takes exactly its fields, each within its bounds", (_name, schema, { sample, rules, optional = [], nullable = [], refuses = {} }) => {
    const fields = Object.entries(rules);
    const judged = (rows: ReadonlyArray<readonly [string, Schema.Json]>) => rows.filter(([field, value]) => accepts(schema, { ...sample, [field]: value })).map(([field, value]) => `${field}: ${JSON.stringify(value)}`);
    expect(Object.keys(sample).toSorted()).toEqual(Object.keys(rules).toSorted());
    expect(accepts(schema, sample)).toBe(true);
    expect(Object.keys(sample).filter((field) => accepts(schema, without(sample, field)))).toEqual([...optional]);
    expect(judged(fields.map(([field]) => [field, null] as const))).toEqual(nullable.map((field) => `${field}: null`));
    expect(judged(fields.flatMap(([field, rule]) => broken(rule).map((value) => [field, value] as const)))).toEqual([]);
    expect(judged([...Object.entries(refuses), ["unknown", 1]])).toEqual([]);
    const allowed = fields.flatMap(([field, rule]) => legal(rule).map((value) => [field, value] as const));
    expect(judged(allowed)).toHaveLength(allowed.length);
  });

  test("a page of events holds both kinds of items in each of their three shapes, and every element is checked", () => {
    const items = [...members(eventShapes), ...members(updatedShapes)];
    const page = (list: ReadonlyArray<Schema.Json>) => accepts(FeedRead, { items: list, ...at, notSearched: [] });
    expect({ all: page(items), head: page([...items, { _tag: "head", head: "p44", retained: "p30", logGeneration: 2, delivered: null }]), entity: page([...items, ...members(entityShapes)]) }).toEqual({ all: true, head: false, entity: false });
  });

  test("a snapshot holds entities in their three shapes, each with the number of its own last change", () => {
    const page = (list: ReadonlyArray<Schema.Json>) => accepts(FeedSnapshot, { ...at, entities: list, notSearched: [], continuation: "c1" });
    const all = members(entityShapes);
    expect({ all: page(all), unnumbered: all.map((entity) => page([without(entity, "sequence")])), item: page([...all, ...members(eventShapes)]) }).toEqual({ all: true, unnumbered: [false, false, false], item: false });
  });

  test.each(Object.entries(entityShapes))("an entity of a snapshot, %s, refuses the place that the page carries once", (_name, { sample, refuses = {} }) => {
    const page = (entity: Schema.Json) => accepts(FeedSnapshot, { ...at, entities: [entity], notSearched: [], continuation: null });
    expect(Object.entries(refuses).filter(([field, value]) => page({ ...sample, [field]: value }))).toEqual([]);
  });

  test("a gap that the site bounds names the place it reaches, and nothing else", () => {
    const bounded = (sourceExtent: Schema.Json) => accepts(FeedGap, { _tag: "gap", logGeneration: 2, gap: { after: "p44", sourceExtent } });
    expect([{ through: "p50" }, "a name of a newer version", {}, { through: null }, { through: "p50", from: "p45" }].map(bounded)).toEqual([true, true, false, false, false]);
  });

  test("the answer of an engine drops a body beside a size marker or a removal", () => {
    const encode = Schema.encodeSync(FeedRead);
    const read = { items: [{ ...event, ...named, removed: false, skipped: "ResultTooLarge", body: "too large" }, { ...updated, ...named, removed: true, body: "gone" }], ...at, notSearched: [] };
    expect(encode(Schema.decodeUnknownSync(FeedRead)(read))).toEqual({
      items: [
        { _tag: "event", position: "p44", sequence: 44, logGeneration: 2, projection: "applied", kind: "message", id: "7", removed: false, skipped: "ResultTooLarge" },
        { _tag: "updated", position: "p44", sequence: 44, logGeneration: 2, kind: "message", id: "7", removed: true },
      ],
      ...at,
      notSearched: [],
    });
  });
});
