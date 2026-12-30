import { pointerOf } from "@ownmcp.dev/contracts/errors";
import { JsonSchema, Result, Schema, SchemaRepresentation } from "effect";
import type { Json } from "./source.ts";

export type Role = "call" | "output" | "value";

export interface Refusal {
  readonly declaration: string;
  readonly field: string;
  readonly pointer: string;
  readonly reason: string;
}

export interface Importers {
  readonly fromSchemaDraft2020_12: typeof JsonSchema.fromSchemaDraft2020_12;
  readonly fromJsonSchemaDocument: typeof SchemaRepresentation.fromJsonSchemaDocument;
}

export interface AuthorSchema {
  readonly document: JsonObject;
  readonly codec: Schema.Codec<unknown>;
}

type JsonObject = { readonly [name: string]: Json };
type Path = ReadonlyArray<string | number>;

export const dialect = "https://json-schema.org/draft/2020-12/schema";
export const documentSizeLimit = 64_000;
export const largestSafeInteger = Number.MAX_SAFE_INTEGER;

const scalarTypes = ["string", "boolean", "integer", "number"] as const;
const jsonTypes = ["object", "array", ...scalarTypes, "null"] as const;
type JsonType = (typeof jsonTypes)[number];

const annotations = new Set(["title", "description", "examples", "default"]);
const keywordsOf: Record<JsonType, ReadonlySet<string>> = {
  object: new Set(["properties", "required", "additionalProperties"]),
  array: new Set(["items", "minItems", "maxItems"]),
  string: new Set(["minLength", "maxLength"]),
  integer: new Set(["minimum", "maximum"]),
  number: new Set(["minimum", "maximum"]),
  boolean: new Set(),
  null: new Set(),
};
const general = new Set(["type", "const", "enum"]);
const referencePattern = /^#\/\$defs\/((?:[A-Za-z0-9\-._!$&'()*+,;=:@?]|~[01])+)$/;

const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const isPrimitive = (value: Json) => value === null || typeof value !== "object";
const isCount = (value: Json | undefined) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const unescape = (token: string) => token.replaceAll("~1", "/").replaceAll("~0", "~");
const own = (value: JsonObject, name: string) => (Object.hasOwn(value, name) ? value[name] : undefined);

interface Shape {
  readonly base: JsonType;
  readonly nullable: boolean;
}

const shapeOf = (type: Json | undefined): Shape | undefined => {
  if (typeof type === "string") return jsonTypes.find((name) => name === type) && { base: type as JsonType, nullable: type === "null" };
  if (!Array.isArray(type) || type.length !== 2 || !type.includes("null")) return undefined;
  const base = scalarTypes.find((name) => type.includes(name));
  return base === undefined ? undefined : { base, nullable: true };
};

const admits = (schema: JsonObject, shape: Shape, value: Json): boolean => {
  if (value === null) return shape.nullable;
  const bound = (name: string) => {
    const found = own(schema, name);
    return typeof found === "number" ? found : undefined;
  };
  const within = (measure: number, low: string, high: string) => measure >= (bound(low) ?? -Infinity) && measure <= (bound(high) ?? Infinity);
  switch (shape.base) {
    case "string":
      return typeof value === "string" && within([...value].length, "minLength", "maxLength");
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value) && within(value, "minimum", "maximum");
    case "number":
      return typeof value === "number" && within(value, "minimum", "maximum");
    default:
      return false;
  }
};

