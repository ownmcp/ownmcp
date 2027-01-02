import { Result } from "effect";
import { hostileSlotValues, routeOf } from "./route.ts";
import type { Json } from "./source.ts";
import { type InputOperand, type InputSlot, isObject, type JsonObject, mapKeyOf, type QueryEntry, type TupleValue } from "./values.ts";

export type Path = ReadonlyArray<string | number>;

const own = <V>(record: { readonly [name: string]: V }, name: string): V | undefined => (Object.hasOwn(record, name) ? record[name] : undefined);

export const placeholders = (template: string) => [...template.matchAll(/\{([^{}]*)\}/gu)].map(([, name = ""]) => name);

export const normalizeOrigin = (origin: string): string | undefined => {
  if (!URL.canParse(origin)) return undefined;
  const url = new URL(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const scheme = url.protocol === "https:" || (url.protocol === "http:" && loopback);
  return scheme && url.username === "" && url.password === "" && url.pathname === "/" && !/[?#]/u.test(origin) ? url.origin : undefined;
};

const ownNetwork = /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/u;

export const publicOrigin = (address: string, named: ReadonlySet<string> = new Set()): string | undefined => {
  const url = URL.parse(address);
  if (url === null || url.username !== "" || url.password !== "") return undefined;
  if (named.has(url.origin)) return url.origin;
  const host = url.hostname.replace(/\.$/u, "");
  const isName = host.includes(".") && !/\.\d+$/u.test(host);
  return url.protocol === "https:" && isName && !ownNetwork.test(host) ? url.origin : undefined;
};

export const originReason = "the origin is an https origin, or an http origin on a loopback host, with no path, query or credentials";

export const pathIssueOf = (origin: string | undefined, template: string): string | undefined => {
  if (!/^\/(?!\/)/u.test(template) || /[\\?#]/u.test(template)) return "the route template starts with exactly one / and holds no backslash, ? or #";
  if (origin === undefined) return undefined;
  const [neutral, ...hostile] = ["slot", ...hostileSlotValues].map((value) => routeOf(origin, template, () => value));
  if ([neutral, ...hostile].some((route) => route !== undefined && Result.isFailure(route) && route.failure.reason === "foreignOrigin")) return "the route template resolves outside the declared origin";
  return neutral === undefined || Result.isFailure(neutral) ? "the route template does not resolve against the declared origin" : undefined;
};

const templatesIn = (value: TupleValue, path: Path): ReadonlyArray<readonly [Path, string]> => {
  if (typeof value === "string") return [[path, value]];
  return Object.entries(value).flatMap(([name, item]) => templatesIn(item as TupleValue, [...path, Array.isArray(value) ? Number(name) : name]));
};

export const queryTemplates = (query: ReadonlyArray<QueryEntry>, at: Path): ReadonlyArray<readonly [Path, string]> =>
  query.flatMap((entry, index) => ("value" in entry ? [[[...at, index, "value"], entry.value] as const] : templatesIn(entry.tuple, [...at, index, "tuple"])));

const followed = (schema: Json | undefined, definitions: JsonObject, seen: ReadonlySet<string> = new Set()): JsonObject | undefined => {
  if (!isObject(schema)) return undefined;
  const reference = schema["$ref"];
  if (typeof reference !== "string") return schema;
  const name = reference.slice("#/$defs/".length).replaceAll("~1", "/").replaceAll("~0", "~");
  return seen.has(name) ? undefined : followed(own(definitions, name), definitions, new Set([...seen, name]));
};

export const fieldOf = (schema: Json, name: string): JsonObject | undefined => {
  if (!isObject(schema)) return undefined;
  const [properties, definitions] = [schema["properties"], schema["$defs"]];
  return isObject(properties) ? followed(own(properties, name), isObject(definitions) ? definitions : {}) : undefined;
};

const choicesOf = (schema: Json, field: string): ReadonlyArray<string> | undefined => {
  const declared = fieldOf(schema, field);
  const definitions = isObject(schema) && isObject(schema["$defs"]) ? schema["$defs"] : {};
  const value = declared?.["type"] === "array" ? followed(declared["items"], definitions) : declared;
  if (value?.["type"] === "boolean") return ["true", "false"];
  const choices = value?.["enum"];
  return Array.isArray(choices) ? choices.map(mapKeyOf) : undefined;
};

export const inputIssuesOf = (read: InputSlot | InputOperand, input: Json): ReadonlyArray<{ readonly at: Path; readonly reason: string }> => {
  if (fieldOf(input, read.field) === undefined && !(isObject(input) && isObject(input["properties"]) && Object.hasOwn(input["properties"], read.field))) return [{ at: ["field"], reason: `the input declares no field ${read.field}` }];
  if (read.map === undefined) return [];
  const choices = choicesOf(input, read.field);
  if (choices === undefined) return [{ at: ["map"], reason: `a map belongs to an input field with an enum or a boolean, and ${read.field} has neither` }];
  const keys = Object.keys(read.map);
  const boolean = choices.length === 2 && choices.includes("true") && choices.includes("false");
  const missing = boolean ? [] : choices.filter((choice) => !keys.includes(choice));
  return [
    ...missing.map((choice) => ({ at: ["map"], reason: `the map holds no entry for the value ${choice} of ${read.field}` })),
    ...keys.filter((key) => !choices.includes(key)).map((key) => ({ at: ["map", key], reason: `${read.field} has no value ${key}` })),
  ];
};
