import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { action, group } from "../packages/actions/registry.ts";
import { CatalogError } from "../packages/contracts/errors.ts";
import type { Json } from "../packages/format/source.ts";
import { type Action, type Actions, at, currentActions, decodeSnapshot, digestOf, isObject, lossesOf, render, type Snapshot, snapshotFile, verdict } from "../scripts/action-schema.ts";

const committed = decodeSnapshot(await Bun.file(snapshotFile).text());

const base: Actions = committed.actions;

const replacedAt = (value: Json | undefined, [head, ...rest]: ReadonlyArray<string>, replace: (present: Json | undefined) => Json): Json => {
  if (head === undefined) return replace(value);
  if (Array.isArray(value)) return value.map((item, index) => (String(index) === head ? replacedAt(item, rest, replace) : item));
  return { ...(isObject(value) ? value : {}), [head]: replacedAt(at(value, head), rest, replace) };
};

const changed = (name: string, side: "input" | "output" | "effect", path: ReadonlyArray<string>, replace: (present: Json | undefined) => Json, from: Actions = base): Actions => {
  const action = from[name];
  if (action === undefined) throw new Error(`The snapshot has no action "${name}".`);
  if (side === "effect") return { ...from, [name]: { ...action, effect: action.effect === "read" ? "write" : "read" } };
  const replaced = replacedAt(action[side], path, replace);
  if (!isObject(replaced)) throw new Error(`The ${side} of "${name}" is no object.`);
  return { ...from, [name]: { ...action, [side]: replaced } };
};

const exposed = (name: string, mcp: Action["mcp"], from: Actions = base): Actions => {
  const action = from[name];
  if (action === undefined) throw new Error(`The snapshot has no action "${name}".`);
  const { mcp: _, ...rest } = action;
  return { ...from, [name]: mcp === undefined ? rest : { ...rest, mcp } };
};

const set = (value: Json) => () => value;

const appended = (name: string) => (present: Json | undefined) => [...(Array.isArray(present) ? present : []), name];

const omitted = (name: string) => (present: Json | undefined) => (isObject(present) ? Object.fromEntries(Object.entries(present).filter(([key]) => key !== name)) : true);

const judged = (before: Actions, after: Actions, breaking?: Snapshot["breaking"]) => verdict({ actions: before }, { actions: after, ...(breaking === undefined ? {} : { breaking }) });

const labels = ["properties", "profiles", "items", "properties"];

const patterned = { type: "string", pattern: "^[a-z]+$" };