export const checkProfile = (declaration: string, role: Role, document: Json): ReadonlyArray<Refusal> => {
  const refusals: Refusal[] = [];
  const refuse = (path: Path, field: string, reason: string) => refusals.push({ declaration, field, pointer: pointerOf(path), reason });
  const definitions = isObject(document) && isObject(own(document, "$defs")) ? (own(document, "$defs") as JsonObject) : {};
  const edges = new Map<string, Array<{ readonly target: string; readonly path: Path }>>();

  const checkAnnotations = (schema: JsonObject, path: Path) => {
    for (const name of ["title", "description"]) {
      const value = own(schema, name);
      if (value !== undefined && typeof value !== "string") refuse([...path, name], name, "this annotation is a string");
    }
    const examples = own(schema, "examples");
    if (examples !== undefined && !Array.isArray(examples)) refuse([...path, "examples"], "examples", "examples is an array");
  };

  const visit = (schema: Json, path: Path, owner: string, root: boolean): void => {
    const field = String(path.at(-1) ?? "");
    if (!isObject(schema)) return void refuse(path, field, "a schema here is an object");
    for (const name of Object.keys(schema)) {
      if (name === "$schema" || name === "$defs") {
        if (!root) refuse([...path, name], name, "only the root declares this keyword");
        continue;
      }
      if (name.startsWith("$") && name !== "$ref") refuse([...path, name], name, "the profile refuses this keyword");
    }
    if (root && own(schema, "$schema") !== undefined && own(schema, "$schema") !== dialect) refuse([...path, "$schema"], "$schema", `the dialect is ${dialect}`);
    const reference = own(schema, "$ref");
    if (reference !== undefined && root) return void refuse([...path, "$ref"], "$ref", "the root declares its type instead of a reference");
    if (reference !== undefined) {
      const token = typeof reference === "string" ? referencePattern.exec(reference)?.[1] : undefined;
      const target = token === undefined ? undefined : unescape(token);
      if (target === undefined) refuse([...path, "$ref"], "$ref", "a reference names one definition of this document as #/$defs/<name> with URI fragment characters and no percent-encoding");
      else if (!Object.hasOwn(definitions, target)) refuse([...path, "$ref"], "$ref", `the definition ${target} does not exist`);
      else edges.set(owner, [...(edges.get(owner) ?? []), { target, path: [...path, "$ref"] }]);
      for (const name of Object.keys(schema)) {
        if (name !== "$ref" && !annotations.has(name)) refuse([...path, name], name, "a reference carries annotations only");
      }
      return void checkAnnotations(schema, path);
    }
    const type = own(schema, "type");
    const shape = shapeOf(type);
    if (shape === undefined) return void refuse([...path, "type"], "type", "the type is one JSON type, or a string, boolean, integer or number type paired with null");
    if (root && role === "call" && (shape.base !== "object" || shape.nullable)) refuse([...path, "type"], "type", "the root of call arguments is an object");
    for (const name of Object.keys(schema)) {
      if (name.startsWith("$") || general.has(name) || annotations.has(name) || keywordsOf[shape.base].has(name)) continue;
      refuse([...path, name], name, `the profile refuses this keyword for the type ${shape.base}`);
    }
    checkAnnotations(schema, path);
    for (const [low, high] of [["minItems", "maxItems"], ["minLength", "maxLength"]] as const) {
      for (const name of [low, high]) {
        const value = own(schema, name);
        if (value !== undefined && !isCount(value)) refuse([...path, name], name, "this bound is a nonnegative safe integer");
      }
    }
    for (const name of ["minimum", "maximum"]) {
      const value = own(schema, name);
      if (value === undefined || !keywordsOf[shape.base].has(name)) continue;
      if (typeof value !== "number") refuse([...path, name], name, "this bound is a number");
      else if (shape.base === "integer" && !(Number.isSafeInteger(value) && Math.abs(value) <= largestSafeInteger)) refuse([...path, name], name, `an integer bound is a safe integer within \u00b1${largestSafeInteger}`);
    }
    for (const [low, high] of [["minItems", "maxItems"], ["minLength", "maxLength"], ["minimum", "maximum"]] as const) {
      const lower = own(schema, low);
      const upper = own(schema, high);
      if (typeof lower === "number" && typeof upper === "number" && lower > upper) refuse([...path, low], low, `${low} exceeds ${high}`);
    }
    const constant = own(schema, "const");
    const choices = own(schema, "enum");
    if (constant !== undefined && !isPrimitive(constant)) refuse([...path, "const"], "const", "const is a string, number, boolean or null");
    if (choices !== undefined && (!Array.isArray(choices) || choices.length === 0 || !choices.every(isPrimitive))) refuse([...path, "enum"], "enum", "enum is a nonempty array of strings, numbers, booleans or null");
    else if (constant !== undefined || choices !== undefined) {
      const candidates = constant !== undefined ? [constant] : (choices as ReadonlyArray<Json>);
      const allowed = candidates.filter((value) => admits(schema, shape, value) && (choices === undefined || (choices as ReadonlyArray<Json>).includes(value)));
      if (allowed.length === 0) refuse([...path, constant !== undefined ? "const" : "enum"], constant !== undefined ? "const" : "enum", "no value satisfies const, enum and the type constraints together");
    }
    if (shape.base === "object") {
      const properties = own(schema, "properties");
      const required = own(schema, "required");
      const additional = own(schema, "additionalProperties");
      if (properties !== undefined && !isObject(properties)) refuse([...path, "properties"], "properties", "properties is an object of schemas");
      if (isObject(properties)) for (const name of Object.keys(properties)) visit(properties[name] ?? null, [...path, "properties", name], owner, false);
      if (required !== undefined) {
        if (!Array.isArray(required) || !required.every((name) => typeof name === "string") || new Set(required).size !== required.length) {
          refuse([...path, "required"], "required", "required is an array of distinct names");
        } else {
          required.forEach((name, position) => {
            if (!isObject(properties) || !Object.hasOwn(properties, name as string)) refuse([...path, "required", position], "required", `the required name ${String(name)} is not in properties`);
          });
        }
      }
      const dictionary = properties === undefined && required === undefined;
      if (typeof additional === "boolean" || additional === undefined) return;
      if (!isObject(additional)) return void refuse([...path, "additionalProperties"], "additionalProperties", "additionalProperties is a boolean or a schema");
      if (Object.keys(additional).length === 0) return;
      if (!dictionary) return void refuse([...path, "additionalProperties"], "additionalProperties", "a schema-valued catchall stands only in a pure dictionary");
      visit(additional, [...path, "additionalProperties"], owner, false);
    }
    if (shape.base === "array") {
      const items = own(schema, "items");
      if (items === undefined) refuse([...path, "items"], "items", "an array declares items");
      else visit(items, [...path, "items"], owner, false);
    }
  };

  visit(document, [], "", true);
  if (isObject(document) && own(document, "$defs") !== undefined && !isObject(own(document, "$defs"))) refuse(["$defs"], "$defs", "$defs is an object of schemas");
  for (const name of Object.keys(definitions)) visit(definitions[name] ?? null, ["$defs", name], name, false);

  const state = new Map<string, "open" | "done">();
  const walk = (node: string): void => {
    state.set(node, "open");
    for (const edge of edges.get(node) ?? []) {
      const seen = state.get(edge.target);
      if (seen === "open") refuse(edge.path, "$ref", `the reference to ${edge.target} closes a cycle`);
      else if (seen === undefined) walk(edge.target);
    }
    state.set(node, "done");
  };
  for (const node of ["", ...Object.keys(definitions)]) if (!state.has(node)) walk(node);
  return refusals;
};

