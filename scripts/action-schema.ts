import { rm } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { type JsonSchema, JsonPointer, Schema, SchemaAST } from "effect";
import type { Rpc } from "effect/rpc";
import { actions, audienceOf, effectOf, mcpOf } from "../packages/actions/registry.ts";
import { admitsNothing, type Gap, within } from "../packages/format/inclusion.ts";
import type { Json } from "../packages/format/source.ts";

type JsonObject = { readonly [name: string]: Json };

const JsonSchemaDocument = Schema.Record(Schema.String, Schema.Json);

const ActionSchema = Schema.Struct({
  effect: Schema.Literals(["read", "write"]),
  mcp: Schema.optionalKey(Schema.Literals(["desktopControl", "recording", "client", "none"])),
  audience: Schema.optionalKey(Schema.Literals(["owner", "client"])),
  input: JsonSchemaDocument,
  output: JsonSchemaDocument,
});

const SnapshotSchema = Schema.Struct({ actions: Schema.Record(Schema.String, ActionSchema) });

export type Action = typeof ActionSchema.Type;

export type Snapshot = typeof SnapshotSchema.Type;

export type Actions = Snapshot["actions"];

export const decodeSnapshot = (text: string) => Schema.decodeUnknownSync(SnapshotSchema)(JSON.parse(text));

export const snapshotPath = "api/actions.json";

export const snapshotFile = new URL(`../${snapshotPath}`, import.meta.url);

const documentOf = (schema: Schema.Top): JsonObject => {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  return Schema.decodeUnknownSync(JsonSchemaDocument)(Object.keys(definitions).length === 0 ? root : { ...root, $defs: definitions });
};

const jsonTypes: { readonly [tag: string]: JsonSchema.Type } = { String: "string", Number: "number", Arrays: "array", Objects: "object" };

const lengthChecks = new Set(["effect/schema/isMinLength", "effect/schema/isMaxLength", "effect/schema/isLengthBetween"]);

type Filter = SchemaAST.Check<unknown>;

const filtersOf = (checks: ReadonlyArray<Filter> | undefined): ReadonlyArray<Filter> =>
  (checks ?? []).flatMap((check) => (check._tag === "FilterGroup" && check.annotations?.toJsonSchema === undefined ? filtersOf(check.checks) : [check]));

const idOf = (filter: Filter) => filter.annotations?.representation?.id ?? "a check";

const advice = (id: string) =>
  lengthChecks.has(id) ? "use isMinCodePoints, isMaxCodePoints or isBetweenCodePoints" : id === "effect/schema/isPattern" ? "give the RegExp the u flag and no flags other than d, g or y" : "use a check with an exact JSON Schema form";

type Located = { readonly ast: SchemaAST.AST; readonly place: string };

const located = (ast: SchemaAST.AST, path: ReadonlyArray<string>, seen: Set<SchemaAST.AST>): ReadonlyArray<Located> => {
  if (seen.has(ast)) return [];
  seen.add(ast);
  const at = (child: SchemaAST.AST, name?: PropertyKey) => located(child, name === undefined ? path : [...path, String(name)], seen);
  const children = (): ReadonlyArray<Located> => {
    switch (ast._tag) {
      case "Declaration":
        return ast.typeParameters.flatMap((child) => at(child));
      case "TemplateLiteral":
        return ast.parts.flatMap((child) => at(child));
      case "Arrays":
        return [...ast.elements, ...ast.rest].flatMap((child) => at(child));
      case "Objects":
        return [...ast.propertySignatures.flatMap((signature) => at(signature.type, signature.name)), ...ast.indexSignatures.flatMap((signature) => [...at(signature.parameter), ...at(signature.type)])];
      case "Union":
        return ast.types.flatMap((child) => at(child));
      case "Suspend":
        return at(ast.thunk());
      default:
        return [];
    }
  };
  return [{ ast, place: pointer(path) || "/" }, ...(ast.encoding ?? []).flatMap((link) => at(link.to)), ...children()];
};

const flipped = ({ ast, place }: Located) =>
  filtersOf("encodingChecks" in ast ? ast.encodingChecks : undefined).map(() => `${place}: a check under Schema.flip does not reach JSON Schema; check the schema without Schema.flip`);

