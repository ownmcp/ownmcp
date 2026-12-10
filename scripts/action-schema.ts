import { createHash } from "node:crypto";
import { $ } from "bun";
import { type JsonSchema, JsonPointer, Schema, SchemaAST, SchemaRepresentation } from "effect";
import type { Rpc } from "effect/rpc";
import { actions, effectOf } from "../packages/actions/registry.ts";
import { type Gap, within } from "../packages/format/inclusion.ts";
import type { Json } from "../packages/format/source.ts";

type JsonObject = { readonly [name: string]: Json };

const JsonSchemaDocument = Schema.Record(Schema.String, Schema.Json);

const ActionSchema = Schema.Struct({ effect: Schema.Literals(["read", "write"]), input: JsonSchemaDocument, output: JsonSchemaDocument });

const SnapshotSchema = Schema.Struct({
  actions: Schema.Record(Schema.String, ActionSchema),
  breaking: Schema.optionalKey(Schema.Struct({ base: Schema.String, candidate: Schema.String, names: Schema.Array(Schema.String) })),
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

type Node = { readonly [key: string]: unknown };

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);

const jsonTypes: { readonly [tag: string]: JsonSchema.Type } = { String: "string", Number: "number", Arrays: "array", Objects: "object" };

const lengthChecks = new Set(["effect/schema/isMinLength", "effect/schema/isMaxLength", "effect/schema/isLengthBetween"]);

const formOf = (check: Node) =>
  isNode(check.annotations) && typeof check.annotations.toJsonSchema === "function" ? (check.annotations.toJsonSchema as SchemaRepresentation.ToJsonSchema.Check) : undefined;

const idOf = (check: Node) => (isNode(check.representation) && typeof check.representation.id === "string" ? check.representation.id : "");

const filtersOf = (checks: unknown): ReadonlyArray<Node> =>
  Array.isArray(checks) ? checks.filter(isNode).flatMap((check) => (check._tag === "FilterGroup" && formOf(check) === undefined ? filtersOf(check.checks) : [check])) : [];

const advice = (id: string) =>
  lengthChecks.has(id) ? "use isMinCodePoints, isMaxCodePoints or isBetweenCodePoints" : id === "effect/schema/isPattern" ? "give the RegExp the u flag and no flags other than d, g or y" : "use a check with an exact JSON Schema form";

type Located = { readonly node: Node; readonly place: string };

const nodesIn = (value: unknown, path: ReadonlyArray<string>): ReadonlyArray<Located> => {
  if (Array.isArray(value)) return value.flatMap((item) => nodesIn(item, path));
  if (!isNode(value)) return [];
  const here = typeof value._tag === "string" && Array.isArray(value.checks) ? [{ node: value, place: pointer(path) || "/" }] : [];
  return [
    ...here,
    ...Object.entries(value).flatMap(([key, child]) =>
      key === "checks" || key === "annotations"
        ? []
        : key === "propertySignatures" && Array.isArray(child)
          ? child.flatMap((signature) => (isNode(signature) ? nodesIn(signature.type, [...path, String(signature.name)]) : []))
          : key === "references" && isNode(child)
            ? Object.entries(child).flatMap(([name, reference]) => nodesIn(reference, ["$defs", name]))
            : nodesIn(child, path),
    ),
  ];
};

const formless = ({ node, place }: Located) =>
  filtersOf(node.checks)
    .filter((filter) => formOf(filter) === undefined)
    .map(() => `${place}: a filter without a JSON Schema form does not reach JSON Schema; use a built-in check`);

const approximate = ({ node, place }: Located) => {
  const type = typeof node._tag === "string" ? jsonTypes[node._tag] : undefined;
  return filtersOf(node.checks).flatMap((filter) => {
    const result = formOf(filter)?.({ type, schemas: [] });
    return Array.isArray(result) ? [`${place}: ${idOf(filter) || "a check"} reaches JSON Schema only approximately; ${advice(idOf(filter))}`] : [];
  });
};

const discarded = (kept: ReadonlySet<unknown>, numeric: ReadonlySet<string>) => ({ node, place }: Located) =>
  filtersOf(node.checks)
    .filter((filter) => filter.representation !== undefined && !kept.has(filter.representation))
    .map(() =>
      numeric.has(place)
        ? `${place}: a check on Schema.Number does not reach JSON Schema; declare the field as Schema.Finite or Schema.Int`
        : `${place}: a check on the decoded side of a transformation does not reach JSON Schema; check the encoded side`,
    );

export const lossesOf = (schema: Schema.Top): ReadonlyArray<string> => {
  const decoded = nodesIn(SchemaRepresentation.toRepresentation(SchemaAST.toType(schema.ast)), []);
  const encoded = nodesIn(SchemaRepresentation.toRepresentation(Schema.toCodecJson(schema).ast), []);
  const kept = new Set(encoded.flatMap(({ node }) => filtersOf(node.checks).map((filter) => filter.representation)));
  const numeric = new Set(encoded.filter(({ node }) => node._tag === "Number").map(({ place }) => place));
  return [...new Set([...decoded.flatMap(discarded(kept, numeric)), ...[...decoded, ...encoded].flatMap(formless), ...encoded.flatMap(approximate)])];
};

type Declared = Rpc.Any & { readonly payloadSchema: Schema.Top; readonly successSchema: Schema.Top };

export const currentActions = (declared: ReadonlyMap<string, Declared> = actions.requests): Actions => {
  const requests = [...declared];
  const losses = requests.flatMap(([name, rpc]) =>
    (["input", "output"] as const).flatMap((side) => lossesOf(side === "input" ? rpc.payloadSchema : rpc.successSchema).map((loss) => `${name} ${side} ${loss}`)),
  );
  if (losses.length > 0) throw new Error(`The snapshot would lose these checks:\n${losses.join("\n")}`);
  return Object.fromEntries(requests.map(([name, rpc]) => [name, { effect: effectOf(rpc), input: documentOf(rpc.payloadSchema), output: documentOf(rpc.successSchema) }]));
};

export const render = (snapshot: Snapshot) => `${JSON.stringify(snapshot, null, 2)}\n`;

export const digestOf = (actions: Actions) => `sha256:${createHash("sha256").update(JSON.stringify(actions)).digest("hex")}`;

export const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

type Side = "input" | "output";

interface Scope {
  readonly side: Side;
  readonly base: JsonObject;
  readonly candidate: JsonObject;
  readonly sameDefinitions: boolean;
}

export const at = (value: Json | undefined, name: string) => (isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined);

const definitionsOf = (document: JsonObject): JsonObject => {
  const definitions = at(document, "$defs");
  return isObject(definitions) ? definitions : {};
};

const pointer = (path: ReadonlyArray<string>) => path.map((token) => `/${JsonPointer.escapeToken(token)}`).join("");

const read = new Set(["$ref", "$defs", "type", "properties", "required", "additionalProperties", "items", "enum", "const", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "title", "description", "examples", "default"]);

const prose = new Set(["title", "description", "examples"]);

const schemaMaps = new Set(["properties", "$defs", "patternProperties"]);

const schemaLists = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

const schemaSlots = new Set(["items", "additionalProperties", "not", "propertyNames"]);

const subschemas = (name: string, value: Json): ReadonlyArray<Json> =>
  schemaMaps.has(name) && isObject(value) ? Object.values(value) : schemaLists.has(name) && Array.isArray(value) ? value : schemaSlots.has(name) ? [value] : [];

const unreadIn = (schema: Json | undefined): ReadonlyArray<string> =>
  isObject(schema) ? [...new Set(Object.entries(schema).flatMap(([name, value]) => [...(read.has(name) ? [] : [name]), ...subschemas(name, value).flatMap(unreadIn)]))] : [];

const hasReference = (schema: Json | undefined): boolean =>
  Array.isArray(schema) ? schema.some(hasReference) : isObject(schema) && Object.entries(schema).some(([name, value]) => name === "$ref" || subschemas(name, value).some(hasReference));

const openedSchema = (schema: Json): Json => (isObject(schema) ? opened(schema) : schema);

const opened = (schema: JsonObject): JsonObject =>
  Object.fromEntries(
    Object.entries(schema).flatMap(([name, value]) =>
      name === "additionalProperties" && value === false
        ? []
        : [[name, schemaMaps.has(name) && isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, openedSchema(item)])) : schemaLists.has(name) && Array.isArray(value) ? value.map(openedSchema) : schemaSlots.has(name) ? openedSchema(value) : value]],
    ),
  );

