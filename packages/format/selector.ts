import { JsonPointer, Result, Schema, SchemaIssue } from "effect";
import { maximumDepth, numberIssueOf, type Json } from "./source.ts";

export interface Selector {
  readonly fragment: string;
  readonly path: ReadonlyArray<string>;
}

export interface Field {
  readonly name: string;
  readonly selector: Selector;
  readonly required: boolean;
  readonly each?: ReadonlyArray<Field>;
  readonly join?: ReadonlyArray<Selector>;
}

export type Projection =
  | { readonly _tag: "whole"; readonly selector: Selector }
  | { readonly _tag: "fields"; readonly fields: ReadonlyArray<Field> }
  | { readonly _tag: "each"; readonly selector: Selector; readonly each: ReadonlyArray<Field> };

export type SelectionCause = "malformed" | "ambiguous" | "illTyped" | "missing" | "contract";

export interface SelectionFailure {
  readonly _tag: "UpstreamChanged";
  readonly selector: string;
  readonly cause: SelectionCause;
}

export interface Body {
  readonly value: Json;
  readonly duplicates: ReadonlySet<string>;
  readonly ambiguous: ReadonlySet<string>;
  readonly lossy: ReadonlySet<string>;
}

export const bodyOf = (value: Json): Body => ({ value, duplicates: new Set(), ambiguous: new Set(), lossy: new Set() });

export const compileSelector = (fragment: string): Result.Result<Selector, string> => {
  if (!fragment.startsWith("#")) return Result.fail("a selector is a JSON Pointer URI fragment that starts with #");
  const path = JsonPointer.parseUriFragment(fragment);
  return path === undefined ? Result.fail("the selector is not a valid JSON Pointer URI fragment") : Result.succeed({ fragment: JsonPointer.formatUriFragment(path), path });
};

