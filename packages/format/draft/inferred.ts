import { Result } from "effect";
import type { Operation } from "../document.ts";
import { compileSelector, readBody, select } from "../selector.ts";
import type { Json } from "../source.ts";
import { isObject } from "../values.ts";

type Projection = Operation["projection"];

const selectedIn = (text: string, fragment: string): Json | undefined => {
  const selector = compileSelector(fragment);
  const body = readBody(text);
  return body === undefined || Result.isFailure(selector) ? undefined : Result.getOrUndefined(select(body, selector.success));
};

const isFieldName = (name: string) => /^[$@_*]*[A-Za-z][\w$:.-]*$/u.test(name) && (name.match(/\d/gu)?.length ?? 0) < 4;

const typeOf = (value: Json) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" ? (Number.isInteger(value) ? "integer" : "number") : typeof value);

const typesOf = (values: ReadonlyArray<Json>): ReadonlyArray<string> => {
  const types = new Set(values.map(typeOf));
  if (types.has("number")) types.delete("integer");
  return [...types].toSorted((left, right) => Number(left === "null") - Number(right === "null"));
};

const isScalar = (type: string | undefined) => type !== "object" && type !== "array";

const fieldsOf = (objects: ReadonlyArray<{ readonly [name: string]: Json }>): Json => {
  const names = [...new Set(objects.flatMap((value) => Object.keys(value)))];
  const all = objects.flatMap((value) => Object.values(value));
  if (names.length > 0 && !names.some(isFieldName) && typesOf(all).length === 1) {
    const schema = inferred(all);
    return schema === undefined ? {} : { additionalProperties: schema };
  }
  const properties = names.flatMap((name) => {
    const schema = inferred(objects.flatMap((value) => (Object.hasOwn(value, name) ? [value[name] ?? null] : [])));
    return schema === undefined ? [] : [[name, schema] as const];
  });
  const required = properties.flatMap(([name]) => (objects.every((value) => Object.hasOwn(value, name)) ? [name] : []));
  return { properties: Object.fromEntries(properties), ...(required.length === 0 ? {} : { required }) };
};

export const inferred = (values: ReadonlyArray<Json>): Json | undefined => {
  const types = typesOf(values);
  const [type, ...more] = types;
  if (type === undefined || more.length > 1 || (more.length === 1 && (more[0] !== "null" || !isScalar(type)))) return undefined;
  if (type === "object") return { type, ...(fieldsOf(values.filter(isObject)) as object) };
  if (type !== "array") return { type: more.length === 0 ? type : types };
  const items = inferred(values.filter((value): value is ReadonlyArray<Json> => Array.isArray(value)).flat());
  return items === undefined ? undefined : { type, items };
};

const isList = (projection: Projection): projection is Extract<Projection, { readonly each: string; readonly fields: object }> => typeof projection === "object" && typeof projection["each"] === "string" && typeof projection["fields"] === "object";

const outputOf = (projection: Projection, replies: ReadonlyArray<string>): Json | undefined => {
  if (typeof projection === "string") {
    return inferred(
      replies.flatMap((text) => {
        const value = selectedIn(text, projection);
        return value === undefined ? [] : [value];
      }),
    );
  }
  if (isList(projection)) {
    const items = replies.flatMap((text) => {
      const found = selectedIn(text, projection.each);
      return Array.isArray(found) ? (found as ReadonlyArray<Json>).map((item) => JSON.stringify(item)) : [];
    });
    const entry = outputOf(projection.fields, items);
    return entry === undefined ? undefined : { type: "array", items: entry };
  }
  const fields = Object.entries(projection).flatMap(([name, part]) => {
    const isJoined = typeof part === "object" && "join" in part;
    const schema = isJoined ? { type: "string" } : outputOf(part as Projection, replies);
    return schema === undefined ? [] : [{ name, schema, isRequired: !isJoined && (typeof part !== "string" || replies.every((text) => selectedIn(text, part) !== undefined)) }];
  });
  const required = fields.flatMap(({ name, isRequired }) => (isRequired ? [name] : []));
  return { type: "object", properties: Object.fromEntries(fields.map(({ name, schema }) => [name, schema])), ...(required.length === 0 ? {} : { required }) };
};

export const unseenEntries: Json = { type: "array", items: { type: "object" } };

const isEmptyList = (value: Json | undefined) => Array.isArray(value) && value.length === 0;

const isAlwaysEmpty = (projection: Projection, replies: ReadonlyArray<string>) => typeof projection === "string" && replies.length > 0 && replies.every((text) => isEmptyList(selectedIn(text, projection)));

export const inferredOutput = (projection: Projection, replies: ReadonlyArray<string>): Json => outputOf(projection, replies) ?? (isAlwaysEmpty(projection, replies) ? unseenEntries : {});
