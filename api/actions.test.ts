import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { Schema } from "effect";
import { action, group } from "../packages/actions/registry.ts";
import { CatalogError } from "../packages/contracts/errors.ts";
import { resolve } from "../packages/format/inclusion.ts";
import type { Json } from "../packages/format/source.ts";
import { type Action, type Actions, at, currentActions, decodeSnapshot, isObject, lossesOf, render, review, snapshotFile, snapshotPath, verdict } from "../scripts/action-schema.ts";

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

const itemsOf = (value: Json | undefined): ReadonlyArray<Json> => (Array.isArray(value) ? value : []);

const nodesIn = (value: Json): ReadonlyArray<Json> => [value, ...(isObject(value) ? Object.values(value) : itemsOf(value)).flatMap(nodesIn)];

const hidesAForm = ({ output }: Action) => {
  const definitions = at(output, "$defs");
  const resolved = (schema: Json) => resolve(schema, isObject(definitions) ? definitions : {});
  const formsOf = (schema: Json): ReadonlyArray<Json> => {
    const union = at(resolved(schema), "anyOf");
    return union === undefined ? [resolved(schema)] : itemsOf(union).flatMap(formsOf);
  };
  const valuesAt = (form: Json, field: string) => itemsOf(at(resolved(at(at(form, "properties"), field) ?? true), "enum"));
  const hides = (first: Json, later: Json) =>
    at(first, "properties") !== undefined &&
    itemsOf(at(first, "required")).every((name) => {
      const field = String(name);
      const [left, right] = [valuesAt(first, field), valuesAt(later, field)];
      return at(at(later, "properties"), field) !== undefined && (left.length === 0 || right.length === 0 || left.some((value) => right.includes(value)));
    });
  return nodesIn(output).some((node) => {
    const forms = at(node, "anyOf") === undefined ? [] : formsOf(node);
    return forms.some((first, index) => forms.slice(index + 1).some((later) => at(later, "properties") !== undefined && hides(first, later)));
  });
};

const labels = ["properties", "profiles", "items", "properties"];

const patterned = { type: "string", pattern: "^[a-z]+$" };

const gone = (name: string) => `"${name}" breaks: the action is gone.`;

const unaccepted = (name: string, release: string) =>
  `::error file=api/actions.json::${gone(name)} No file accepts this break. api/breaks/${release}/<number of the pull request>.txt is missing, and bun scripts/action-schema.ts --accept <number> writes it.`;