const lossesAt = ({ ast, place }: Located): ReadonlyArray<string> => {
  const encoded = ast.encoding?.at(-1)?.to;
  return filtersOf(ast.checks).flatMap((filter) => {
    const form = filter.annotations?.toJsonSchema;
    if (form === undefined) return [`${place}: a filter without a JSON Schema form does not reach JSON Schema; use a built-in check`];
    if (encoded !== undefined) {
      return [
        ast._tag === "Number" && encoded._tag === "Union"
          ? `${place}: a check on Schema.Number does not reach JSON Schema; declare the field as Schema.Finite or Schema.Int`
          : `${place}: a check on the decoded side of a transformation does not reach JSON Schema; check the encoded side`,
      ];
    }
    const id = idOf(filter);
    return Array.isArray(form({ type: jsonTypes[ast._tag], schemas: [] })) ? [`${place}: ${id} reaches JSON Schema only approximately; ${advice(id)}`] : [];
  });
};

export const lossesOf = (schema: Schema.Top): ReadonlyArray<string> => [...new Set(located(Schema.toCodecJson(schema).ast, [], new Set()).flatMap((at) => [...lossesAt(at), ...flipped(at)]))];

type Declared = Rpc.Any & { readonly payloadSchema: Schema.Top; readonly successSchema: Schema.Top };

export const currentActions = (declared: ReadonlyMap<string, Declared> = actions.requests): Actions => {
  const requests = [...declared];
  const losses = requests.flatMap(([name, rpc]) =>
    (["input", "output"] as const).flatMap((side) => lossesOf(side === "input" ? rpc.payloadSchema : rpc.successSchema).map((loss) => `${name} ${side} ${loss}`)),
  );
  if (losses.length > 0) throw new Error(`The snapshot would lose these checks:\n${losses.join("\n")}`);
  return Object.fromEntries(requests.map(([name, rpc]) => [name, { effect: effectOf(rpc), mcp: mcpOf(rpc), audience: audienceOf(rpc), input: documentOf(rpc.payloadSchema), output: documentOf(rpc.successSchema) }]));
};

export const render = (snapshot: Snapshot) => `${JSON.stringify(snapshot, null, 2)}\n`;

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
  if (typeof reference !== "string" || !reference.startsWith("#/$defs/") || seen.has(reference)) return admitsNothing(schema) ? false : schema;
  return target(at(definitions, JsonPointer.unescapeToken(reference.slice("#/$defs/".length))), definitions, new Set([...seen, reference]));
};

const without = (schema: JsonObject, name: string): JsonObject => Object.fromEntries(Object.entries(schema).filter(([key]) => key !== name));

const listAt = (schema: JsonObject, name: string): ReadonlyArray<Json> => {
  const value = at(schema, name);
  return Array.isArray(value) ? value : [];
};

const dropped = (scope: Scope, base: JsonObject, candidate: JsonObject, path: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (scope.side === "input") return [];
  const required = new Set(listAt(base, "required"));
  const kept = at(candidate, "properties");
  return members(at(base, "properties"), undefined)
    .filter((name) => !required.has(name) && target(at(at(base, "properties"), name), scope.base) !== false)
    .filter((name) => !(isObject(kept) && Object.hasOwn(kept, name)) || target(at(kept, name), scope.candidate) === false)
    .map((name) => `the candidate drops the output field /${scope.side}${pointer([...path, "properties", name])}`);
};

const fieldAt = (alternative: Json, name: string, definitions: JsonObject) => target(at(at(target(alternative, definitions), "properties"), name), definitions);

const valuesAt = (alternative: Json, name: string, definitions: JsonObject): ReadonlyArray<Json> => {
  const field = fieldAt(alternative, name, definitions);
  const single = at(field, "const");
  return isObject(field) && single !== undefined ? [single] : isObject(field) ? listAt(field, "enum") : [];
};

const isAnyText = (field: Json | undefined) => isObject(field) && field["type"] === "string" && Object.keys(field).every((name) => name === "type" || prose.has(name));

const openPlaces = (alternatives: ReadonlyArray<Json>, name: string, definitions: JsonObject) => [...alternatives.entries()].flatMap(([index, alternative]) => (isAnyText(fieldAt(alternative, name, definitions)) ? [index] : []));

const kindFieldOf = (alternatives: ReadonlyArray<Json>, definitions: JsonObject) =>
  members(at(target(alternatives[0], definitions), "properties"), undefined).find((name) => {
    const open = openPlaces(alternatives, name, definitions);
    return open.length > 0 && open.length < alternatives.length && alternatives.every((alternative, index) => open.includes(index) || valuesAt(alternative, name, definitions).length > 0);
  });