export const canonical = (document: Json): Json => {
  if (Array.isArray(document)) return document.map(canonical);
  if (!isObject(document)) return document;
  const entries = Object.entries(document).map(([name, value]): [string, Json] =>
    name === "properties" || name === "$defs"
      ? [name, isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, schema]) => [key, canonical(schema)])) : value]
      : name === "items" || name === "additionalProperties"
        ? [name, canonical(value)]
        : [name, value],
  );
  const integral = shapeOf(own(document, "type"))?.base === "integer";
  return Object.fromEntries([
    ...entries,
    ...(integral && own(document, "minimum") === undefined ? [["minimum", -largestSafeInteger] as const] : []),
    ...(integral && own(document, "maximum") === undefined ? [["maximum", largestSafeInteger] as const] : []),
  ]);
};

const byteLength = (document: Json) => new TextEncoder().encode(JSON.stringify(document)).length;

const realImporters: Importers = {
  fromSchemaDraft2020_12: JsonSchema.fromSchemaDraft2020_12,
  fromJsonSchemaDocument: SchemaRepresentation.fromJsonSchemaDocument,
};

export const importAuthorSchema = (
  declaration: string,
  role: Role,
  document: Json,
  options: { readonly sizeLimit?: number; readonly importers?: Importers } = {},
): Result.Result<AuthorSchema, readonly [Refusal, ...Refusal[]]> => {
  const limit = options.sizeLimit ?? documentSizeLimit;
  const size = byteLength(document);
  if (size > limit) return Result.fail([{ declaration, field: "", pointer: "", reason: `the schema holds ${size} bytes, above the limit of ${limit}` }]);
  const [first, ...rest] = checkProfile(declaration, role, document);
  if (first !== undefined) return Result.fail([first, ...rest]);
  const published = canonical(document) as JsonObject;
  const importers = options.importers ?? realImporters;
  const codec = importers.fromJsonSchemaDocument(importers.fromSchemaDraft2020_12(published as JsonSchema.JsonSchema)) as Schema.Codec<unknown>;
  return Result.succeed({ document: published, codec });
};