const inconclusive = (gap: Gap) => gap.inconclusive === true;

const united = (schema: Json | undefined) => isObject(schema) && Object.hasOwn(schema, "anyOf");

const walked = (scope: Scope, before: Json, after: Json, path: ReadonlyArray<string>): boolean => {
  const [base, candidate] = [target(before, scope.base), target(after, scope.candidate)];
  if (base === undefined || candidate === undefined || !isObject(base) || !isObject(candidate)) return false;
  if (united(base) || united(candidate)) return true;
  const [head, ...rest] = path;
  const [next, following] = head === "properties" ? [rest[0], rest.slice(1)] : [undefined, rest];
  if (head === undefined) return false;
  const step = (schema: JsonObject) => (next === undefined ? at(schema, head) : at(at(schema, head), next));
  const [inner, outer] = [step(base), step(candidate)];
  return inner !== undefined && outer !== undefined && walked(scope, inner, outer, following);
};

const gapsOf = (scope: Scope, before: Json, after: Json, path: ReadonlyArray<string>): ReadonlyArray<string> => {
  const { side, base, candidate } = scope;
  const [released, next] = [{ schema: before, definitions: base }, { schema: after, definitions: candidate }];
  const owned = (gap: Gap) => !walked(scope, before, after, gap.path);
  const described = (what: string) => (gap: Gap) => `${what} at /${side}${pointer([...path, ...gap.path])}: ${gap.reason}`;
  return side === "input"
    ? [...within(released, next, true).filter(owned).map(described("the candidate refuses an input the base accepts")), ...within(next, released, false).filter(inconclusive).filter(owned).map(described("the comparison is inconclusive"))]
    : [
        ...within(next, { schema: openedSchema(before), definitions: opened(base) }, false).filter(owned).map(described("the candidate returns an output the base does not")),
        ...within(released, next, false).filter(inconclusive).filter(owned).map(described("the comparison is inconclusive")),
      ];
};