const lexeme = /[ \t\n\r]*(?:("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)|([{}[\],:]))/y;

class Malformed {}

const withAncestors = (pointers: ReadonlySet<string>): ReadonlySet<string> => {
  const all = new Set<string>();
  for (const pointer of pointers) for (let at = pointer; !all.has(at); at = at.slice(0, Math.max(0, at.lastIndexOf("/")))) all.add(at);
  return all;
};

export const readBody = (text: string): Body | undefined => {
  const duplicates = new Set<string>();
  const lossy = new Set<string>();
  let index = 0;
  const next = () => {
    lexeme.lastIndex = index;
    const match = lexeme.exec(text);
    if (match === null) throw new Malformed();
    index = lexeme.lastIndex;
    return match;
  };
  const punctuation = () => next()[4];
  const closes = (char: string) => {
    lexeme.lastIndex = index;
    const match = lexeme.exec(text);
    if (match?.[4] !== char) return false;
    index = lexeme.lastIndex;
    return true;
  };
  const after = (close: string) => {
    const mark = punctuation();
    if (mark === close) return false;
    if (mark !== ",") throw new Malformed();
    return true;
  };
  const read = (pointer: string, depth: number): Json => {
    if (depth > maximumDepth) throw new Malformed();
    const [, string, number, literal, mark] = next();
    if (string !== undefined) return JSON.parse(string) as string;
    if (number !== undefined) {
      if (numberIssueOf(number) !== undefined) lossy.add(pointer);
      return Number(number);
    }
    if (literal !== undefined) return JSON.parse(literal) as boolean | null;
    if (mark === "[") {
      const items: Json[] = [];
      if (closes("]")) return items;
      do items.push(read(`${pointer}/${items.length}`, depth + 1));
      while (after("]"));
      return items;
    }
    if (mark !== "{") throw new Malformed();
    const members: Array<readonly [string, Json]> = [];
    const seen = new Set<string>();
    if (closes("}")) return {};
    do {
      const [, name] = next();
      if (name === undefined || punctuation() !== ":") throw new Malformed();
      const decoded = JSON.parse(name) as string;
      const member = `${pointer}/${JsonPointer.escapeToken(decoded)}`;
      if (seen.has(decoded)) duplicates.add(member);
      seen.add(decoded);
      members.push([decoded, read(member, depth + 1)]);
    } while (after("}"));
    return Object.fromEntries(members);
  };
  try {
    const value = read("", 0);
    return /^[ \t\n\r]*$/.test(text.slice(index)) ? { value, duplicates, ambiguous: withAncestors(duplicates), lossy: withAncestors(lossy) } : undefined;
  } catch (error) {
    if (error instanceof Malformed) return undefined;
    throw error;
  }
};

const canonicalIndex = /^(?:0|[1-9]\d*)$/;

const reached = (body: Body, path: ReadonlyArray<string>): Result.Result<{ readonly value: Json | undefined; readonly pointer: string }, SelectionCause> => {
  let current: Json = body.value;
  let pointer = "";
  for (const token of path) {
    pointer = `${pointer}/${JsonPointer.escapeToken(token)}`;
    if (body.duplicates.has(pointer)) return Result.fail("ambiguous");
    if (current === null) return Result.succeed({ value: undefined, pointer });
    if (Array.isArray(current)) {
      if (!canonicalIndex.test(token)) return Result.fail("illTyped");
      const item: Json | undefined = current[Number(token)];
      if (item === undefined) return Result.succeed({ value: undefined, pointer });
      current = item;
    } else if (typeof current === "object") {
      if (!Object.hasOwn(current, token)) return Result.succeed({ value: undefined, pointer });
      current = (current as { readonly [name: string]: Json })[token] as Json;
    } else {
      return Result.fail("illTyped");
    }
  }
  return Result.succeed({ value: current, pointer });
};

export const select = (body: Body, { path }: Pick<Selector, "path">): Result.Result<Json | undefined, SelectionCause> =>
  Result.flatMap(reached(body, path), ({ value, pointer }) => {
    if (value === undefined) return Result.succeed(undefined);
    if (body.ambiguous.has(pointer)) return Result.fail("ambiguous");
    if (body.lossy.has(pointer)) return Result.fail("illTyped");
    return Result.succeed(value);
  });

const failed = (path: ReadonlyArray<string>, cause: SelectionCause) => Result.fail<SelectionFailure>({ _tag: "UpstreamChanged", selector: JsonPointer.formatUriFragment(path), cause });

const listFrom = (body: Body, path: ReadonlyArray<string>, each: ReadonlyArray<Field>): Result.Result<Json | undefined, SelectionFailure> => {
  const list = reached(body, path);
  if (Result.isFailure(list)) return failed(path, list.failure);
  const { value } = list.success;
  if (value === undefined || value === null) return Result.succeed(undefined);
  if (!Array.isArray(value)) return failed(path, "illTyped");
  const items: Json[] = [];
  for (const index of value.keys()) {
    const item = recordFrom(body, [...path, String(index)], each);
    if (Result.isFailure(item)) return Result.fail(item.failure);
    items.push(item.success);
  }
  return Result.succeed(items);
};

const valueFrom = (body: Body, path: ReadonlyArray<string>, each: Field["each"]): Result.Result<Json | undefined, SelectionFailure> => {
  if (each !== undefined) return listFrom(body, path, each);
  const selected = select(body, { path });
  return Result.isFailure(selected) ? failed(path, selected.failure) : Result.succeed(selected.success);
};

const joinedFrom = (body: Body, base: ReadonlyArray<string>, join: ReadonlyArray<Selector>): Result.Result<string | undefined, SelectionFailure> => {
  const parts: string[] = [];
  for (const { path } of join) {
    const at = [...base, ...path];
    const part = select(body, { path: at });
    if (Result.isFailure(part)) return failed(at, part.failure);
    if (part.success === undefined || part.success === null) continue;
    if (typeof part.success !== "string") return failed(at, "illTyped");
    parts.push(part.success.trim());
  }
  return Result.succeed(parts.filter((part) => part !== "").join(" ") || undefined);
};

const recordFrom = (body: Body, base: ReadonlyArray<string>, fields: ReadonlyArray<Field>): Result.Result<{ readonly [name: string]: Json }, SelectionFailure> => {
  const values: Array<readonly [string, Json]> = [];
  for (const { name, selector, required, each, join } of fields) {
    const path = [...base, ...selector.path];
    const value = join === undefined ? valueFrom(body, path, each) : joinedFrom(body, base, join);
    if (Result.isFailure(value)) return Result.fail(value.failure);
    if (value.success !== undefined) values.push([name, value.success]);
    else if (required) return failed(path, "missing");
  }
  return Result.succeed(Object.fromEntries(values));
};

const sourceOf = (base: ReadonlyArray<string>, fields: ReadonlyArray<Field>, [name, index, ...rest]: ReadonlyArray<PropertyKey>): ReadonlyArray<string> => {
  const field = fields.find((candidate) => candidate.name === name);
  if (field === undefined) return base;
  const source = [...base, ...field.selector.path];
  return field.each !== undefined && typeof index === "number" ? sourceOf([...source, String(index)], field.each, rest) : source;
};

const issuesOf = SchemaIssue.makeFormatterStandardSchemaV1();
const whole = "";

export const evaluate = (projection: Projection, text: string, output: Schema.Codec<unknown>): Result.Result<Json, SelectionFailure> => {
  const body = readBody(text);
  if (body === undefined) return failed([], "malformed");
  const named = projection._tag === "fields";
  const fields = named ? projection.fields : [{ ...projection, name: whole, required: true }];
  return Result.flatMap(recordFrom(body, [], fields), (record) => {
    const value = named ? record : (record[whole] ?? null);
    const decoded = Schema.decodeUnknownResult(output)(value, { onExcessProperty: "error" });
    if (Result.isSuccess(decoded)) return Result.succeed(value);
    const path = (issuesOf(decoded.failure.issue).issues[0]?.path ?? []).map((segment) => (typeof segment === "object" ? segment.key : segment));
    return failed(sourceOf([], fields, named ? path : [whole, ...path]), "contract");
  });
};