const throwaway = async (
  use: (repository: { readonly root: string; readonly commit: (...removed: ReadonlyArray<string>) => Promise<void>; readonly tag: (name: string) => Promise<unknown>; readonly compare: () => Promise<{ readonly exitCode: number; readonly marks: ReadonlyArray<string> }>; readonly accept: (number: string) => Promise<string>; readonly files: () => Promise<{ readonly [file: string]: string }> }) => Promise<void>,
) => {
  const root = await mkdtemp(join(tmpdir(), "action-schema-"));
  try {
    const statusShow = base["status show"];
    if (statusShow === undefined) throw new Error('The snapshot has no action "status show".');
    const git = (...args: ReadonlyArray<string>) => $`git ${args}`.cwd(root).quiet();
    const schema = (...args: ReadonlyArray<string>) => $`${process.execPath} ${join(import.meta.dir, "../scripts/action-schema.ts")} ${args}`.cwd(root).quiet();
    await git("init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["tag.gpgsign", "false"], ["core.autocrlf", "false"], ["uploadpack.allowAnySHA1InWant", "true"]] as const) await git("config", key, value);
    await git("remote", "add", "origin", root);
    await use({
      root,
      commit: async (...removed) => {
        await Bun.write(join(root, snapshotPath), render({ actions: { ...base, ...Object.fromEntries(removed.map((name) => [name, statusShow])) } }));
        await git("add", snapshotPath);
        await git("commit", "-q", "-m", "snapshot");
      },
      tag: (name) => git("tag", name),
      compare: async () => {
        const { exitCode, stdout } = await schema("--compare").nothrow();
        return { exitCode, marks: stdout.toString().split("\n").filter((line) => line.startsWith("::")) };
      },
      accept: (number) => schema("--accept", number).text(),
      files: async () => {
        const listed = (await Array.fromAsync(new Bun.Glob("*/*.txt").scan(join(root, "api/breaks")))).map((file) => file.replaceAll("\\", "/")).sort();
        return Object.fromEntries(await Promise.all(listed.map(async (file) => [file, await Bun.file(join(root, "api/breaks", file)).text()] as const)));
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("the action schema snapshot", () => {
  test("api/actions.json holds the output of its generator", async () => {
    expect(await Bun.file(snapshotFile).text()).toBe(render({ actions: currentActions() }));
  });

  test("no answer has a smaller form before a larger one, which a client that leaves out unknown fields would read in its place", () => {
    const form = (...fields: ReadonlyArray<string>) => ({ type: "object", properties: Object.fromEntries(fields.map((field) => [field, { type: "string" }])), required: fields });
    const shown = (...forms: ReadonlyArray<Json>) => changed("status show", "output", ["anyOf"], set(forms));
    const hiding = (from: Actions) => Object.entries(from).flatMap(([name, action]) => (hidesAForm(action) ? [name] : []));
    expect({
      now: hiding(currentActions()),
      smallerFirst: hiding(shown(form("version"), form("version", "state"))),
      largerFirst: hiding(shown(form("version", "state"), form("version"))),
    }).toEqual({ now: [], smallerFirst: ["status show"], largerFirst: [] });
  });

  test("a removed or renamed output field, a new required input, a narrowed enum, a new write effect, a changed MCP exposure and a removed action each break", () => {
    const required = changed("settings set", "input", ["required"], appended("verbose"), changed("settings set", "input", ["properties", "verbose"], set({ type: "boolean" })));
    const modes = (values: ReadonlyArray<string>) => changed("settings set", "input", ["properties", "mode"], set({ type: "string", enum: values }));
    const unlabelled = changed("client list", "output", labels, omitted("label"));
    expect({
      removedRequired: verdict(base, changed("status show", "output", ["required"], set([]))),
      removedOptional: verdict(base, unlabelled),
      renamed: verdict(base, changed("client list", "output", [...labels, "displayName"], set({ type: "string" }), unlabelled)),
      requiredInput: verdict(base, required),
      narrowedEnum: verdict(modes(["light", "dark"]), modes(["light"])),
      writes: verdict(base, changed("client list", "effect", [], set(null))),
      opened: verdict(base, exposed("client group", "desktopControl")),
      closed: verdict(base, exposed("client list", "none")),
      removed: verdict(base, Object.fromEntries(Object.entries(base).filter(([name]) => name !== "client list"))),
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
      narrowedUnion: verdict(tagged(["group", "client"]), tagged(["group"])),
      pattern: verdict(base, changed("client group", "input", ["properties", "id", "pattern"], set("^[a-z]+$"))),
    }).toEqual({
      narrowedUnion: ['"settings show" breaks: the candidate refuses an input the base accepts at /input/properties/effectiveFor/anyOf/0/properties/_tag: the other side refuses the value "client".'],
      pattern: ['"client group" breaks: the comparison is inconclusive at /input/properties/id: the comparator does not read pattern.'],
    });
  });

  test("a field that takes no value may take one later, and a field that loses every value breaks", () => {
    const nothing = { not: {} };
    const field = (side: "input" | "output", schema: Json) => changed("status show", side, ["properties", "build"], set(schema));
    const between = (side: "input" | "output", before: Json, after: Json) => verdict(field(side, before), field(side, after)).map((line) => line.replace('"status show" breaks: ', ""));
    expect({
      inputOpens: between("input", nothing, patterned),
      inputOpensToAny: between("input", nothing, {}),
      inputCloses: between("input", { type: "string" }, nothing),
      inputClosesFromAny: between("input", {}, nothing),
      outputCloses: between("output", patterned, nothing),
      outputOpens: between("output", nothing, { type: "string" }),
      outputNeverHeld: verdict(field("output", nothing), base),
      anotherNot: between("input", { not: { type: "string" } }, patterned),
      besideAnotherKeyword: between("input", { ...nothing, type: "string" }, { type: "string" }),
    }).toEqual({
      inputOpens: [],
      inputOpensToAny: [],
      inputCloses: ["the candidate refuses an input the base accepts at /input/properties/build: the other side admits no value here."],
      inputClosesFromAny: ["the candidate refuses an input the base accepts at /input/properties/build: one side admits any value."],
      outputCloses: ["the candidate drops the output field /output/properties/build."],
      outputOpens: ["the candidate returns an output the base does not at /output/properties/build: the other side admits no value here."],
      outputNeverHeld: [],
      anotherNot: [
        ...["null", "boolean", "integer", "number", "array", "object"].map((type) => `the candidate refuses an input the base accepts at /input/properties/build/type: the other side refuses every ${type}.`),
        "the comparison is inconclusive at /input/properties/build: the comparator does not read not, pattern.",
      ],
      besideAnotherKeyword: ["the comparison is inconclusive at /input/properties/build: the comparator does not read not."],
    });
  });

  test("a list with an open kind takes new kinds and new names, and a changed, lost or hidden known kind breaks", () => {
    const list = ["properties", "attempts", "items", "anyOf"];
    const kinds = itemsOf(list.reduce((schema: Json | undefined, name) => at(schema, name), base["activity device"]?.output));
    const kindOf = (action: string) => kinds.findIndex((kind) => itemsOf(at(at(at(kind, "properties"), "action"), "enum")).includes(action));
    const [pause, settings, open] = [kindOf("account pause"), kindOf("settings set"), kinds.at(-1) ?? true];
    const edited = (index: number, path: ReadonlyArray<string>, replace: (present: Json | undefined) => Json, from: Actions = base) => changed("activity device", "output", [...list, String(index), ...path], replace, from);
    const listed = (...forms: ReadonlyArray<Json>) => changed("activity device", "output", list, set(forms));
    const renamed = replacedAt(kinds[pause], ["properties", "action", "enum"], set(["account rename"]));
    const breaks = (candidate: Actions) => verdict(base, candidate).map((line) => line.replace('"activity device" breaks: ', ""));
    const place = "/output/properties/attempts/items";
    const known = kinds.slice(0, -1);
    expect({
      newKind: breaks(listed(...known, renamed, open)),
      newSetting: breaks(edited(settings, ["properties", "target", "anyOf", "0", "enum"], appended("theme"))),
      lostField: breaks(edited(pause, ["required"], (present) => itemsOf(present).filter((name) => name !== "target"), edited(pause, ["properties"], omitted("target")))),
      otherType: breaks(edited(pause, ["properties", "target"], set({ type: "number" }))),
      lostKind: breaks(listed(...known.filter((_, index) => index !== pause), open)),
      secondOpen: breaks(listed(replacedAt(open, ["properties", "note"], set({ type: "string" })), ...kinds)),
      closed: breaks(listed(...known)),
    }).toEqual({
      newKind: [],
      newSetting: [],
      lostField: [`the candidate returns an output the base does not at ${place}/anyOf/${pause}/required: the other side requires target.`],
      otherType: [`the candidate returns an output the base does not at ${place}/anyOf/${pause}/properties/target/type: the other side refuses every number.`],
      lostKind: [`the candidate drops the kind "account pause" at ${place}.`],
      secondOpen: [`the candidate needs one alternative with any action, as the last one, at ${place}.`],
      closed: [`the candidate needs one alternative with any action, as the last one, at ${place}.`],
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
      tuple: verdict(tupled("^[a-z0-9]+$"), tupled("^[a-z]+$")),
      map: verdict(mapped("^[a-z0-9]+$"), mapped("^[a-z]+$")),
      unchangedTree: verdict(tree({ type: "string" }), tree({ type: "string" })),
      changedTree: verdict(tree({ type: "string" }), tree({ type: "string", enum: ["root"] })),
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
      optionalInput: verdict(base, changed("settings show", "input", ["properties", "verbose"], set({ type: "boolean" }))),
      patternedInput: verdict(base, changed("schema", "input", ["properties", "profile"], set(patterned))),
      outputField: verdict(base, changed("status show", "output", ["properties", "build"], set(patterned))),
      unionField: verdict(base, changed("settings show", "output", [...alternatives, "0", "properties", "detail"], set({ type: "string" }))),
      removedAlternative: verdict(base, changed("settings show", "output", alternatives, (present) => (Array.isArray(present) ? present.slice(1) : []))),
      annotatedUnion: verdict(described, changed("settings show", "output", [...alternatives, "0", "properties", "detail"], set({ type: "string" }), described)),
      widenedEnum: verdict(mode({ anyOf: [{ type: "string", enum: ["light"] }] }), mode({ type: "string", enum: ["light", "dark"] })),
      newAction: verdict(base, { ...base, "status trace": statusShow }),
      reads: verdict(base, changed("settings set", "effect", [], set(null))),
      unrecorded: verdict(exposed("client group", undefined), base),
    }).toEqual({ optionalInput: [], patternedInput: [], outputField: [], unionField: [], removedAlternative: [], annotatedUnion: [], widenedEnum: [], newAction: [], reads: [], unrecorded: [] });
  });

  test("a break against the newest release fails the comparison, and before the first release a break against the first parent is a notice", () =>
    throwaway(async ({ commit, tag, compare }) => {
      await commit("only parent");
      await commit("head");
      const unreleased = await compare();
      for (const [version, removed] of [["v0.10.0-rc.1", "candidate"], ["v0.10.0", "newest"], ["v0.9.0", "older"]] as const) {
        await commit(removed);
        await tag(version);
      }
      expect({ unreleased, released: await compare() }).toEqual({
        unreleased: { exitCode: 0, marks: ['::notice file=api/actions.json::"only parent" breaks: the action is gone.'] },
        released: { exitCode: 1, marks: [unaccepted("newest", "v0.10.0")] },
      });
    }));

  test("the accept command writes the missing lines, removes stale ones, and the files hold until the next release", () =>
    throwaway(async ({ root, commit, tag, compare, accept, files }) => {
      const place = (file: string, ...names: ReadonlyArray<string>) => Bun.write(join(root, "api/breaks", file), names.map((name) => `${gone(name)}\n`).join(""));
      await commit("first", "second");
      for (const version of ["v0.1.0", "v0.2.0"]) await tag(version);
      await Promise.all([place("v0.1.0/5.txt", "stale"), place("v0.2.0/6.txt", "stale"), place("v0.2.0/7.txt", "first", "stale")]);
      const red = await compare();
      const said = await accept("8");
      const accepted = { said: said.split("\n"), files: await files(), ...(await compare()) };
      await place("v0.2.0/9.txt", "stale");
      const needless = await compare();
      await commit("first");
      await tag("v0.3.0");
      const stale = (file: string) => `::error file=api/breaks/${file}::No action has this break since v0.2.0: ${gone("stale")}`;
      expect({ red, accepted, needless, later: await compare() }).toEqual({
        red: { exitCode: 1, marks: [unaccepted("second", "v0.2.0"), stale("v0.2.0/6.txt"), stale("v0.2.0/7.txt")] },
        accepted: {
          said: [
            "Removed from api/breaks/v0.2.0/6.txt, because no action has these breaks now:",
            gone("stale"),
            "Removed from api/breaks/v0.2.0/7.txt, because no action has these breaks now:",
            gone("stale"),
            "api/breaks/v0.2.0/8.txt accepts:",
            gone("second"),
            "",
          ],
          files: { "v0.1.0/5.txt": `${gone("stale")}\n`, "v0.2.0/7.txt": `${gone("first")}\n`, "v0.2.0/8.txt": `${gone("second")}\n` },
          exitCode: 0,
          marks: [],
        },
        needless: { exitCode: 1, marks: [stale("v0.2.0/9.txt")] },
        later: { exitCode: 1, marks: [unaccepted("first", "v0.3.0")] },
      });
    }));

  test("a file accepts the exact break it names, in any order with other files, and a line without a break is wrong", () => {
    const optionalId = changed("client list", "output", ["properties", "profiles", "items", "required"], set(["desktopControl"]));
    const [first = "", second = "", ...others] = verdict(base, changed("client list", "output", labels, omitted("label"), optionalId));
    const releases = ["v0.2.0", "v0.1.0"];
    const judged = (...files: ReadonlyArray<readonly [name: string, text: string]>) => review([first, second], new Map(files.map(([name, text]) => [`api/breaks/${name}`, text])), releases);
    expect({
      actions: [first, second, ...others].map((line) => line.split(" breaks: ")[0]),
      both: judged(["v0.2.0/7.txt", first], ["v0.2.0/8.txt", second]),
      turned: judged(["v0.2.0/8.txt", second], ["v0.2.0/7.txt", first]),
      sameAction: judged(["v0.2.0/7.txt", first]),
      unused: judged(["v0.2.0/7.txt", `${first}\n${second}\n${gone("client list")}\n`]).wrong,
      empty: judged(["v0.2.0/7.txt", "\n"]).wrong,
      older: judged(["v0.1.0/7.txt", `${first}\n${second}\n`]),
      unknown: judged(["v0.3.0/7.txt", first]),
      unnumbered: judged(["v0.2.0/labels.txt", first]),
    }).toEqual({
      actions: ['"client list"', '"client list"'],
      both: { missing: [], wrong: [] },
      turned: { missing: [], wrong: [] },
      sameAction: { missing: [second], wrong: [] },
      unused: [{ file: "api/breaks/v0.2.0/7.txt", reason: `No action has this break since v0.2.0: ${gone("client list")}` }],
      empty: [{ file: "api/breaks/v0.2.0/7.txt", reason: "The file accepts no break. Delete it." }],
      older: { missing: [first, second], wrong: [] },
      unknown: { missing: [first, second], wrong: [{ file: "api/breaks/v0.3.0/7.txt", reason: "v0.3.0 is no release. The newest one is v0.2.0." }] },
      unnumbered: { missing: [first, second], wrong: [{ file: "api/breaks/v0.2.0/labels.txt", reason: "The name has another form than api/breaks/v0.2.0/<number of the pull request>.txt." }] },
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