const members = (base: Json | undefined, candidate: Json | undefined) => [...new Set([...Object.keys(isObject(base) ? base : {}), ...Object.keys(isObject(candidate) ? candidate : {})])];

const target = (schema: Json | undefined, definitions: JsonObject, seen: ReadonlySet<string> = new Set()): Json | undefined => {
  const reference = at(schema, "$ref");
  if (typeof reference !== "string" || !reference.startsWith("#/$defs/") || seen.has(reference)) return schema;
  return target(at(definitions, JsonPointer.unescapeToken(reference.slice("#/$defs/".length))), definitions, new Set([...seen, reference]));
};

const without = (schema: JsonObject, name: string): JsonObject => Object.fromEntries(Object.entries(schema).filter(([key]) => key !== name));

const listAt = (schema: JsonObject, name: string): ReadonlyArray<Json> => {
  const value = at(schema, name);
  return Array.isArray(value) ? value : [];
};

const dropped = ({ side }: Scope, base: JsonObject, candidate: JsonObject, path: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (side === "input") return [];
  const required = new Set(listAt(base, "required"));
  const kept = at(candidate, "properties");
  return members(at(base, "properties"), undefined)
    .filter((name) => !required.has(name) && !(isObject(kept) && Object.hasOwn(kept, name)))
    .map((name) => `the candidate drops the output field /${side}${pointer([...path, "properties", name])}`);
};

const unreadChanges = (scope: Scope, before: Json | undefined, after: Json | undefined, path: ReadonlyArray<string>, visited: ReadonlySet<string> = new Set()): ReadonlyArray<string> => {
  const references = [at(before, "$ref"), at(after, "$ref")];
  const key = JSON.stringify(references);
  if (references.some((reference) => reference !== undefined) && visited.has(key)) return [];
  const seen = new Set([...visited, key]);
  const [base, candidate] = [target(before, scope.base), target(after, scope.candidate)];
  if (base === undefined || candidate === undefined) return [];
  if (Bun.deepEquals(base, candidate, true) && (scope.sameDefinitions || !hasReference(base))) return [];
  const inconclusiveHere = (keywords: ReadonlyArray<string>) => [`the comparison is inconclusive at /${scope.side}${pointer(path)}: the comparator does not read ${keywords.join(", ")}`];
  if (!isObject(base) || !isObject(candidate)) {
    const keywords = [...new Set([...unreadIn(base), ...unreadIn(candidate)])];
    return keywords.length === 0 ? [] : inconclusiveHere(keywords);
  }
  const unread = members(base, candidate).filter((name) => !read.has(name));
  const united = [base, candidate].some((node) => Object.hasOwn(node, "anyOf"));
  const [alternatives, replacements] = [base, candidate].map((node) => (Object.hasOwn(node, "anyOf") ? listAt(node, "anyOf") : [node]));
  const pure = [base, candidate].every((node) => !Object.hasOwn(node, "anyOf") || members(node, undefined).every((name) => name === "anyOf" || prose.has(name)));
  if (united && pure && unread.every((name) => name === "anyOf") && alternatives !== undefined && replacements !== undefined && alternatives.length > 0 && replacements.length > 0) {
    const [held, holders] = scope.side === "input" ? [alternatives, replacements] : [replacements, alternatives];
    const pair = (index: number, other: number) => {
      const place = [...path, "anyOf", String(scope.side === "input" ? index : other)];
      const [before, after] = scope.side === "input" ? [held[index] ?? true, holders[other] ?? true] : [holders[other] ?? true, held[index] ?? true];
      return [...gapsOf(scope, before, after, place), ...unreadChanges(scope, before, after, place, seen)];
    };
    return [...held.keys()].flatMap((index) => {
      if ([...holders.keys()].some((other) => pair(index, other).length === 0)) return [];
      return index < holders.length ? pair(index, index) : [`no alternative holds /${scope.side}${pointer([...path, "anyOf", String(index)])} of the ${scope.side === "input" ? "base" : "candidate"}`];
    });
  }
  const hidden = !scope.sameDefinitions && unread.some((name) => [base, candidate].some((node) => subschemas(name, at(node, name) ?? null).some(hasReference)));
  if (hidden || unread.includes("anyOf") || !unread.every((name) => Bun.deepEquals(at(base, name), at(candidate, name), true))) return inconclusiveHere([...new Set([...unreadIn(base), ...unreadIn(candidate)])]);
  const shared = (map: string) => {
    const kept = at(candidate, map);
    return members(at(base, map), undefined).filter((name) => isObject(kept) && Object.hasOwn(kept, name));
  };
  return [
    ...dropped(scope, base, candidate, path),
    ...shared("properties").flatMap((name) => unreadChanges(scope, at(at(base, "properties"), name), at(at(candidate, "properties"), name), [...path, "properties", name], seen)),
    ...["items", "additionalProperties"].flatMap((name) => unreadChanges(scope, at(base, name), at(candidate, name), [...path, name], seen)),
  ];
};

