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

export const inferred = (values: ReadonlyArray<Json>): Json => {
  const present = values.filter((value) => value !== null);
  const arrays = present.filter((value): value is ReadonlyArray<Json> => Array.isArray(value));
  const objects = present.filter(isObject);
  const names = [...new Set(objects.flatMap((value) => Object.keys(value)))];
  const required = names.filter((name) => objects.every((value) => Object.hasOwn(value, name)));
  const numbers = present.filter((value) => typeof value === "number");
  const types = [
    ...(present.some((value) => typeof value === "string") ? ["string"] : []),
    ...(numbers.length === 0 ? [] : [numbers.every(Number.isInteger) ? "integer" : "number"]),
    ...(present.some((value) => typeof value === "boolean") ? ["boolean"] : []),
    ...(arrays.length === 0 ? [] : ["array"]),
    ...(objects.length === 0 ? [] : ["object"]),
    ...(present.length < values.length ? ["null"] : []),
  ];
  const [only, ...more] = types;
  return {
    ...(only === undefined ? {} : { type: more.length === 0 ? only : types }),
    ...(arrays.length === 0 ? {} : { items: inferred(arrays.flat()) }),
    ...(objects.length === 0 ? {} : { properties: Object.fromEntries(names.map((name) => [name, inferred(objects.flatMap((value) => (Object.hasOwn(value, name) ? [value[name] ?? null] : [])))])), ...(required.length === 0 ? {} : { required }) }),
  };
};

const isList = (projection: Projection): projection is Extract<Projection, { readonly each: string; readonly fields: object }> => typeof projection === "object" && typeof projection["each"] === "string" && typeof projection["fields"] === "object";

export const inferredOutput = (projection: Projection, replies: ReadonlyArray<string>): Json => {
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
    return { type: "array", items: inferredOutput(projection.fields, items) };
  }
  const fields = Object.entries(projection).map(([name, part]) => {
    if (typeof part === "object" && "join" in part) return { name, schema: { type: "string" }, isRequired: false };
    return { name, schema: inferredOutput(part as Projection, replies), isRequired: typeof part !== "string" || replies.every((text) => selectedIn(text, part) !== undefined) };
  });
  const required = fields.flatMap(({ name, isRequired }) => (isRequired ? [name] : []));
  return { type: "object", properties: Object.fromEntries(fields.map(({ name, schema }) => [name, schema])), ...(required.length === 0 ? {} : { required }) };
};
