import { createHash } from "node:crypto";
import { $ } from "bun";
import { JsonPointer, Schema } from "effect";
import { actions, effectOf } from "../packages/actions/registry.ts";
import { type Gap, type Located, within } from "../packages/format/inclusion.ts";
import type { Json } from "../packages/format/source.ts";

type JsonObject = { readonly [name: string]: Json };

const JsonSchemaDocument = Schema.Record(Schema.String, Schema.Json);

const ActionSchema = Schema.Struct({ effect: Schema.Literals(["read", "write"]), input: JsonSchemaDocument, output: JsonSchemaDocument });

const SnapshotSchema = Schema.Struct({
  actions: Schema.Record(Schema.String, ActionSchema),
  breaking: Schema.optionalKey(Schema.Struct({ base: Schema.String, names: Schema.Array(Schema.String) })),
});

export type Action = typeof ActionSchema.Type;

export type Snapshot = typeof SnapshotSchema.Type;

export type Actions = Snapshot["actions"];

export const decodeSnapshot = (text: string) => Schema.decodeUnknownSync(SnapshotSchema)(JSON.parse(text));

export interface Break {
  readonly action: string;
  readonly reason: string;
}

export const snapshotPath = "api/actions.json";

export const snapshotFile = new URL(`../${snapshotPath}`, import.meta.url);

const documentOf = (schema: Schema.Top): JsonObject => {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  return Schema.decodeUnknownSync(JsonSchemaDocument)(Object.keys(definitions).length === 0 ? root : { ...root, $defs: definitions });
};

export const currentActions = (): Actions =>
  Object.fromEntries([...actions.requests].map(([name, rpc]) => [name, { effect: effectOf(rpc), input: documentOf(rpc.payloadSchema), output: documentOf(rpc.successSchema) }]));

export const render = (snapshot: Snapshot) => `${JSON.stringify(snapshot, null, 2)}\n`;

export const digestOf = (actions: Actions) => `sha256:${createHash("sha256").update(JSON.stringify(actions)).digest("hex")}`;

export const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const located = ({ $defs, ...schema }: JsonObject): Located => ({ schema, definitions: isObject($defs) ? $defs : {} });

const pointer = (path: ReadonlyArray<string>) => path.map((token) => `/${JsonPointer.escapeToken(token)}`).join("");

const described = (side: "input" | "output", what: string) => (gap: Gap) => `${what} at /${side}${pointer(gap.path)}: ${gap.reason}`;

const inconclusive = (gap: Gap) => gap.inconclusive === true;

const read = new Set(["$ref", "$defs", "type", "properties", "required", "additionalProperties", "items", "enum", "const", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "title", "description", "examples", "default"]);

const schemaMaps = new Set(["properties", "$defs", "patternProperties"]);

const schemaLists = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

const schemaSlots = new Set(["items", "additionalProperties", "not", "propertyNames"]);

const subschemas = (name: string, value: Json): ReadonlyArray<Json> =>
  schemaMaps.has(name) && isObject(value) ? Object.values(value) : schemaLists.has(name) && Array.isArray(value) ? value : schemaSlots.has(name) ? [value] : [];

const unreadIn = (schema: Json | undefined): ReadonlyArray<string> =>
  isObject(schema) ? [...new Set(Object.entries(schema).flatMap(([name, value]) => [...(read.has(name) ? [] : [name]), ...subschemas(name, value).flatMap(unreadIn)]))] : [];

const openedSchema = (schema: Json): Json => (isObject(schema) ? opened(schema) : schema);

const opened = (schema: JsonObject): JsonObject =>
  Object.fromEntries(
    Object.entries(schema).flatMap(([name, value]) =>
      name === "additionalProperties" && value === false
        ? []
        : [[name, schemaMaps.has(name) && isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, openedSchema(item)])) : schemaLists.has(name) && Array.isArray(value) ? value.map(openedSchema) : schemaSlots.has(name) ? openedSchema(value) : value]],
    ),
  );

const members = (base: Json | undefined, candidate: Json | undefined) => [...new Set([...Object.keys(isObject(base) ? base : {}), ...Object.keys(isObject(candidate) ? candidate : {})])];

export const at = (value: Json | undefined, name: string) => (isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined);

const unreadChanges = (base: Json | undefined, candidate: Json | undefined, path: ReadonlyArray<string>): ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly keywords: ReadonlyArray<string> }> => {
  if (Bun.deepEquals(base, candidate, true)) return [];
  const own = members(base, candidate).filter((name) => !read.has(name));
  if (own.length > 0 || !isObject(base) || !isObject(candidate)) {
    const keywords = [...new Set([...unreadIn(base), ...unreadIn(candidate)])];
    return keywords.length === 0 ? [] : [{ path, keywords }];
  }
  return [
    ...["properties", "$defs"].flatMap((map) => members(at(base, map), at(candidate, map)).flatMap((name) => unreadChanges(at(at(base, map), name), at(at(candidate, map), name), [...path, map, name]))),
    ...["items", "additionalProperties"].flatMap((name) => unreadChanges(at(base, name), at(candidate, name), [...path, name])),
  ];
};