describe("the action schema snapshot", () => {
  test("api/actions.json holds the output of its generator, and breaking names the digest of its actions", async () => {
    expect({ text: await Bun.file(snapshotFile).text(), bound: committed.breaking === undefined || committed.breaking.candidate === digestOf(committed.actions) }).toEqual({
      text: render({ ...committed, actions: currentActions() }),
      bound: true,
    });
  });

  test("a removed or renamed output field, a new required input, a narrowed enum, a new write effect, a changed MCP exposure and a removed action each break", () => {
    const required = changed("settings set", "input", ["required"], appended("verbose"), changed("settings set", "input", ["properties", "verbose"], set({ type: "boolean" })));
    const modes = (values: ReadonlyArray<string>) => changed("settings set", "input", ["properties", "mode"], set({ type: "string", enum: values }));
    const unlabelled = changed("client list", "output", labels, omitted("label"));
    expect({
      removedRequired: judged(base, changed("status show", "output", ["required"], set([]))),
      removedOptional: judged(base, unlabelled),
      renamed: judged(base, changed("client list", "output", [...labels, "displayName"], set({ type: "string" }), unlabelled)),
      requiredInput: judged(base, required),
      narrowedEnum: judged(modes(["light", "dark"]), modes(["light"])),
      writes: judged(base, changed("client list", "effect", [], set(null))),
      opened: judged(base, exposed("client group", "desktopControl")),
      closed: judged(base, exposed("client list", "none")),
      removed: judged(base, Object.fromEntries(Object.entries(base).filter(([name]) => name !== "client list"))),
    }).toEqual({
      removedRequired: ['"status show" breaks: the candidate returns an output the base does not at /output/required: the other side requires version.'],
      removedOptional: ['"client list" breaks: the candidate drops the output field /output/properties/profiles/items/properties/label.'],
      renamed: ['"client list" breaks: the candidate drops the output field /output/properties/profiles/items/properties/label.'],
      requiredInput: ['"settings set" breaks: the candidate refuses an input the base accepts at /input/required: the other side requires verbose.'],
      narrowedEnum: ['"settings set" breaks: the candidate refuses an input the base accepts at /input/properties/mode: the other side refuses the value "dark".'],
      writes: ['"client list" breaks: the action now writes.'],
      opened: ['"client group" breaks: its MCP exposure changes from none to desktopControl.'],
      closed: ['"client list" breaks: its MCP exposure changes from desktopControl to none.'],
      removed: ['"client list" breaks: the action is gone.'],
    });
  });

  test("a narrowed enum in a union and a changed pattern break", () => {
    const tagged = (values: ReadonlyArray<string>) => changed("settings show", "input", ["properties", "effectiveFor", "anyOf", "0", "properties", "_tag", "enum"], set(values));
    expect({
      narrowedUnion: judged(tagged(["group", "client"]), tagged(["group"])),
      pattern: judged(base, changed("client group", "input", ["properties", "id", "pattern"], set("^[a-z]+$"))),
    }).toEqual({
      narrowedUnion: ['"settings show" breaks: the candidate refuses an input the base accepts at /input/properties/effectiveFor/anyOf/0/properties/_tag: the other side refuses the value "client".'],
      pattern: ['"client group" breaks: the comparison is inconclusive at /input/properties/id: the comparator does not read pattern.'],
    });
  });

  test("a changed definition behind an unread keyword and a recursive schema break as inconclusive", () => {
    const tupled = (pattern: string) =>
      changed("schema", "input", ["$defs", "Filter"], set({ type: "string", pattern }), changed("schema", "input", ["properties", "filter"], set({ type: "array", prefixItems: [{ $ref: "#/$defs/Filter" }, { type: "boolean" }], minItems: 2, maxItems: 2 })));
    const mapped = (pattern: string) =>
      changed("schema", "input", ["$defs", "Filter"], set({ type: "string", pattern }), changed("schema", "input", ["properties", "filter"], set({ type: "object", patternProperties: { "^[a-z]+$": { $ref: "#/$defs/Filter" } }, additionalProperties: false })));
    const tree = (name: Json) =>
      changed("status show", "output", ["$defs", "Node"], set({ type: "object", properties: { name, children: { type: "array", items: { $ref: "#/$defs/Node" } } }, required: ["name", "children"], additionalProperties: false }), changed("status show", "output", ["properties", "tree"], set({ $ref: "#/$defs/Node" })));
    expect({
      tuple: judged(tupled("^[a-z0-9]+$"), tupled("^[a-z]+$")),
      map: judged(mapped("^[a-z0-9]+$"), mapped("^[a-z]+$")),
      unchangedTree: judged(tree({ type: "string" }), tree({ type: "string" })),
      changedTree: judged(tree({ type: "string" }), tree({ type: "string", enum: ["root"] })),
    }).toEqual({
      tuple: ['"schema" breaks: the comparison is inconclusive at /input/properties/filter: the comparator does not read prefixItems.'],
      map: ['"schema" breaks: the comparison is inconclusive at /input/properties/filter: the comparator does not read patternProperties.'],
      unchangedTree: [],
      changedTree: ['"status show" breaks: the comparison is inconclusive at /output: the comparator does not finish on this recursive schema.'],
    });
  });

  test("optional inputs, output fields, union members, a removed output alternative, a new action, a write that turns read and a base without an MCP exposure pass", () => {
    const statusShow = base["status show"];
    if (statusShow === undefined) throw new Error('The snapshot has no action "status show".');
    const alternatives = ["properties", "effective", "anyOf"];
    const described = changed("settings show", "output", ["properties", "effective", "description"], set("Availability"));
    const mode = (schema: Json) => changed("settings set", "input", ["properties", "mode"], set(schema));
    expect({
      optionalInput: judged(base, changed("settings show", "input", ["properties", "verbose"], set({ type: "boolean" }))),
      patternedInput: judged(base, changed("schema", "input", ["properties", "profile"], set(patterned))),
      outputField: judged(base, changed("status show", "output", ["properties", "build"], set(patterned))),
      unionField: judged(base, changed("settings show", "output", [...alternatives, "0", "properties", "detail"], set({ type: "string" }))),
      removedAlternative: judged(base, changed("settings show", "output", alternatives, (present) => (Array.isArray(present) ? present.slice(1) : []))),
      annotatedUnion: judged(described, changed("settings show", "output", [...alternatives, "0", "properties", "detail"], set({ type: "string" }), described)),
      widenedEnum: judged(mode({ anyOf: [{ type: "string", enum: ["light"] }] }), mode({ type: "string", enum: ["light", "dark"] })),
      newAction: judged(base, { ...base, "status trace": statusShow }),
      reads: judged(base, changed("settings set", "effect", [], set(null))),
      unrecorded: judged(exposed("client group", undefined), base),
    }).toEqual({ optionalInput: [], patternedInput: [], outputField: [], unionField: [], removedAlternative: [], annotatedUnion: [], widenedEnum: [], newAction: [], reads: [], unrecorded: [] });
  });

  test("breaking accepts a named change only between the two digests it records", () => {
    const writes = changed("client list", "effect", [], set(null));
    const required = changed("schema", "input", ["required"], appended("action"));
    const accepted = { base: digestOf(base), candidate: digestOf(writes), names: ["client list"] };
    const elsewhere = changed("settings show", "input", ["properties", "verbose"], set({ type: "boolean" }));
    expect({
      bound: judged(base, writes, accepted),
      otherBase: judged(elsewhere, changed("client list", "effect", [], set(null), elsewhere), accepted),
      otherCandidate: judged(base, required, { ...accepted, names: ["schema"] }),
      otherName: judged(base, writes, { ...accepted, names: ["settings set"] }),
    }).toEqual({
      bound: [],
      otherBase: ['"client list" breaks: the action now writes.'],
      otherCandidate: ['"schema" breaks: the candidate refuses an input the base accepts at /input/required: the other side requires action.'],
      otherName: ['"client list" breaks: the action now writes.', '"breaking" names "settings set", and that action has no breaking change.'],
    });
  });

  test("a check that JSON Schema loses refuses the snapshot and names the field and the exact form", () => {
    const probe = group(
      action("probe show", {
        description: "Shows a probe.",
        effect: "read",
        mcp: "none",
        payload: Schema.Struct({ ratio: Schema.Number.check(Schema.isGreaterThan(0)) }),
        success: Schema.Struct({ name: Schema.String.check(Schema.isMinLength(3)) }),
        error: CatalogError,
      }),
    );
    expect(() => currentActions(probe.requests)).toThrow(
      [
        "The snapshot would lose these checks:",
        "probe show input /ratio: a check on Schema.Number does not reach JSON Schema; declare the field as Schema.Finite or Schema.Int",
        "probe show output /name: effect/schema/isMinLength reaches JSON Schema only approximately; use isMinCodePoints, isMaxCodePoints or isBetweenCodePoints",
      ].join("\n"),
    );
    const even = Schema.makeFilter((value: number) => value % 2 === 0);
    const Item = Schema.Struct({ size: Schema.Number.check(Schema.isLessThan(9)) }).annotate({ identifier: "Item" });
    const positive = Schema.isGreaterThan(0);
    const above = Schema.makeFilter((value: number) => value > 0, { toJsonSchema: () => ({ exclusiveMinimum: 0 }) });
    expect({
      lossy: lossesOf(
        Schema.Struct({
          ratio: Schema.Number.check(Schema.isGreaterThan(0)),
          name: Schema.String.check(Schema.isMinLength(3)),
          code: Schema.String.check(Schema.isPattern(/^a/)),
          even: Schema.Finite.check(even),
          items: Schema.Array(Item),
          parsed: Schema.NumberFromString.check(Schema.isInt()),
          stamp: Schema.DateTimeUtcFromString.check(Schema.makeFilter((at) => at.epochMilliseconds > 0)),
          later: Schema.NumberFromString.check(Schema.isInt()).pipe(Schema.decodeTo(Schema.Number)),
          text: Schema.FiniteFromString,
          raw: Schema.Number.check(positive),
          custom: Schema.Number.check(above),
          safe: Schema.Finite.check(positive, above),
          flipped: Schema.flip(Schema.Array(Schema.String).check(Schema.isMinLength(1))),
        }),
      ),
      exact: lossesOf(
        Schema.Struct({
          ratio: Schema.Finite.check(Schema.isGreaterThan(0)),
          count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
          name: Schema.String.check(Schema.isBetweenCodePoints(3, 10)),
          code: Schema.String.check(Schema.isPattern(/^a/u)),
          plain: Schema.Number,
          filled: Schema.NonEmptyString,
          list: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
          usedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
          value: Schema.Finite,
        }),
      ),
    }).toEqual({
      lossy: [
        "/ratio: a check on Schema.Number does not reach JSON Schema; declare the field as Schema.Finite or Schema.Int",
        "/name: effect/schema/isMinLength reaches JSON Schema only approximately; use isMinCodePoints, isMaxCodePoints or isBetweenCodePoints",
        "/code: effect/schema/isPattern reaches JSON Schema only approximately; give the RegExp the u flag and no flags other than d, g or y",
        "/even: a filter without a JSON Schema form does not reach JSON Schema; use a built-in check",
        "/items/size: a check on Schema.Number does not reach JSON Schema; declare the field as Schema.Finite or Schema.Int",
        "/parsed: a check on the decoded side of a transformation does not reach JSON Schema; check the encoded side",
        "/stamp: a filter without a JSON Schema form does not reach JSON Schema; use a built-in check",
        "/later: a check on the decoded side of a transformation does not reach JSON Schema; check the encoded side",
        "/text: a check on the decoded side of a transformation does not reach JSON Schema; check the encoded side",
        "/raw: a check on Schema.Number does not reach JSON Schema; declare the field as Schema.Finite or Schema.Int",
        "/custom: a check on Schema.Number does not reach JSON Schema; declare the field as Schema.Finite or Schema.Int",
        "/flipped: a check under Schema.flip does not reach JSON Schema; check the schema without Schema.flip",
      ],
      exact: [],
    });
  });
});
