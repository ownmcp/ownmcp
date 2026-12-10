import { describe, expect, test } from "bun:test";
import type { Json } from "../packages/format/source.ts";
import { type Action, type Actions, at, currentActions, decodeSnapshot, digestOf, isObject, render, type Snapshot, snapshotFile, verdict } from "../scripts/action-schema.ts";

const committed = decodeSnapshot(await Bun.file(snapshotFile).text());

const base: Actions = committed.actions;

const changed = (name: string, change: (action: Action) => Action): Actions => {
  const action = base[name];
  if (action === undefined) throw new Error(`The snapshot has no action "${name}".`);
  return { ...base, [name]: change(action) };
};

const replacedAt = (value: Json | undefined, [head, ...rest]: ReadonlyArray<string>, replace: (present: Json | undefined) => Json): Json => {
  if (head === undefined) return replace(value);
  if (Array.isArray(value)) return value.map((item, index) => (String(index) === head ? replacedAt(item, rest, replace) : item));
  return { ...(isObject(value) ? value : {}), [head]: replacedAt(at(value, head), rest, replace) };
};

const withSchema = (name: string, side: "input" | "output", path: ReadonlyArray<string>, replace: (present: Json | undefined) => Json) =>
  changed(name, (action) => {
    const replaced = replacedAt(action[side], path, replace);
    if (!isObject(replaced)) throw new Error(`The ${side} of "${name}" is no object.`);
    return { ...action, [side]: replaced };
  });

const withInput = (name: string, property: string, schema: Json, required = false) => {
  const added = withSchema(name, "input", ["properties", property], () => schema);
  const action = added[name];
  return required && action !== undefined ? { ...added, [name]: { ...action, input: { ...action.input, required: [...(Array.isArray(action.input.required) ? action.input.required : []), property] } } } : added;
};

const judged = (before: Actions, after: Actions, breaking?: Snapshot["breaking"]) => verdict({ actions: before }, { actions: after, ...(breaking === undefined ? {} : { breaking }) });

describe("the action schema snapshot", () => {
  test("api/actions.json holds the output of its generator", async () => {
    expect(await Bun.file(snapshotFile).text()).toBe(render({ ...committed, actions: currentActions() }));
  });

  test("a removed output field, a new required input, a narrowed input enum, a new write effect and a removed action each break", () => {
    const enumBase = withInput("settings set", "mode", { type: "string", enum: ["light", "dark"] });
    const outputless = withSchema("status show", "output", ["required"], () => []);
    expect({
      removedField: judged(base, outputless),
      requiredInput: judged(base, withInput("settings set", "verbose", { type: "boolean" }, true)),
      narrowedEnum: judged(enumBase, withInput("settings set", "mode", { type: "string", enum: ["light"] })),
      writes: judged(base, changed("client list", (action) => ({ ...action, effect: "write" }))),
      removed: judged(base, Object.fromEntries(Object.entries(base).filter(([name]) => name !== "client list"))),
    }).toEqual({
      removedField: ['"status show" breaks: the candidate returns an output the base does not at /output/required: the other side requires version.'],
      requiredInput: ['"settings set" breaks: the candidate refuses an input the base accepts at /input/required: the other side requires verbose.'],
      narrowedEnum: ['"settings set" breaks: the candidate refuses an input the base accepts at /input/properties/mode: the other side refuses the value "dark".'],
      writes: ['"client list" breaks: the action now writes.'],
      removed: ['"client list" breaks: the action is gone.'],
    });
  });

  test("a change under a keyword the comparator does not read breaks as inconclusive", () => {
    const tagged = (tags: ReadonlyArray<string>) => withSchema("settings show", "input", ["properties", "effectiveFor", "anyOf", "0", "properties", "_tag", "enum"], () => tags);
    const patterned = withSchema("client group", "input", ["properties", "id", "pattern"], () => "^[a-z]+$");
    expect({ narrowedUnion: judged(tagged(["group", "client"]), tagged(["group"])), pattern: judged(base, patterned) }).toEqual({
      narrowedUnion: ['"settings show" breaks: the comparison is inconclusive at /input/properties/effectiveFor: the comparator does not read anyOf, pattern.'],
      pattern: ['"client group" breaks: the comparison is inconclusive at /input/properties/id: the comparator does not read pattern.'],
    });
  });

  test("an optional input, a new output field, a new action and a write that turns read pass", () => {
    const statusShow = base["status show"];
    if (statusShow === undefined) throw new Error('The snapshot has no action "status show".');
    expect({
      optionalInput: judged(base, withInput("settings show", "verbose", { type: "boolean" })),
      newOutputField: judged(base, withSchema("status show", "output", ["properties", "build"], () => ({ type: "string" }))),
      newAction: judged(base, { ...base, "status trace": statusShow }),
      reads: judged(base, changed("settings set", (action) => ({ ...action, effect: "read" }))),
    }).toEqual({ optionalInput: [], newOutputField: [], newAction: [], reads: [] });
  });

  test("breaking accepts a named change only against the base whose digest it records", () => {
    const after = changed("client list", (action) => ({ ...action, effect: "write" }));
    expect({
      bound: judged(base, after, { base: digestOf(base), names: ["client list"] }),
      otherBase: judged(base, after, { base: digestOf(after), names: ["client list"] }),
      otherName: judged(base, after, { base: digestOf(base), names: ["settings set"] }),
    }).toEqual({
      bound: [],
      otherBase: ['"client list" breaks: the action now writes.'],
      otherName: ['"client list" breaks: the action now writes.', '"breaking" names "settings set", and that action has no breaking change.'],
    });
  });
});