const sideChanges = (side: Side, before: JsonObject, after: JsonObject): ReadonlyArray<string> => {
  const scope = { side, base: definitionsOf(before), candidate: definitionsOf(after), sameDefinitions: Bun.deepEquals(definitionsOf(before), definitionsOf(after), true) };
  const [released, next] = [without(before, "$defs"), without(after, "$defs")];
  if (Bun.deepEquals(before, after, true)) return [];
  try {
    return [...gapsOf(scope, released, next, []), ...unreadChanges(scope, released, next, [])];
  } catch (error) {
    if (error instanceof RangeError) return [`the comparison is inconclusive at /${side}: the comparator does not finish on this recursive schema`];
    throw error;
  }
};

const changesOf = (before: Action, after: Action): ReadonlyArray<string> => [
  ...(before.effect === "read" && after.effect === "write" ? ["the action now writes"] : []),
  ...sideChanges("input", before.input, after.input),
  ...sideChanges("output", before.output, after.output),
];

export const breaksOf = (base: Actions, candidate: Actions): ReadonlyArray<Break> =>
  Object.entries(base).flatMap(([action, before]) => {
    const after = candidate[action];
    return (after === undefined ? ["the action is gone"] : changesOf(before, after)).map((reason) => ({ action, reason }));
  });

export const bound = (base: Snapshot, candidate: Snapshot) => candidate.breaking !== undefined && candidate.breaking.base === digestOf(base.actions) && candidate.breaking.candidate === digestOf(candidate.actions);

export const acceptedBy = (base: Snapshot, candidate: Snapshot): ReadonlySet<string> => new Set(bound(base, candidate) ? (candidate.breaking?.names ?? []) : []);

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
  const listed = await $`git ls-tree --name-only ${ref} -- ${snapshotPath}`.text();
  return listed.trim() === "" ? undefined : decodeSnapshot(await $`git show ${`${ref}:${snapshotPath}`}`.text());
};

const compare = async (ref: string) => {
  const base = await baseAt(ref);
  if (base === undefined) {
    console.log(`${ref} holds no ${snapshotPath}, so no base to compare with.`);
    return 0;
  }
  const candidate = decodeSnapshot(await Bun.file(snapshotFile).text());
  if (candidate.breaking !== undefined && !bound(base, candidate)) console.log(`"breaking" names other digests than ${ref} and ${snapshotPath}, so it accepts no change.`);
  const failures = verdict(base, candidate);
  for (const failure of failures) console.log(`::error file=${snapshotPath}::${failure}`);
  if (failures.length > 0) console.log(`To accept a breaking change, run: bun scripts/action-schema.ts --base ${ref} --break "<action>"`);
  return failures.length === 0 ? 0 : 1;
};

const write = async (base: string | undefined, names: ReadonlyArray<string>) => {
  const before = base === undefined ? undefined : await baseAt(base);
  if (names.length > 0 && before === undefined) throw new Error(`--break needs --base with a ref that holds ${snapshotPath}.`);
  const actions = currentActions();
  const breaking = before === undefined || names.length === 0 ? {} : { breaking: { base: digestOf(before.actions), candidate: digestOf(actions), names } };
  await Bun.write(snapshotFile, render({ actions, ...breaking }));
  return 0;
};

const valuesOf = (argv: ReadonlyArray<string>, flag: string) => argv.flatMap((value, index) => (argv[index - 1] === flag ? [value] : []));

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const [base] = valuesOf(argv, "--base");
  process.exitCode = argv.includes("--compare") ? await compare(base ?? (await firstParent())) : await write(base, valuesOf(argv, "--break"));
}