const unread = (side: "input" | "output", before: Action, after: Action) =>
  unreadChanges(before[side], after[side], []).map(({ path, keywords }) => `the comparison is inconclusive at /${side}${pointer(path)}: the comparator does not read ${keywords.join(", ")}`);

const changesOf = (before: Action, after: Action): ReadonlyArray<string> => {
  const [input, output] = [{ base: located(before.input), candidate: located(after.input) }, { base: located(before.output), open: located(opened(before.output)), candidate: located(after.output) }];
  return [
    ...(before.effect === "read" && after.effect === "write" ? ["the action now writes"] : []),
    ...unread("input", before, after),
    ...unread("output", before, after),
    ...within(input.base, input.candidate, true).map(described("input", "the candidate refuses an input the base accepts")),
    ...within(output.candidate, output.open, false).map(described("output", "the candidate returns an output the base does not")),
    ...within(input.candidate, input.base, false).filter(inconclusive).map(described("input", "the comparison is inconclusive")),
    ...within(output.base, output.candidate, false).filter(inconclusive).map(described("output", "the comparison is inconclusive")),
  ];
};

export const breaksOf = (base: Actions, candidate: Actions): ReadonlyArray<Break> =>
  Object.entries(base).flatMap(([action, before]) => {
    const after = candidate[action];
    return (after === undefined ? ["the action is gone"] : changesOf(before, after)).map((reason) => ({ action, reason }));
  });

export const acceptedBy = (base: Snapshot, candidate: Snapshot): ReadonlySet<string> =>
  new Set(candidate.breaking !== undefined && candidate.breaking.base === digestOf(base.actions) ? candidate.breaking.names : []);

export const verdict = (base: Snapshot, candidate: Snapshot, accepted = acceptedBy(base, candidate)): ReadonlyArray<string> => {
  const breaks = breaksOf(base.actions, candidate.actions);
  return [
    ...breaks.filter(({ action }) => !accepted.has(action)).map(({ action, reason }) => `"${action}" breaks: ${reason}.`),
    ...[...accepted].filter((name) => !breaks.some(({ action }) => action === name)).map((name) => `"breaking" names "${name}", and that action has no breaking change.`),
  ];
};

const firstParent = async () => {
  const parent = /^parent ([0-9a-f]{40})$/mu.exec(await $`git cat-file -p HEAD`.text())?.[1];
  if (parent === undefined) throw new Error("HEAD has no parent.");
  await $`git fetch --quiet --no-tags --depth=1 origin ${parent}`;
  return parent;
};

const baseAt = async (ref: string) => {
  await $`git rev-parse --quiet --verify ${`${ref}^{commit}`}`.quiet();
  const shown = await $`git show ${ref}:${snapshotPath}`.nothrow().quiet();
  return shown.exitCode === 0 ? decodeSnapshot(shown.text()) : undefined;
};

const compare = async (ref: string) => {
  const base = await baseAt(ref);
  if (base === undefined) {
    console.log(`${ref} holds no ${snapshotPath}, so no base to compare with.`);
    return 0;
  }
  const candidate = decodeSnapshot(await Bun.file(snapshotFile).text());
  if (candidate.breaking !== undefined && candidate.breaking.base !== digestOf(base.actions)) {
    console.log(`"breaking" names the base ${candidate.breaking.base}, and ${ref} has ${digestOf(base.actions)}, so it accepts no change.`);
  }
  const failures = verdict(base, candidate);
  for (const failure of failures) console.log(`::error file=${snapshotPath}::${failure}`);
  if (failures.length > 0) console.log(`To accept a breaking change, run: bun scripts/action-schema.ts --base ${ref} --break "<action>"`);
  return failures.length === 0 ? 0 : 1;
};

const write = async (base: string | undefined, names: ReadonlyArray<string>) => {
  const before = base === undefined ? undefined : await baseAt(base);
  if (names.length > 0 && before === undefined) throw new Error(`--break needs --base with a ref that holds ${snapshotPath}.`);
  const breaking = before === undefined || names.length === 0 ? {} : { breaking: { base: digestOf(before.actions), names } };
  await Bun.write(snapshotFile, render({ actions: currentActions(), ...breaking }));
  return 0;
};

const valuesOf = (argv: ReadonlyArray<string>, flag: string) => argv.flatMap((value, index) => (argv[index - 1] === flag ? [value] : []));

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const [base] = valuesOf(argv, "--base");
  process.exitCode = argv.includes("--compare") ? await compare(base ?? (await firstParent())) : await write(base, valuesOf(argv, "--break"));
}