const kindsLost = (scope: Scope, alternatives: ReadonlyArray<Json>, replacements: ReadonlyArray<Json>, field: string, path: ReadonlyArray<string>): ReadonlyArray<string> => {
  const place = `/${scope.side}${pointer(path)}`;
  const kept = replacements.flatMap((replacement) => valuesAt(replacement, field, scope.candidate));
  const gone = alternatives.flatMap((alternative) => valuesAt(alternative, field, scope.base)).filter((value) => !kept.includes(value));
  const [open, ...others] = openPlaces(replacements, field, scope.candidate);
  return [
    ...gone.map((value) => `the candidate drops the kind ${JSON.stringify(value)} at ${place}`),
    ...(open === replacements.length - 1 && others.length === 0 ? [] : [`the candidate needs one alternative with any ${field}, as the last one, at ${place}`]),
  ];
};

const unreadChanges = (scope: Scope, before: Json | undefined, after: Json | undefined, path: ReadonlyArray<string>, visited: ReadonlySet<string> = new Set()): ReadonlyArray<string> => {
  const references = [at(before, "$ref"), at(after, "$ref")];
  const key = JSON.stringify(references);
  if (references.some((reference) => reference !== undefined) && visited.has(key)) return [];
  const seen = new Set([...visited, key]);
  const [base, candidate] = [target(before, scope.base), target(after, scope.candidate)];
  if (base === undefined || candidate === undefined || (scope.side === "input" ? base : candidate) === false) return [];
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
    const field = scope.side === "output" ? kindFieldOf(alternatives, scope.base) : undefined;
    const sameKind = (index: number) => {
      if (field === undefined) return [];
      const values = valuesAt(held[index] ?? true, field, scope.candidate);
      return [...holders.keys()].filter((other) => valuesAt(holders[other] ?? true, field, scope.base).some((value) => values.includes(value)));
    };
    const lost = field === undefined ? [] : kindsLost(scope, alternatives, replacements, field, path);
    const changes = [...held.keys()].flatMap((index) => {
      const same = sameKind(index);
      if ((same.length > 0 ? same : [...holders.keys()]).some((other) => pair(index, other).length === 0)) return [];
      if (same[0] !== undefined) return pair(index, same[0]);
      return index < holders.length ? pair(index, index) : [`no alternative holds /${scope.side}${pointer([...path, "anyOf", String(index)])} of the ${scope.side === "input" ? "base" : "candidate"}`];
    });
    return [...lost, ...changes];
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
  ...(before.mcp !== undefined && before.mcp !== after.mcp ? [`its MCP exposure changes from ${before.mcp} to ${after.mcp ?? "nothing"}`] : []),
  ...sideChanges("input", before.input, after.input),
  ...sideChanges("output", before.output, after.output),
];

export const verdict = (base: Actions, candidate: Actions): ReadonlyArray<string> =>
  Object.entries(base).flatMap(([action, before]) => {
    const after = candidate[action];
    return (after === undefined ? ["the action is gone"] : changesOf(before, after)).map((reason) => `"${action}" breaks: ${reason}.`);
  });

export const breaksRoot = "api/breaks";

const acceptancePath = new RegExp(`^${breaksRoot}/(v[^/]+)/[1-9][0-9]*\\.txt$`, "u");

const linesOf = (text: string) => text.split(/\r?\n/u).filter((line) => line !== "");

type Wrong = { readonly file: string; readonly reason: string };

export const review = (breaks: ReadonlyArray<string>, files: ReadonlyMap<string, string>, releases: ReadonlyArray<string>) => {
  const [newest] = releases;
  const accepted = new Set<string>();
  const wrong = [...files].flatMap(([file, text]): ReadonlyArray<Wrong> => {
    const release = acceptancePath.exec(file)?.[1];
    if (release === undefined) return [{ file, reason: `The name has another form than ${breaksRoot}/${newest}/<number of the pull request>.txt.` }];
    if (!releases.includes(release)) return [{ file, reason: `${release} is no release. The newest one is ${newest}.` }];
    if (release !== newest) return [];
    const lines = linesOf(text);
    for (const line of lines) accepted.add(line);
    const unused = lines.filter((line) => !breaks.includes(line)).map((line) => ({ file, reason: `No action has this break since ${release}: ${line}` }));
    return lines.length === 0 ? [{ file, reason: "The file accepts no break. Delete it." }] : unused;
  });
  return { missing: breaks.filter((line) => !accepted.has(line)), wrong };
};

const releaseTags = async () => [...(await $`git -c versionsort.suffix=- ls-remote --tags --refs --sort=-version:refname origin ${"refs/tags/v*"}`.text()).matchAll(/\trefs\/tags\/(v\S+)/gu)].flatMap(([, tag]) => tag ?? []);

