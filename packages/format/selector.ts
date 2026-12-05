import { JsonPointer, Result, Schema } from "effect";
import { maximumDepth, numberIssueOf, type Json } from "./source.ts";

export interface Selector {
  readonly fragment: string;
  readonly path: ReadonlyArray<string>;
}

export interface Field {
  readonly name: string;
  readonly selector: Selector;
  readonly required: boolean;
}

export type Projection = { readonly _tag: "whole"; readonly selector: Selector } | { readonly _tag: "fields"; readonly fields: ReadonlyArray<Field> };

export type SelectionCause = "malformed" | "ambiguous" | "illTyped" | "missing" | "contract";

export interface SelectionFailure {
  readonly _tag: "UpstreamChanged";
  readonly selector: string;
  readonly cause: SelectionCause;
}

export interface Body {
  readonly value: Json;
  readonly duplicates: ReadonlySet<string>;
  readonly lossy: ReadonlySet<string>;
}

export const compileSelector = (fragment: string): Result.Result<Selector, string> => {
  if (!fragment.startsWith("#")) return Result.fail("a selector is a JSON Pointer URI fragment that starts with #");
  const path = JsonPointer.parseUriFragment(fragment);
  return path === undefined ? Result.fail("the selector is not a valid JSON Pointer URI fragment") : Result.succeed({ fragment: JsonPointer.formatUriFragment(path), path });
};

const lexeme = /[ \t\n\r]*(?:("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)|([{}[\],:]))/y;

class Malformed {}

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
    return /^[ \t\n\r]*$/.test(text.slice(index)) ? { value, duplicates, lossy } : undefined;
  } catch (error) {
    if (error instanceof Malformed) return undefined;
    throw error;
  }
};

const canonicalIndex = /^(?:0|[1-9]\d*)$/;

const atOrBelow = (pointers: ReadonlySet<string>, pointer: string) => pointers.has(pointer) || [...pointers].some((candidate) => candidate.startsWith(`${pointer}/`));

export const select = (body: Body, selector: Selector): Result.Result<Json | undefined, SelectionCause> => {
  let current: Json = body.value;
  let pointer = "";
  for (const token of selector.path) {
    pointer = `${pointer}/${JsonPointer.escapeToken(token)}`;
    if (body.duplicates.has(pointer)) return Result.fail("ambiguous");
    if (Array.isArray(current)) {
      if (!canonicalIndex.test(token)) return Result.fail("illTyped");
      const item: Json | undefined = current[Number(token)];
      if (item === undefined) return Result.succeed(undefined);
      current = item;
    } else if (typeof current === "object" && current !== null) {
      if (!Object.hasOwn(current, token)) return Result.succeed(undefined);
      current = (current as { readonly [name: string]: Json })[token] as Json;
    } else {
      return Result.fail("illTyped");
    }
  }
  if (atOrBelow(body.duplicates, pointer)) return Result.fail("ambiguous");
  if (atOrBelow(body.lossy, pointer)) return Result.fail("illTyped");
  return Result.succeed(current);
};

export const evaluate = (projection: Projection, text: string, output: Schema.Codec<unknown>): Result.Result<Json, SelectionFailure> => {
  const fail = (selector: string, cause: SelectionCause) => Result.fail<SelectionFailure>({ _tag: "UpstreamChanged", selector, cause });
  const body = readBody(text);
  if (body === undefined) return fail("#", "malformed");
  const fields: ReadonlyArray<Field> = projection._tag === "whole" ? [{ name: "", selector: projection.selector, required: true }] : projection.fields;
  const values: Array<readonly [string, Json]> = [];
  for (const field of fields) {
    const selected = select(body, field.selector);
    if (Result.isFailure(selected)) return fail(field.selector.fragment, selected.failure);
    if (selected.success !== undefined) values.push([field.name, selected.success]);
    else if (field.required) return fail(field.selector.fragment, "missing");
  }
  const value: Json = projection._tag === "whole" ? (values[0]?.[1] ?? null) : Object.fromEntries(values);
  const decoded = Schema.decodeUnknownResult(output)(value, { onExcessProperty: "error" });
  return Result.isSuccess(decoded) ? Result.succeed(value) : fail(projection._tag === "whole" ? projection.selector.fragment : "#", "contract");
};
