import type { Json } from "../source.ts";
import { isObject } from "../values.ts";
import { jsonIn, leavesOf, originOf, placesOf, queryOf, segmentsOf } from "./places.ts";
import { type HeldText, hopsOf, type TaskRecording } from "./recorded.ts";

export const textOf = (value: Json) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : undefined);

const isFieldName = (name: string) => /^[a-z_$]+$/iu.test(name);

const valuesAsKeys = (names: ReadonlyArray<string>) => names.filter((name) => !isFieldName(name));

const keysIn = (value: Json): ReadonlyArray<string> => {
  if (Array.isArray(value)) return (value as ReadonlyArray<Json>).flatMap(keysIn);
  return isObject(value) ? Object.entries(value).flatMap(([name, item]) => [name, ...keysIn(item)]) : [];
};

const linkTexts = (text: string) => (/^(?:https?:\/)?\/\S+$/iu.test(text) ? addressTexts(text.startsWith("/") ? `https://page.invalid${text}` : text) : []);

const textsIn = (value: Json): ReadonlyArray<string> => [
  ...valuesAsKeys(keysIn(value)),
  ...leavesOf(value).flatMap((leaf) => {
    const text = textOf(leaf.value);
    return text === undefined ? [] : [text, ...(/[<{&[]/u.test(text) ? looseTexts(text) : []), ...linkTexts(text)];
  }),
];

const entities: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", lsquo: "‘", rsquo: "’", shy: "\u00AD", nbsp: " " };

const accents: Readonly<Record<string, string>> = { grave: "\u0300", acute: "\u0301", circ: "\u0302", tilde: "\u0303", uml: "\u0308", ring: "\u030A", caron: "\u030C", cedil: "\u0327" };

const letters: Readonly<Record<string, string>> = { szlig: "ß", aelig: "æ", AElig: "Æ", oelig: "œ", OElig: "Œ", oslash: "ø", Oslash: "Ø", eth: "ð", ETH: "Ð", thorn: "þ", THORN: "Þ" };

const letterOf = (name: string) => {
  const mark = accents[name.slice(1)];
  return letters[name] ?? (mark === undefined ? undefined : `${name[0]}${mark}`.normalize("NFC"));
};

const characterOf = (whole: string, name: string) => {
  const code = /^#x/iu.test(name) ? Number.parseInt(name.slice(2), 16) : name.startsWith("#") ? Number(name.slice(1)) : Number.NaN;
  return letterOf(name) ?? entities[name.toLowerCase()] ?? (code > 0 && code <= 0x10_ff_ff ? String.fromCodePoint(code) : whole);
};

export const unescapedIn = (text: string) => text.replaceAll(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, characterOf);

const readableAttribute = /\s(?:href|src|action|alt|title|value|content|placeholder|aria-label|data-[\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu;

const quoted = /"(?:[^"\\\n]|\\.)*(?:"|\\?$)/gu;

const closed = (literal: string) => (/^"(?:[^"\\]|\\.)*"$/su.test(literal) ? literal : `${literal.replace(/(?<!\\)((?:\\\\)*)\\(?:u[\da-f]{0,3})?$/iu, "$1")}"`);

const stringOf = (literal: string) => {
  const value = jsonIn({ state: "complete", text: closed(literal) });
  return typeof value === "string" ? [value] : [];
};

const withoutEscapes = (text: string) => text.replaceAll(/\\x([\da-f]{2})/giu, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)));

const looseTexts = (text: string): ReadonlyArray<string> => {
  const lines = text.split(/\r?\n/u).map((line) => line.replace(/^(?:data|id|event):\s*/u, ""));
  const parsed = lines.map((line) => jsonIn({ state: "complete", text: line }));
  const rest = lines.filter((_, at) => parsed[at] === undefined).join("\n").replaceAll(/<!\[CDATA\[|\]\]>|<!--|-->/gu, "\n");
  const attributes = [...rest.matchAll(readableAttribute)].map(([, double, single]) => unescapedIn(double ?? single ?? ""));
  return [
    ...parsed.flatMap((value) => (value === undefined ? [] : textsIn(value))),
    ...attributes.flatMap((value) => [value, ...linkTexts(value)]),
    ...rest.split(/<(?![^\s<>@]+@[^\s<>]+>)[^<>]*>|\n/u).map(unescapedIn),
    ...[...new Set([rest, unescapedIn(rest), withoutEscapes(rest)])].flatMap((one) => (one.match(quoted) ?? []).flatMap(stringOf).flatMap(textsIn)),
  ].map((one) => one.trim());
};

const heldTexts = (body: HeldText | undefined): ReadonlyArray<string> => {
  if (body === undefined || !("text" in body)) return [];
  const json = jsonIn(body);
  return [...(json === undefined ? looseTexts(body.text) : textsIn(json)), ...(body.text.match(/(?<![\p{L}\p{N}.])\d{16,}(?![\p{L}\p{N}.])/gu) ?? [])];
};

const fragmentTexts = (fragment: string): ReadonlyArray<string> => {
  if (fragment === "") return [];
  const [path = "", query = ""] = fragment.includes("?") ? fragment.split(/\?(.*)/su) : fragment.includes("=") ? ["", fragment] : [fragment];
  return addressTexts(`https://page.invalid/${path.replace(/^!?\/?/u, "")}?${query}`);
};

export const addressTexts = (address: string): ReadonlyArray<string> => [
  ...segmentsOf(address),
  ...queryOf(address).flatMap(({ name, value }) => [...valuesAsKeys([name]), ...textsIn(value)]),
  ...fragmentTexts(/#(.*)$/su.exec(address)?.[1] ?? ""),
];

export function* recordedTexts(recordings: ReadonlyArray<TaskRecording>): Generator<string, undefined> {
  for (const capture of recordings.flatMap(({ captures }) => captures)) {
    if (capture.action.kind === "navigate") yield* addressTexts(capture.action.address);
    for (const { address } of capture.requests) if (address !== null) yield* addressTexts(address);
    for (const hop of hopsOf(capture)) {
      yield* placesOf(hop).flatMap(({ value }) => textsIn(value));
      yield* heldTexts(hop.sent);
      yield* heldTexts(hop.received);
    }
    for (const { sent, received } of capture.messages ?? []) {
      yield* heldTexts(sent);
      yield* heldTexts(received);
    }
  }
}

export const recordedHosts = (recordings: ReadonlyArray<TaskRecording>): ReadonlyArray<string> => {
  const addresses = recordings.flatMap(({ captures }) =>
    captures.flatMap(({ action, requests }) => [...(action.kind === "navigate" ? [action.address] : []), ...requests.flatMap(({ address }) => address ?? [])]),
  );
  return [...new Set(addresses.map((address) => originOf(address).replace(/^[a-z]+:\/\//iu, "")))].filter((host) => host !== "");
};