const repositoryRoot = async () => (await $`git rev-parse --show-toplevel`.text()).trim();

const acceptances = async (root: string) => {
  const files = (await Array.fromAsync(new Bun.Glob(`${breaksRoot}/**/*`).scan({ cwd: root, dot: true }))).map((file) => file.replaceAll("\\", "/")).sort();
  return new Map(await Promise.all(files.map(async (file) => [file, await Bun.file(join(root, file)).text()] as const)));
};

const firstParent = async () => {
  const parent = /^parent ([0-9a-f]{40})$/mu.exec(await $`git cat-file -p HEAD`.text())?.[1];
  if (parent === undefined) throw new Error("HEAD has no parent.");
  return parent;
};

const snapshotAt = async (ref: string) => {
  const depth = (await $`git rev-parse --is-shallow-repository`.text()).trim() === "true" ? ["--depth=1"] : [];
  await $`git fetch --quiet --no-tags ${depth} origin ${ref}`;
  const listed = await $`git ls-tree --name-only FETCH_HEAD -- ${snapshotPath}`.text();
  return listed.trim() === "" ? undefined : decodeSnapshot(await $`git show ${`FETCH_HEAD:${snapshotPath}`}`.text());
};

const breaksSince = async (ref: string) => {
  const base = await snapshotAt(ref);
  return base === undefined ? undefined : verdict(base.actions, decodeSnapshot(await Bun.file(snapshotFile).text()).actions);
};

const compare = async () => {
  const releases = await releaseTags();
  const [release] = releases;
  const ref = release === undefined ? await firstParent() : `refs/tags/${release}`;
  const breaks = await breaksSince(ref);
  if (breaks === undefined) {
    console.log(`${ref} holds no ${snapshotPath}, so no base to compare with.`);
    return 0;
  }
  if (release === undefined) {
    for (const line of breaks) console.log(`::notice file=${snapshotPath}::${line}`);
    console.log(`No release holds these actions yet, so a breaking change against ${ref} passes.`);
    return 0;
  }
  const { missing, wrong } = review(breaks, await acceptances(await repositoryRoot()), releases);
  for (const line of missing) console.log(`::error file=${snapshotPath}::${line} No file accepts this break. ${breaksRoot}/${release}/<number of the pull request>.txt is missing, and bun scripts/action-schema.ts --accept <number> writes it.`);
  for (const { file, reason } of wrong) console.log(`::error file=${file}::${reason}`);
  console.log(`Compared with the release ${release}: ${breaks.length - missing.length} of ${breaks.length} breaks accepted.`);
  return missing.length + wrong.length > 0 ? 1 : 0;
};

const keep = (file: string, lines: ReadonlyArray<string>) => (lines.length > 0 ? Bun.write(file, `${lines.join("\n")}\n`) : rm(file, { force: true }));

const accept = async (number: string | undefined) => {
  if (number === undefined || !/^[1-9][0-9]*$/u.test(number)) throw new Error("usage: bun scripts/action-schema.ts --accept <number of the pull request>");
  const releases = await releaseTags();
  const [release] = releases;
  const breaks = release === undefined ? undefined : await breaksSince(`refs/tags/${release}`);
  if (breaks === undefined) throw new Error("No release holds these actions yet, so a break needs no file.");
  const root = await repositoryRoot();
  const folder = `${breaksRoot}/${release}/`;
  const own = `${folder}${number}.txt`;
  const others = [...(await acceptances(root))].filter(([file]) => file.startsWith(folder) && file !== own);
  const { missing } = review(breaks, new Map(others), releases);
  for (const [file, text] of others) {
    const stale = linesOf(text).filter((line) => !breaks.includes(line));
    if (stale.length === 0) continue;
    await keep(join(root, file), linesOf(text).filter((line) => breaks.includes(line)));
    console.log(`Removed from ${file}, because no action has these breaks now:\n${stale.join("\n")}`);
  }
  await keep(join(root, own), missing);
  console.log(missing.length > 0 ? `${own} accepts:\n${missing.join("\n")}` : `No break is left to accept, so ${own} is not needed.`);
  return 0;
};

const write = async () => {
  await Bun.write(snapshotFile, render({ actions: currentActions() }));
  return 0;
};

if (import.meta.main) {
  const [command, number] = process.argv.slice(2);
  process.exitCode = command === "--compare" ? await compare() : command === "--accept" ? await accept(number) : await write();
}
