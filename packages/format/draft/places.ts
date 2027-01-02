import { Option, Schema } from "effect";
import type { Json } from "../source.ts";
import { isObject } from "../values.ts";
import { headerMark, type HeldText, type RecordedHop } from "./recorded.ts";

export type Steps = ReadonlyArray<string | number>;

export type Place =
  | { readonly in: "path"; readonly at: number }
  | { readonly in: "query" | "form"; readonly name: string; readonly at: Steps }
  | { readonly in: "header"; readonly name: string }
  | { readonly in: "body"; readonly at: Steps };

export interface Leaf {
  readonly place: Place;
  readonly value: Json;
}

const readJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

export const jsonIn = (body: HeldText): Json | undefined => (body.state === "complete" ? Option.getOrUndefined(readJson(body.text)) : undefined);

export const leavesOf = (value: Json, at: Steps = []): ReadonlyArray<{ readonly at: Steps; readonly value: Json }> => {
  if (Array.isArray(value)) return (value as ReadonlyArray<Json>).flatMap((item, index) => leavesOf(item, [...at, index]));
  return isObject(value) ? Object.entries(value).flatMap(([name, item]) => leavesOf(item, [...at, name])) : [{ at, value }];
};

export const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

const closing = (text: string, from: number) => {
  let depth = 0;
  for (let at = from; at < text.length; at += 1) {
    if (text[at] === "(") depth += 1;
    if (text[at] === ")" && (depth -= 1) === 0) return at;
  }
  return -1;
};

const members = (text: string): ReadonlyArray<string> => {
  const found: Array<string> = [];
  let [from, depth] = [0, 0];
  for (let at = 0; at <= text.length; at += 1) {
    if (text[at] === "(") depth += 1;
    if (text[at] === ")") depth -= 1;
    if (at === text.length || (text[at] === "," && depth === 0)) {
      found.push(text.slice(from, at));
      from = at + 1;
    }
  }
  return found;
};

const isWhole = (text: string, from: number) => text[from] === "(" && closing(text, from) === text.length - 1;

const tupleValue = (text: string): Json | undefined => {
  if (text === "List()") return [];
  if (text.startsWith("List(") && isWhole(text, 4)) {
    const items = members(text.slice(5, -1)).map(tupleValue);
    return items.every((item) => item !== undefined) ? items : undefined;
  }
  if (text.startsWith("(")) return tupleIn(text);
  return /[(),]/u.test(text) ? undefined : decoded(text);
};

export const tupleIn = (text: string): { readonly [name: string]: Json } | undefined => {
  if (!isWhole(text, 0)) return undefined;
  const entries = members(text.slice(1, -1)).map((member) => {
    const [, name, written] = /^([A-Za-z][A-Za-z0-9_]*):(.*)$/su.exec(member) ?? [];
    const value = written === undefined ? undefined : tupleValue(written);
    return name === undefined || value === undefined ? undefined : ([name, value] as const);
  });
  return entries.every((entry) => entry !== undefined) ? Object.fromEntries(entries) : undefined;
};

const pairsIn = (text: string): ReadonlyArray<readonly [string, string]> =>
  text
    .split("&")
    .filter((pair) => pair !== "")
    .map((pair) => {
      const [name = "", ...rest] = pair.replaceAll("+", " ").split("=");
      return [decoded(name), rest.join("=")];
    });

export const queryOf = (address: string): ReadonlyArray<{ readonly name: string; readonly value: Json }> => pairsIn(/\?([^#]*)/su.exec(address)?.[1] ?? "").map(([name, written]) => ({ name, value: tupleIn(written) ?? decoded(written) }));

export const pathOf = (address: string) => /^[a-z]+:\/\/[^/?#]*([^?#]*)/iu.exec(address)?.[1] ?? "";

export const originOf = (address: string) => /^[a-z]+:\/\/[^/?#]*/iu.exec(address)?.[0] ?? "";

export const segmentsOf = (address: string) => pathOf(address).split("/").slice(1).map(decoded);

export const formIn = (body: HeldText, type = ""): ReadonlyArray<{ readonly name: string; readonly value: Json }> | undefined =>
  body.state === "complete" && /x-www-form-urlencoded/iu.test(type) ? pairsIn(body.text).map(([name, written]) => ({ name, value: decoded(written) })) : undefined;

const usualHeaders: ReadonlySet<string> = new Set(["accept-language", "content-type", "content-language"]);

const headerOf = (headers: RecordedHop["headers"], name: string) => Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];

export const placesOf = ({ address, headers, sent }: RecordedHop): ReadonlyArray<Leaf> => {
  const form = formIn(sent, headerOf(headers, "content-type"));
  const body = form === undefined ? jsonIn(sent) : undefined;
  const named = (part: "query" | "form", entries: ReadonlyArray<{ readonly name: string; readonly value: Json }>) => entries.flatMap(({ name, value }) => leavesOf(value).map((leaf) => ({ place: { in: part, name, at: leaf.at } as const, value: leaf.value })));
  return [
    ...segmentsOf(address).map((value, at) => ({ place: { in: "path", at } as const, value })),
    ...named("query", queryOf(address)),
    ...Object.entries(headers).flatMap(([name, value]) => (usualHeaders.has(name.toLowerCase()) || value === headerMark ? [] : [{ place: { in: "header", name: name.toLowerCase() } as const, value }])),
    ...named("form", form ?? []),
    ...(body === undefined ? [] : leavesOf(body).map(({ at, value }) => ({ place: { in: "body", at } as const, value }))),
  ];
};

export const keyOf = (place: Place) => JSON.stringify(place);
