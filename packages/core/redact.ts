import { type Brand, Effect, Schema } from "effect";
import { isList, type Node, NumberText, parsed, textOf } from "./json-text.ts";

type Json = Schema.Json;

export type RedactedJson = Json & Brand.Brand<"ownmcp/redact@1">;
export type RedactedText = string & Brand.Brand<"ownmcp/redact@1">;

export class CustodianUnavailable extends Schema.TaggedError<CustodianUnavailable>()("CustodianUnavailable", { custodian: Schema.String }) {}

export type Range = { readonly start: number; readonly end: number };

export interface Custodian {
  readonly id: string;
  readonly find: (text: string) => Effect.Effect<ReadonlyArray<Range>, CustodianUnavailable>;
}

class EstablishedComparison {
  readonly _tag = "Established";
  readonly #custodians: ReadonlyArray<Custodian>;

  constructor(custodians: ReadonlyArray<Custodian>) {
    this.#custodians = custodians;
  }

  find(text: string) {
    return Effect.map(
      Effect.forEach(this.#custodians, (custodian) => custodian.find(text)),
      (found) => found.flat(),
    );
  }
}

export type Established = EstablishedComparison;
export type Unavailable = { readonly _tag: "Unavailable"; readonly custodian: string };
export type Comparison = Established | Unavailable;

export const establish = (required: readonly [string, ...string[]], custodians: ReadonlyArray<Custodian>): Effect.Effect<Comparison> =>
  Effect.gen(function* () {
    const missing = required.find((id) => !custodians.some((custodian) => custodian.id === id));
    if (missing !== undefined) return { _tag: "Unavailable", custodian: missing } as const;
    for (const custodian of custodians) yield* custodian.find("");
    return new EstablishedComparison([...custodians]);
  }).pipe(Effect.catchTag("CustodianUnavailable", ({ custodian }) => Effect.succeed({ _tag: "Unavailable", custodian } as const)));

export type Decoded = { readonly text: string; readonly original: (range: Range) => Range };

type Escape = { readonly at: number; readonly size: number; readonly start: number; readonly end: number };

const reading = (text: string, pattern: RegExp, decode: (written: string) => string): Decoded | undefined => {
  const escapes: Array<Escape> = [];
  const parts: Array<string> = [];
  let [copied, at] = [0, 0];
  for (const match of text.matchAll(pattern)) {
    const [start, end, character] = [match.index, match.index + match[0].length, decode(match[0])];
    parts.push(text.slice(copied, start), character);
    at += start - copied;
    escapes.push({ at, size: character.length, start, end });
    at += character.length;
    copied = end;
  }
  if (escapes.length === 0) return undefined;
  const written = (position: number): Range => {
    let [low, high] = [0, escapes.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((escapes[middle]?.at ?? 0) <= position) low = middle + 1;
      else high = middle;
    }
    const before = escapes[low - 1];
    if (before === undefined) return { start: position, end: position + 1 };
    if (position < before.at + before.size) return before;
    const start = before.end + position - before.at - before.size;
    return { start, end: start + 1 };
  };
  return { text: parts.join("") + text.slice(copied), original: ({ start, end }) => ({ start: written(start).start, end: written(end - 1).end }) };
};

const percentEncoded = String.raw`%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-4](?:%[89ab][\da-f]){3}`;

const percent = new RegExp(percentEncoded, "giu");

const percentOrPlus = new RegExp(String.raw`${percentEncoded}|\+`, "giu");

const jsonEscape = /\\(?:u[\da-fA-F]{4}|x[\da-fA-F]{2}|["\\/bfnrt])/gu;

const unpercented = (written: string) => {
  if (written === "+") return " ";
  try {
    return decodeURIComponent(written);
  } catch {
    return written;
  }
};

const unescaped = (written: string): string => JSON.parse(`"${written.replace("\\x", "\\u00")}"`);

const htmlEntity = /&(?:quot|amp|lt|gt|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/giu;

const entities: Readonly<Record<string, string>> = { "&quot;": '"', "&amp;": "&", "&lt;": "<", "&gt;": ">", "&apos;": "'", "&nbsp;": "\u00a0" };

const unentitied = (written: string) => {
  const named = entities[written.toLowerCase()];
  if (named !== undefined) return named;
  const code = /^&#x/iu.test(written) ? Number.parseInt(written.slice(3), 16) : Number.parseInt(written.slice(2), 10);
  return code <= 0x10ffff ? String.fromCodePoint(code) : written;
};

const wrappedLine = /(?<=[\w+/]{60})\r?\n(?=[\w+/])/gu;

const inside = (outer: Decoded, pattern: RegExp, decode: (written: string) => string): ReadonlyArray<Decoded> => {
  const inner = reading(outer.text, pattern, decode);
  return inner === undefined ? [] : [{ text: inner.text, original: (range) => outer.original(inner.original(range)) }];
};

const parseDepth = 3;

const everyEscape = new RegExp(`${percentEncoded}|${jsonEscape.source}|${htmlEntity.source}`, "giu");

const everyEscapeOrPlus = new RegExp(String.raw`${everyEscape.source}|\+`, "giu");

const unwritten = (written: string) => {
  if (written.startsWith("&")) return unentitied(written);
  if (!written.startsWith("\\")) return unpercented(written);
  return /^\\[A-Z]/u.test(written) ? written : unescaped(written);
};

export const decodedFurther = (from: Decoded): ReadonlyArray<Decoded> => [...inside(from, everyEscape, unwritten), ...(from.text.includes("+") ? inside(from, everyEscapeOrPlus, unwritten) : [])];

const unescapedLevels = (written: Decoded) => {
  const levels = [written];
  for (let level = 0; level < parseDepth; level += 1) {
    const next = levels.slice(-1).flatMap((last) => (last.text.includes("\\") ? inside(last, jsonEscape, unescaped) : []));
    if (next.length === 0) break;
    levels.push(...next);
  }
  return levels;
};

const percentLevels = 4;

const unpercentedLevels = (written: Decoded, first: RegExp) => {
  const levels: Array<Decoded> = [];
  let level = inside(written, first, unpercented);
  while (level.length > 0 && levels.length < percentLevels) {
    levels.push(...level);
    level = level.flatMap((last) => (last.text.includes("%") ? inside(last, percent, unpercented) : []));
  }
  return levels;
};

const readings = (text: string): ReadonlyArray<Decoded> => {
  const written: Decoded = { text, original: (range) => range };
  const bases = [written, ...(text.includes("&") ? inside(written, htmlEntity, unentitied) : []), ...(text.includes("\n") ? inside(written, wrappedLine, () => "") : [])];
  return bases.flatMap(unescapedLevels).flatMap((base) => [
    base,
    ...(base.text.includes("%") ? unpercentedLevels(base, percent).flatMap(unescapedLevels) : []),
    ...(base.text.includes("+") ? unpercentedLevels(base, percentOrPlus).flatMap(unescapedLevels) : []),
  ]);
};

const rules = ["known", "name", "param", "header", "shape"] as const;

type Rule = (typeof rules)[number];

type Mark = Range & { readonly rule: Rule };

export type Marker = (rule: Rule, written: string) => string;

const markerOf: Marker = (rule) => `[redacted:${rule}]`;

const plainName = (name: string) => name.toLowerCase().replace(/[-_]/gu, "");

const isOfCard = (name: string, above: string) => /^number$/iu.test(name) && /card$/u.test(plainName(above));

const namesIn = (name: string) => {
  const parts = plainName(name).split(/[[\]]+/u).filter((part) => part !== "");
  return parts.map((part, index) => (isOfCard(part, parts[index - 1] ?? "") ? `card${part}` : part));
};

const headerNames = ["cookie", "set-cookie", "authorization", "proxy-authorization"].map(plainName);

const listed = [...headerNames, ...["passphrase", "secret", "client_secret", "access_token", "refresh_token", "id_token", "auth_token", "x-auth-token", "sessionid", "jsessionid", "samlresponse", "api_key", "x-api-key", "private_key"].map(plainName)];

const lengthy = /^(?:token|session)$/u;

export interface CodeName {
  readonly name: RegExp;
  readonly value: { readonly test: (text: string) => boolean };
  readonly numbers: boolean;
}

export type CredentialName = string | RegExp | CodeName;

const isCodeName = (name: CredentialName): name is CodeName => typeof name === "object" && !(name instanceof RegExp);

const lengthFloor = 16;

const nameFloor = 8;

const password = /password(?!(?:policy|rules|strength|length)$)|passwd|(?:^|user|new|old)(?:pass|pwd|pw)\d?$/u;

export const isPasswordName = (name: string) => namesIn(name).some((key) => password.test(key));

type Names = {
  readonly always: (name: string) => boolean;
  readonly inline: (name: string) => boolean;
  readonly strongest: (labels: ReadonlyArray<string>) => string | undefined;
  readonly covers: (name: string, value: () => string) => boolean;
  readonly numbers: (name: string, value: () => string) => boolean;
};

const once = <A>(find: (name: string) => A) => {
  const known = new Map<string, { readonly found: A }>();
  return (name: string): A => {
    const held = known.get(name) ?? { found: find(name) };
    if (known.size < namesKept) known.set(name, held);
    return held.found;
  };
};

const namesKept = 4096;

const naming = (credentials: ReadonlyArray<CredentialName>): Names => {
  const extra = credentials.filter((name) => typeof name === "string");
  const patterns = credentials.filter((name) => name instanceof RegExp);
  const codes = credentials.filter(isCodeName);
  const codesOf = once((name) => codes.filter((code) => namesIn(name).some((key) => code.name.test(key))));
  const floorOf = once((name) => {
    const keys = namesIn(name);
    if (keys.some((key) => patterns.some((pattern) => pattern.test(key)))) return nameFloor;
    return keys.some((key) => lengthy.test(key)) ? lengthFloor : undefined;
  });
  const [names, inline] = [new Set([...listed, ...extra.map(plainName)]), new Set([...headerNames, ...["x-api-key", "x-auth-token"].map(plainName), ...extra.map(plainName)])];
  const within = (known: ReadonlySet<string>) => (name: string) => namesIn(name).some((key) => known.has(key) || key.includes("csrf") || key.includes("xsrf"));
  const listedOrCsrf = within(names);
  const always = once((name) => listedOrCsrf(name) || isPasswordName(name));
  const covers = (name: string, value: () => string) => {
    if (always(name)) return true;
    const [floor, ofCode] = [floorOf(name), codesOf(name)];
    if (floor === undefined && ofCode.length === 0) return false;
    const text = value();
    if (ofCode.some((code) => code.value.test(text.trim()))) return true;
    if (floor === undefined) return false;
    return text.length >= floor && !/\s/u.test(text);
  };
  return { always, inline: once(within(inline)), strongest: (labels) => labels.find(always) ?? labels.find((label) => floorOf(label) !== undefined) ?? labels.find((label) => codesOf(label).length > 0), covers, numbers: (name, value) => always(name) || codesOf(name).some((code) => code.numbers && code.value.test(value())) };
};

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

type Values = { readonly heads: RegExp; readonly rule: Rule; readonly name: (match: RegExpExecArray) => string; readonly value: (written: string, match: RegExpExecArray) => string; readonly endOf: (start: number, match: RegExpExecArray) => number };

const inspected = 8192;

const underNames = (text: string, covers: Names["covers"], { heads, rule, name, value, endOf }: Values): ReadonlyArray<Mark> => {
  const marks: Array<Mark> = [];
  let end = 0;
  for (const match of text.matchAll(heads)) {
    const start = match.index + match[0].length;
    if (start < end) continue;
    if (!covers(name(match), () => value(text.slice(start, Math.min(endOf(start, match), start + inspected)), match))) continue;
    end = endOf(start, match);
    marks.push({ start, end, rule });
  }
  return marks;
};

const remembered = (find: (from: number) => number) => {
  let known = { from: 0, end: -1 };
  return (from: number) => {
    if (from < known.from || from > known.end) known = { from, end: find(from) };
    return known.end;
  };
};

const firstOf = (text: string, pattern: RegExp) =>
  remembered((from) => {
    pattern.lastIndex = from;
    return pattern.exec(text)?.index ?? text.length;
  });

const perQuote = (find: (quote: string, from: number) => number) => {
  const known = new Map<string, (from: number) => number>();
  return (quote: string, from: number) => {
    const made = known.get(quote) ?? remembered((start) => find(quote, start));
    known.set(quote, made);
    return made(from);
  };
};

const closings = (text: string) =>
  perQuote((quote, from) => {
    let at = text.indexOf(quote, from);
    while (at > from && text[at - 1] === "\\") at = text.indexOf(quote, at + 1);
    return at < 0 ? text.length : at;
  });

const listEnds = (text: string) => {
  const closing = closings(text);
  return perQuote((quote, from) => {
    let at = from;
    while (at < text.length && text[at] !== "]") at = text.startsWith(quote, at) ? closing(quote, at + quote.length) + quote.length : at + 1;
    return Math.min(at, text.length);
  });
};

const isQuote = (character: string | undefined): character is string => character === '"' || character === "'";

const params = (text: string, { covers }: Names) => {
  const form = /^[^=&?#;\s]+=/u.test(text) && !/\s/u.test(text);
  const [closing, end, space] = [closings(text), firstOf(text, form ? /&/gu : /[&#\s]|(?<!\\)\\*"/gu), firstOf(text, /\s/gu)];
  return underNames(text, covers, {
    heads: /(?<=(^|[=?&#;,\s"'({[]))([^=&#?;,\s"'({[]+(?:\[[^=&#?;,\s"'({[\]]*\]){0,8})=/gu,
    rule: "param",
    name: (match) => decoded(match[2] ?? ""),
    value: decoded,
    endOf: (start, match) => {
      const quote = text[start];
      if (form) return end(start);
      if (isQuote(quote)) return Math.min(closing(quote, start + 1) + 1, text.length);
      return (match[1] ?? "").trim() === "" ? space(start) : end(start);
    },
  });
};

const codeFloor = 8;

const redirectCodes = (text: string): ReadonlyArray<Mark> =>
  [...text.matchAll(/[^\s"'<>]+/gu)].flatMap(({ 0: run, index }) => {
    if (!/(?:^|[?&#])(?:state|grant_type)=/u.test(run)) return [];
    return [...run.matchAll(/(?:^|[?&#])(?:code|code_verifier)=([^&#]+)/gu)].filter((match) => (match[1]?.length ?? 0) >= codeFloor).map((match): Mark => {
      const end = index + match.index + match[0].length;
      return { start: end - (match[1]?.length ?? 0), end, rule: "param" };
    });
  });

const ordinaryCode = String.raw`(?:post|postal|zip|bar|(?<!\p{L})(?:qr|hs)|product|country|area|error|status)[ _-]?`;

const directly = String.raw`[^\p{L}\p{N}\r\n"]*(?:(?:is|ist|no|nr|number|nummer)[^\p{L}\p{N}\r\n"]*)?\p{N}`;

const spokenCode = new RegExp(String.raw`(?:(?:(?<!${ordinaryCode})code|code(?!${directly}))|(?<![\p{L}\p{N}])(?:pin|otp|tan))(?![\p{L}\p{N}])[^\p{N}\r\n"]{0,24}(?<![\p{N}.,])(\p{N}{3}[ -]?\p{N}{3}|\p{N}{7,8})(?![\p{N}])`, "giu");

const spokenCodes = (text: string): ReadonlyArray<Mark> =>
  [...text.matchAll(spokenCode)].map(({ 0: whole, 1: code = "", index }): Mark => ({ start: index + whole.length - code.length, end: index + whole.length, rule: "shape" }));

const multipart = (text: string, { covers }: Names) =>
  underNames(text, covers, {
    heads: /content-disposition:[ \t]*form-data;[^\r\n]{0,256}?\bname="([^"\r\n]{0,256})"[^\r\n]{0,1024}\r?\n(?:[^\r\n]+\r?\n){0,8}\r?\n/giu,
    rule: "param",
    name: (match) => match[1] ?? "",
    value: (written) => written,
    endOf: firstOf(text, /\r?\n--/gu),
  });

const quotedAttribute = (tag: string, name: RegExp) => {
  const match = name.exec(tag);
  const value = match?.[2] ?? "";
  return match === null || value === "" ? undefined : { value, start: match.index + match[0].length - 1 - value.length };
};

const attributes = (tag: string) => {
  const found = [...tag.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:(["'])(.*?)\2|([^\s"'<>]+)))?/gsu)].map(({ 0: whole, 1: name = "", 2: quote, 3: quoted, 4: bare, index }) => {
    const value = quoted ?? bare ?? "";
    return { name: name.toLowerCase(), value, start: index + whole.length - (quote === undefined ? 0 : 1) - value.length };
  });
  return (...names: ReadonlyArray<string>) => found.find(({ name, value }) => names.includes(name) && value !== "");
};

const tags = [/<(?:input|meta)\b[^<>]*>/giu, /<(?:input|meta)\b[^<>"']*(?:(?:"[^"]*"|'[^']*')[^<>"']*)*>/giu];

const fields = (text: string, { covers }: Names) =>
  tags.flatMap((pattern) => [...text.matchAll(pattern)]).flatMap(({ 0: tag, index }): ReadonlyArray<Mark> => {
    const written = attributes(tag);
    const read = [
      ...["name", "type", "autocomplete"].map((label) => ({ name: written(label), held: written("value", "content") })),
      { name: quotedAttribute(tag, /(?<![\w-])name\s*=\s*(["'])(.*?)\1/isu), held: quotedAttribute(tag, /(?<![\w-])(?:value|content)\s*=\s*(["'])(.*?)\1/isu) },
    ];
    return read.flatMap(({ name, held }): ReadonlyArray<Mark> => (name === undefined || held === undefined || !covers(name.value, () => held.value) ? [] : [{ start: index + held.start, end: index + held.start + held.value.length, rule: "param" }]));
  });

const elements = (text: string, { covers }: Names) => {
  const [closed, tag] = [firstOf(text, /\]\]>/gu), firstOf(text, /</gu)];
  return underNames(text, covers, {
    heads: /<(?:[\w.-]{1,64}:)?([A-Za-z_][\w.-]{0,127})(?:\s[^<>]{0,1024})?>\s*(<!\[CDATA\[\s*)?/gu,
    rule: "name",
    name: (match) => match[1] ?? "",
    value: (written) => written.trimEnd(),
    endOf: (start, match) => (match[2] === undefined ? tag : closed)(start),
  });
};

const userInfo = (text: string): ReadonlyArray<Mark> =>
  [...text.matchAll(/:\/\/([^\s/?#"'<>]+)@/gu)].flatMap(({ 0: whole, 1: user = "", index }): ReadonlyArray<Mark> => {
    const [end, colon] = [index + whole.length - 1, user.indexOf(":")];
    if (colon < 0 && user.length < lengthFloor) return [];
    return [{ start: colon >= lengthFloor ? end - user.length : end - user.length + colon + 1, end, rule: "param" }];
  });

const deepestIndent = 64;

const lineEnds = (text: string) => {
  const ends = new Map<number | undefined, (from: number) => number>();
  return (indent?: number) => {
    const deeper = indent === undefined ? "" : `[ \\t]{${indent + 1},}\\S|`;
    const found = ends.get(indent) ?? firstOf(text, new RegExp(`(?:\\r?\\n(?!${deeper}[ \\t]+(?![\\w-]+[ \\t]*:)\\S)|\\r(?!\\n)|$(?![\\s\\S]))`, "gu"));
    ends.set(indent, found);
    return found;
  };
};

const headers = (text: string, { covers, inline }: Names) => {
  const [closing, folded, line] = [closings(text), lineEnds(text), firstOf(text, /[\r\n]/gu)];
  const opening = (match: RegExpExecArray) => text[match.index + (match[1] ?? "").length - 1];
  const upTo = (quoted: (from: number) => number, bare: (match: RegExpExecArray) => (from: number) => number) => (start: number, match: RegExpExecArray) => {
    const before = opening(match);
    if (isQuote(before)) return Math.min(closing(before, start), quoted(start));
    return isQuote(text[start]) ? start : bare(match)(start);
  };
  const name = (match: RegExpExecArray) => match[2] ?? "";
  const value = (written: string, match: RegExpExecArray) => (isQuote(opening(match)) ? written : (/^[^\r\n]*/u.exec(written)?.[0] ?? "")).trimEnd();
  const below = upTo(folded(), (match) => folded(Math.min(/^[ \t]*/u.exec(match[1] ?? "")?.[0].length ?? 0, deepestIndent)));
  const lines = underNames(text, covers, { heads: /^([^\w\r\n\u2028\u2029]*)(\w[\w!#$%&'*+.^`|~-]*)[ \t]*:[ \t]*/gmu, rule: "header", name, value, endOf: below });
  const inLines = underNames(text, inline, { heads: /(?<![\w-])()(\w[\w-]*)[ \t]*:[ \t]*/gu, rule: "header", name, value, endOf: upTo(line, () => line) });
  return [...lines, ...inLines];
};

const firstQuoted = (written: string, quote: string) => {
  const start = written.indexOf(quote) + 1;
  const end = written.indexOf(quote, start);
  return start === 0 ? "" : written.slice(start, end < 0 ? written.length : end);
};

const members = (text: string, { covers }: Names) => {
  const [closing, number, list] = [closings(text), firstOf(text, /[^\d.eE+-]/gu), listEnds(text)];
  return underNames(text, covers, {
    heads: /(?<!\\)(\\*)"([^"\\]{1,128})\1"\s*:\s*(?:(\[)\s*(?=\1"|-?\d)|(?=-?\d)|(\1"))/gu,
    rule: "name",
    name: (match) => match[2] ?? "",
    value: (written, match) => (match[4] !== undefined ? written : match[3] === undefined ? "" : firstQuoted(written, '"')),
    endOf: (start, match) => {
      if (match[4] !== undefined) return closing(match[4], start);
      return match[3] === undefined ? number(start) : list(`${match[1] ?? ""}"`, start);
    },
  });
};

const numbered = (text: string, { numbers }: Names) => {
  const [number, list] = [firstOf(text, /[^\d.eE+-]/gu), firstOf(text, /\]/gu)];
  return underNames(text, numbers, {
    heads: /(?<![\w\\$-])(?:\\*["'])?([\w-]{1,128})(?:\\*["'])?\s*:\s*(\[\s*)?(?=-?\d)/gu,
    rule: "name",
    name: (match) => match[1] ?? "",
    value: (written) => written,
    endOf: (start, match) => (match[2] === undefined ? number : list)(start),
  });
};

const labelsIn = (fields: string) => [...fields.matchAll(/"(?:name|key)\\*"\s*:\s*\\*"([^"\\]{1,128})/giu)].map((match) => match[1] ?? "");

const pairs = (text: string, { covers, strongest }: Names) => {
  const closing = closings(text);
  return underNames(text, covers, {
    heads: /(?<!\\)(\\*)"(?:name|key)\1"\s*:\s*\1"([^"\\]{1,128})\1"\s*,\s*(?:\1"[^"\\]{1,128}\1"\s*:\s*(?:\1"[^"\\]{0,256}\1"|[\w.+-]{1,64})\s*,\s*){0,6}\1"value\1"\s*:\s*(\1")/giu,
    rule: "name",
    name: (match) => strongest(labelsIn(match[0])) ?? match[2] ?? "",
    value: (written) => written,
    endOf: (start, match) => closing(match[3] ?? "", start),
  });
};

const heldBelow = /^value$/iu;

const describing = /^(?:type|title|label|placeholder|description|error|message|pattern|autocomplete)$/iu;

const isLabel = (text: string) => !/\s/u.test(text) && isPasswordName(text);

const belowPasswords = (text: string): ReadonlyArray<Mark> => {
  const [closing, marks] = [closings(text), new Array<Mark>()];
  let end = 0;
  for (const match of text.matchAll(/(?<!\\)(\\*)"([^"\\]{1,128})\1"\s*:\s*(\[\s*)?\{/gu)) {
    if (match.index < end || !isPasswordName(match[2] ?? "")) continue;
    const quote = `${match[1] ?? ""}"`;
    const levels = match[3] === undefined ? [false] : [false, false];
    let describes = false;
    for (end = match.index + match[0].length; end < text.length && levels.length > 0; end += 1) {
      const character = text[end] ?? "";
      if (character === "{" || character === "[") levels.push(describes || levels.at(-1) === true);
      else if (character === "}" || character === "]") levels.pop();
      if (character === "," || character === "{" || character === "[") describes = false;
      if (character !== '"' || !text.startsWith(quote, end + 1 - quote.length)) continue;
      const start = end + 1;
      const stop = closing(quote, start);
      end = stop + quote.length - 1;
      if (/^\s{0,64}:/u.test(text.slice(end + 1, end + 66))) describes = describing.test(text.slice(start, Math.min(stop, start + 128)));
      else if (!describes && levels.at(-1) === false) marks.push({ start, end: stop, rule: "name" });
    }
  }
  return marks;
};

const underValue = (text: string, { always }: Names) => {
  const closing = closings(text);
  return underNames(text, always, {
    heads: /(?<!\\)(\\*)"([^"\\]{1,128})\1"\s*:\s*(?:\[\s*)?\{\s*(?:\1"[^"\\]{1,128}\1"\s*:\s*(?:\1"[^"\\]{0,256}\1"|[\w.+-]{1,64})\s*,\s*){0,6}\1"value\1"\s*:\s*(\1")/giu,
    rule: "name",
    name: (match) => match[2] ?? "",
    value: (written) => written,
    endOf: (start, match) => closing(match[3] ?? "", start),
  });
};

const besidePasswords = (text: string) => {
  const closing = closings(text);
  return underNames(text, isLabel, {
    heads: /(?<!\\)(\\*)"[^"\\]{1,128}\1"\s*:\s*\1"(?=[^"\\\s]*(?:pass|pwd|pw))([^"\\\s]{1,128})\1"\s*,\s*(?:\1"[^"\\]{1,128}\1"\s*:\s*(?:\1"[^"\\]{0,256}\1"|[\w.+-]{1,64})\s*,\s*){0,6}\1"value\1"\s*:\s*(\1")/giu,
    rule: "name",
    name: (match) => match[2] ?? "",
    value: (written) => written,
    endOf: (start, match) => closing(match[3] ?? "", start),
  });
};

const literals = (text: string, { covers }: Names) => {
  const [closing, list] = [closings(text), listEnds(text)];
  return underNames(text, covers, {
    heads: /(?<![\w\\-])([\w-]+)["']?[ \t]*(?::|=>?)\s*(?:(\[)\s*(?=["'])|(["']))/gu,
    rule: "name",
    name: (match) => match[1] ?? "",
    value: (written, match) => (match[3] === undefined ? firstQuoted(written, written.slice(0, 1)) : written),
    endOf: (start, match) => (match[3] === undefined ? list(text[start] ?? "", start) : closing(match[3], start)),
  });
};

const headerLimit = 8192;

const shortestHeader = Math.ceil(('{"alg":1}'.length * 4) / 3);

const mayBeginObject = /^[eICD7]/u;

const base64Text = (text: string) => {
  try {
    const bytes = Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (character) => character.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
};

type Protected = "none" | "signed" | "encrypted" | "unread";

const protectedHeader = (segment: string): Protected => {
  if (segment.length > headerLimit) return "unread";
  if (segment.length < shortestHeader || !mayBeginObject.test(segment)) return "none";
  const text = base64Text(segment);
  if (text === undefined || !text.trimStart().startsWith("{")) return "none";
  try {
    const header: unknown = JSON.parse(text);
    if (typeof header !== "object" || header === null || !("alg" in header)) return "none";
    return "enc" in header ? "encrypted" : "signed";
  } catch {
    return "none";
  }
};

const segmentCount: Readonly<Record<Protected, (left: number) => number>> = {
  none: () => 0,
  signed: (left) => (left >= 3 ? 3 : 0),
  encrypted: (left) => (left >= 5 ? 5 : left >= 3 ? 3 : 0),
  unread: (left) => (left >= 5 ? 5 : left >= 3 ? 3 : 0),
};

const prefixes = 8;

const tokenIn = (segment: string, left: number) => {
  if (left < 3) return undefined;
  const count = segmentCount[protectedHeader(segment)](left);
  if (count > 0) return { count, offset: 0 };
  for (const { index } of [...segment.slice(0, headerLimit).matchAll(/[-_](?=[eICD])/gu)].slice(0, prefixes)) {
    const after = segmentCount[protectedHeader(segment.slice(index + 1))](left);
    if (after > 0) return { count: after, offset: index + 1 };
  }
  return undefined;
};

const tokens = (text: string): ReadonlyArray<Mark> =>
  [...text.matchAll(/[\w-]+={0,2}(?:\.[\w-]*={0,2})*/gu)].flatMap((match) => {
    const segments = match[0].split(".");
    const marks: Array<Mark> = [];
    let start = match.index;
    for (let index = 0; index < segments.length; ) {
      const found = tokenIn(segments[index] ?? "", segments.length - index);
      const count = found?.count ?? 1;
      const length = segments.slice(index, index + count).join(".").length;
      if (found !== undefined) marks.push({ start: start + found.offset, end: start + length, rule: "shape" });
      start += length + 1;
      index += count;
    }
    return marks;
  });

const bearers = (text: string): ReadonlyArray<Mark> =>
  [...text.matchAll(/(?<![a-z])bearer(?:[ \t]|%20){1,64}(?!(?:realm|scope|error|error_description|error_uri|resource_metadata)=)([^\s,;"'<>\\]+)/giu)].map((match) => {
    const end = match.index + match[0].length;
    return { start: end - (match[1]?.length ?? 0), end, rule: "shape" };
  });

const bytesIn = (run: string) => {
  const characters = run.replace(/=+$/u, "").replaceAll("-", "+").replaceAll("_", "/");
  return atob(characters.length % 4 === 1 ? characters.slice(0, -1) : characters);
};

const isLogin = (value: string) => {
  try {
    const bytes = bytesIn(value);
    if (/^[\x20-\x7e]*:/u.test(bytes) || (bytes.includes(":") && /^[\x20-\x7e\xa0-\xff]*$/u.test(bytes))) return true;
    return /^[^\p{Cc}:]*:/u.test(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes, (character) => character.charCodeAt(0))));
  } catch {
    return false;
  }
};

const privateKeys = (text: string): ReadonlyArray<Mark> =>
  [...text.matchAll(/-----BEGIN [A-Z ]{0,64}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,64}PRIVATE KEY-----|$(?![\s\S]))/gu)].map(({ 0: key, index }) => ({ start: index, end: index + key.length, rule: "shape" }));

const basics = (text: string): ReadonlyArray<Mark> =>
  [...text.matchAll(/(?<![a-z])basic(?:[ \t]|%20){1,64}([\w+/-]+={0,2})/giu)].flatMap((match): ReadonlyArray<Mark> => {
    const [whole, value = ""] = match;
    const end = match.index + whole.length;
    return isLogin(value) ? [{ start: end - value.length, end, rule: "shape" }] : [];
  });

const tooDeep = new RegExp(`%(?:25){${percentLevels},}`, "u");

const unreadRuns = (text: string): ReadonlyArray<Mark> =>
  tooDeep.test(text) ? [...text.matchAll(/[^\s"'<>]+/gu)].filter(({ 0: run }) => tooDeep.test(run)).map(({ 0: run, index }) => ({ start: index, end: index + run.length, rule: "shape" })) : [];

const recognizable = /[:=.%&<\\\n]|bearer|basic|code\b|\b(?:pin|otp|tan)\b|-----BEGIN/iu;

const recognized = (text: string, names: Names) => [
  ...unreadRuns(text),
  ...(recognizable.test(text) ? readings(text) : []).flatMap(({ text: read, original }) =>
    [
      ...members(read, names),
      ...numbered(read, names),
      ...pairs(read, names),
      ...underValue(read, names),
      ...belowPasswords(read),
      ...besidePasswords(read),
      ...literals(read, names),
      ...params(read, names),
      ...redirectCodes(read),
      ...spokenCodes(read),
      ...multipart(read, names),
      ...fields(read, names),
      ...elements(read, names),
      ...userInfo(read),
      ...headers(read, names),
      ...tokens(read),
      ...bearers(read),
      ...basics(read),
      ...privateKeys(read),
    ].map((mark): Mark => ({ ...original(mark), rule: mark.rule })),
  ),
];

const joined = (marks: ReadonlyArray<Mark>) => {
  const merged: Array<Mark> = [];
  for (const mark of marks.filter(({ start, end }) => end > start).toSorted((left, right) => left.start - right.start)) {
    const last = merged.at(-1);
    if (last === undefined || mark.start >= last.end) merged.push(mark);
    else merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, mark.end), rule: rules.indexOf(mark.rule) < rules.indexOf(last.rule) ? mark.rule : last.rule };
  }
  return merged;
};

type Replacement = Range & { readonly copy: string };

const spliced = (text: string, replacements: ReadonlyArray<Replacement>) => {
  const parts: Array<string> = [];
  let at = 0;
  for (const { start, end, copy } of replacements.toSorted((left, right) => left.start - right.start || right.end - left.end)) {
    if (start < at) continue;
    parts.push(text.slice(at, start), copy);
    at = end;
  }
  return parts.join("") + text.slice(at);
};

const masked = (text: string, marks: ReadonlyArray<Mark>, marker: Marker) => spliced(text, joined(marks).map(({ start, end, rule }) => ({ start, end, copy: marker(rule, text.slice(start, end)) })));

const nodeOf = (value: Json): Node => {
  if (typeof value === "number") return new NumberText(JSON.stringify(value));
  if (Array.isArray(value)) return value.map(nodeOf);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, nodeOf(inner)]));
  return value;
};

const jsonOf = (node: Node): Json => {
  if (node instanceof NumberText) return Number(node.source);
  if (isList(node)) return node.map(jsonOf);
  if (typeof node === "object" && node !== null) return Object.fromEntries(Object.entries(node).map(([key, inner]) => [key, jsonOf(inner)]));
  return node;
};

type Segment = Range & { readonly node: Node };

const openings = 4;

const segmentIn = (text: string, offset: number): ReadonlyArray<Segment> => {
  const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]")) + 1;
  let start = -1;
  for (let opening = 0; opening < openings; opening += 1) {
    const next = text.slice(start + 1).search(/[[{]/u);
    start += next + 1;
    if (next < 0 || start >= end) return [];
    const node = parsed(text.slice(start, end));
    if (node !== undefined) return [{ start: offset + start, end: offset + end, node }];
  }
  return [];
};

const embedded = (text: string): ReadonlyArray<Segment> => {
  const last = segmentIn(text, 0);
  const before = text.slice(0, last[0]?.start ?? text.length);
  return [...[...before.matchAll(/[^\r\n]+/gu)].flatMap(({ 0: line, index }) => segmentIn(line, index)), ...last];
};

const contentOf = (text: string, { start, end }: Range): Range => {
  const json = text.slice(start, end);
  return { start: start + Math.max(0, json.search(/[^\s[]/u)), end: end - (/[\s\]]*$/u.exec(json.slice(-64))?.[0].length ?? 0) };
};

const jsonLeaf = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|-?\d[\d.eE+-]*|true|false|null/gu;

const compact = (json: string) => json.replace(/("[^"\\]*(?:\\[\s\S][^"\\]*)*")|\s+/gu, (_, quoted?: string) => quoted ?? "");

const acrossLeaves = (json: string, marks: ReadonlyArray<Mark>) => {
  if (marks.length === 0) return [];
  const leaves = [...json.matchAll(jsonLeaf)].map(({ 0: leaf, index }): Range => (leaf.startsWith('"') ? { start: index + 1, end: index + leaf.length - 1 } : { start: index, end: index + leaf.length }));
  let at = 0;
  return marks.toSorted((left, right) => left.start - right.start).filter(({ start, end }) => {
    while ((leaves[at]?.end ?? Infinity) < start) at += 1;
    const leaf = leaves[at];
    return leaf === undefined || start < leaf.start || end > leaf.end;
  });
};

const redactor = (comparison: Established, names: Names, marker: Marker, found: (value: string) => void = () => {}) => {
  const known = (text: string) => Effect.map(comparison.find(text), (ranges) => ranges.map((range): Mark => ({ ...range, rule: "known" })));

  const inJson = (text: string, node: Node, depth: number): Effect.Effect<string | undefined, CustodianUnavailable> =>
    Effect.gen(function* () {
      const across = acrossLeaves(text, yield* known(text));
      const kept = across.length === 0 ? node : parsed(masked(text, across, (rule, written) => JSON.stringify(marker(rule, written))));
      if (kept === undefined || (typeof kept === "string" && typeof node !== "string")) return undefined;
      const copy = textOf(yield* inNode(kept, depth + 1));
      return copy === textOf(node) && copy === compact(text) ? text : copy;
    });

  const inPlainText = (text: string, depth: number): Effect.Effect<string, CustodianUnavailable> =>
    Effect.gen(function* () {
      const ruled = recognized(text, names);
      for (const { start, end, rule } of ruled) if (rule !== "shape") found(text.slice(start, end));
      const marks = joined([...(yield* known(text)), ...ruled]);
      const copies: Array<Replacement> = [];
      let next = 0;
      for (const { start, end, node } of depth < parseDepth ? embedded(text) : []) {
        while ((marks[next]?.end ?? Infinity) <= start) next += 1;
        const content = contentOf(text, { start, end });
        let crossed = false;
        for (let at = next; (marks[at]?.start ?? Infinity) < end; at += 1) crossed ||= marks.slice(at, at + 1).some((mark) => mark.start < start || mark.end > end || (mark.start <= content.start && mark.end >= content.end));
        const copy = crossed ? undefined : yield* inJson(text.slice(start, end), node, depth);
        if (copy !== undefined) copies.push({ start, end, copy });
      }
      return spliced(text, [...copies, ...marks.map(({ start, end, rule }) => ({ start, end, copy: marker(rule, text.slice(start, end)) }))]);
    });

  const inKeys = (keys: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const copies = yield* Effect.forEach(keys, (key) => inPlainText(key, parseDepth));
      const used = new Set(keys.filter((key, index) => copies[index] === key));
      const counts = new Map<string, number>();
      return copies.map((copy, index) => {
        if (copy === keys[index]) return copy;
        const at = copy.indexOf("]", copy.lastIndexOf("[redacted:"));
        let [unique, count] = [copy, counts.get(copy) ?? 1];
        while (used.has(unique)) {
          count += 1;
          unique = `${copy.slice(0, at)}:${count}${copy.slice(at)}`;
        }
        counts.set(copy, count);
        used.add(unique);
        return unique;
      });
    });

  const inText = (text: string, depth: number, name?: string): Effect.Effect<string, CustodianUnavailable> =>
    Effect.gen(function* () {
      const whole = { start: 0, end: text.length };
      if (name !== undefined && names.covers(name, () => text)) {
        found(text);
        return masked(text, [...(yield* known(text)), { ...whole, rule: "name" }], marker);
      }
      const nested = depth < parseDepth ? parsed(text) : undefined;
      const copy = nested === undefined ? undefined : yield* inJson(text, nested, depth);
      return copy ?? (yield* inPlainText(text, depth));
    });

  const inScalar = (node: NumberText | boolean | null, name?: string) =>
    Effect.gen(function* () {
      const spelling = node instanceof NumberText ? node.source : String(node);
      const spellings = node instanceof NumberText ? [...new Set([spelling, JSON.stringify(Number(spelling))])] : [spelling];
      for (const text of spellings) {
        const [first] = joined(yield* known(text));
        if (first !== undefined && first.start === 0 && first.end === text.length) return marker("known", text);
      }
      if (!(node instanceof NumberText) || name === undefined || !names.numbers(name, () => spelling)) return node;
      found(spelling);
      return marker("name", spelling);
    });

  const inNode = (node: Node, depth: number, name?: string, above?: string): Effect.Effect<Node, CustodianUnavailable> =>
    Effect.gen(function* () {
      if (typeof node === "string") return yield* inText(node, depth, above ?? name);
      if (node === null || typeof node === "boolean" || node instanceof NumberText) return yield* inScalar(node, name);
      if (isList(node)) return yield* Effect.forEach(node, (inner) => inNode(inner, depth, name, above));
      const password = name !== undefined && isPasswordName(name) ? name : above;
      const labels = Object.entries(node).flatMap(([key, label]) => (typeof label === "string" && !heldBelow.test(key) && (/^(?:name|key)$/iu.test(key) || isLabel(label)) ? [label] : []));
      const keys = yield* inKeys(Object.keys(node));
      const entries: Array<readonly [string, Node]> = [];
      for (const [index, [key, inner]] of Object.entries(node).entries()) {
        const under = heldBelow.test(key) ? (names.strongest([...labels, ...(name === undefined ? [] : [name]), key]) ?? key) : name !== undefined && isOfCard(key, name) ? `card${key}` : key;
        entries.push([keys[index] ?? key, yield* inNode(inner, depth, under, describing.test(key) ? undefined : password)]);
      }
      return Object.fromEntries(entries);
    });

  return inNode;
};

export const redact: {
  (value: string, comparison: Established, names: ReadonlyArray<CredentialName>, marker?: Marker): Effect.Effect<RedactedText, CustodianUnavailable>;
  (value: Json, comparison: Established, names: ReadonlyArray<CredentialName>, marker?: Marker): Effect.Effect<RedactedJson, CustodianUnavailable>;
} = (value: Json, comparison: Established, names: ReadonlyArray<CredentialName>, marker: Marker = markerOf) =>
  Effect.suspend(() => Effect.map(redactor(comparison, naming(names), marker)(nodeOf(value), 0), (copy) => jsonOf(copy) as RedactedText));

export const holdsKnown = (text: string, comparison: Established): Effect.Effect<boolean, CustodianUnavailable> =>
  Effect.gen(function* () {
    for (const { text: level } of unescapedLevels({ text, original: (range) => range })) if ((yield* comparison.find(level)).length > 0) return true;
    return false;
  });

export const valuesUnderNames = (text: string, names: ReadonlyArray<CredentialName>): Effect.Effect<ReadonlySet<string>> =>
  Effect.suspend(() => {
    const values = new Set<string>();
    const found = (value: string) => void values.add(unquoted(value.trim()));
    return Effect.as(Effect.orDie(redactor(new EstablishedComparison([]), naming(names), markerOf, found)(text, 0)), values);
  });

export const serialized = (copy: RedactedJson) => JSON.stringify(copy) as RedactedText;

export const clip = (text: RedactedText, maxBytes: number) => text.slice(0, new TextEncoder().encodeInto(text, new Uint8Array(maxBytes)).read) as RedactedText;

export type Credential = { readonly value: string; readonly identified: boolean; readonly isCode?: true };

const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));

export const spellings = (value: string): ReadonlyArray<string> => {
  const percent = encodeURIComponent(value.toWellFormed());
  const standard = base64(new TextEncoder().encode(value));
  const urlSafe = standard.replaceAll("+", "-").replaceAll("/", "_");
  return [...new Set([value, percent, percent.replace(/%[0-9A-F]{2}/gu, (code) => code.toLowerCase()), standard, standard.replace(/=+$/u, ""), urlSafe, urlSafe.replace(/=+$/u, "")])];
};

const seed = 8;

const comparedPerCharacter = 256;

const comparedAtLeast = 1024 * 1024;

const firstTwo = (text: string, at: number) => ((text.charCodeAt(at) << 7) ^ text.charCodeAt(at + 1)) & 0xffff;

export const searching = (parts: ReadonlyArray<string>) => {
  const [short, long, starts] = [parts.filter((part) => part.length < seed), new Map<string, Map<number, Set<string>>>(), new Uint8Array(0x10000)];
  for (const part of parts.filter(({ length }) => length >= seed)) {
    const key = part.slice(0, seed);
    const lengths = long.get(key) ?? new Map<number, Set<string>>();
    long.set(key, lengths.set(part.length, (lengths.get(part.length) ?? new Set()).add(part)));
    starts[firstTwo(part, 0)] = 1;
  }
  const longestFirst = new Map([...long].map(([key, lengths]) => [key, [...lengths].toSorted(([left], [right]) => right - left)]));
  return function* (text: string): Generator<Range> {
    for (const part of short) for (let start = text.indexOf(part); start >= 0; start = text.indexOf(part, start + 1)) yield { start, end: start + part.length };
    if (longestFirst.size === 0) return;
    let [left, reach] = [text.length * comparedPerCharacter + comparedAtLeast, 0];
    for (let start = 0; start <= text.length - seed; start += 1) {
      if (starts[firstTwo(text, start)] === 0) continue;
      let end = reach;
      for (const [length, ofLength] of longestFirst.get(text.slice(start, start + seed)) ?? []) {
        if (start + length > text.length) continue;
        if (start + length <= end) break;
        left -= length;
        if (left < 0) return yield { start: 0, end: text.length };
        if (ofLength.has(text.slice(start, start + length))) end = start + length;
      }
      if (end > reach) yield { start, end };
      reach = end;
    }
  };
};

export const unquoted = (value: string) => (value.length > 1 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value);

const bytesOf = (value: string): ReadonlyArray<string> => [
  Array.from(new TextEncoder().encode(value), (byte) => String.fromCharCode(byte)).join(""),
  ...(/^[\x00-\xff]*$/u.test(value) ? [value] : []),
  value.replace(/[\s\S]/g, (unit) => String.fromCharCode(unit.charCodeAt(0) & 0xff, unit.charCodeAt(0) >> 8)),
];

const runFloor = 8;

const isOfBase64 = (text: string, at: number) => /^[\w+/-]$/u.test(text.charAt(at));

const coresOf = (bytes: string): ReadonlyArray<string> =>
  [0, 1, 2].flatMap((before) => {
    const whole = btoa("\0".repeat(before) + bytes);
    const core = whole.slice(Math.ceil((before * 8) / 6), Math.floor(((before + bytes.length) * 8) / 6));
    return [core, core.replaceAll("+", "-").replaceAll("/", "_")];
  });

const holdingOne = (values: ReadonlyArray<string>) => {
  const search = searching([...new Set(values.flatMap(coresOf))]);
  return function* (text: string): Generator<Range> {
    let reach = 0;
    for (const found of search(text)) {
      if (found.end <= reach) continue;
      let [start, end] = [Math.max(found.start, reach), found.end];
      while (start > reach && isOfBase64(text, start - 1)) start -= 1;
      while (end < text.length && isOfBase64(text, end)) end += 1;
      for (let padding = 0; padding < 2 && text[end] === "="; padding += 1) end += 1;
      reach = end;
      yield { start, end };
    }
  };
};

const codeSeed = 4;

const insideFrom = 6;

const around = 32;

const opens = /(?:^|["'>=&?#\r\n]|(?<![\d/])\/)[ \t]*$/u;

const closes = /^[ \t]*(?:$|["'<>&#?/\r\n])/u;

const opensInList = /(?:(?:["']\s*:|=|\[)\s*|,)$/u;

const closesInList = /^\s*[,;}\]]/u;

const stands = (text: string, start: number, end: number, isInside: boolean) => {
  const [before, after] = [text.slice(Math.max(0, start - around), start), text.slice(end, end + around)];
  return (opens.test(before) && closes.test(after)) || (opensInList.test(before) && closesInList.test(after)) || (isInside && !/[\p{L}\p{N}]$/u.test(before) && !/^[\p{L}\p{N}]/u.test(after));
};

const between = /[ \u00a0\u2007\u202f\u2010-\u2015\u2212.\u00b7\u2022-]/gu;

const widestGap = 3;

const codeEnd = 10;

const isOfWord = (text: string, at: number) => /^[\p{L}\p{N}]$/u.test(text.charAt(at));

export const withoutGaps = (value: string) => value.replace(between, "");

export const undivided = (value: string): string | undefined => {
  const code = withoutGaps(value);
  return /^[\p{L}\p{N}]+$/u.test(code) && code.length >= codeSeed && code.length <= codeEnd ? code : undefined;
};

const codesOf = (values: ReadonlyArray<string>) => new Set(values.flatMap((value) => undivided(value) ?? []));

const dividedFrom = (text: string, start: number, isWanted: (code: string, end: number, isDivided: boolean) => boolean) => {
  let [code, isDivided, gap] = ["", false, 0];
  for (let at = start; at < text.length && code.length <= codeEnd; at += 1) {
    if (isOfWord(text, at)) {
      code += text[at];
      gap = 0;
      if (!isOfWord(text, at + 1) && isWanted(code, at + 1, isDivided)) return at + 1;
    } else {
      gap += 1;
      if (gap > widestGap || withoutGaps(text.charAt(at)) !== "") return undefined;
      isDivided = true;
    }
  }
  return undefined;
};

const widestCut = 8;

const lettersFrom = (text: string, start: number) => {
  let [code, gap] = ["", 0];
  for (let at = start; at < text.length; at += 1) {
    gap = isOfWord(text, at) ? 0 : gap + 1;
    if (gap === 0) code += text[at];
    if (gap > widestCut || code.length > codeEnd) return "";
  }
  return code;
};

const startingWith = (codes: ReadonlySet<string>) => {
  const firsts = new Uint8Array(0x10000);
  for (const code of codes) firsts[code.charCodeAt(0)] = 1;
  return (text: string, start: number) => firsts[text.charCodeAt(start)] === 1 && !isOfWord(text, start - 1);
};

const dividing = (values: ReadonlyArray<string>) => {
  const codes = codesOf(values);
  const isStart = startingWith(codes);
  return function* (text: string): Generator<Range> {
    if (codes.size === 0) return;
    for (let start = 0; start <= text.length - codeSeed; start += 1) {
      const end = isStart(text, start) ? dividedFrom(text, start, (code, at, isDivided) => isDivided && codes.has(code) && stands(text, start, at, code.length >= insideFrom)) : undefined;
      if (end !== undefined) yield { start, end };
    }
  };
};

const standingAlone = (codes: ReadonlyArray<string>) => {
  const [inside, lengths, starts] = [new Map<string, boolean>(), new Map<string, Set<number>>(), new Uint8Array(0x10000)];
  for (const code of codes) for (const written of spellings(code)) {
    inside.set(written, written !== code || code.length >= insideFrom);
    const key = written.slice(0, codeSeed);
    lengths.set(key, (lengths.get(key) ?? new Set()).add(written.length));
    starts[firstTwo(written, 0)] = 1;
  }
  return function* (text: string): Generator<Range> {
    if (inside.size === 0) return;
    for (let start = 0; start <= text.length - codeSeed; start += 1) {
      if (starts[firstTwo(text, start)] === 0) continue;
      for (const length of lengths.get(text.slice(start, start + codeSeed)) ?? []) {
        const isInside = inside.get(text.slice(start, start + length));
        if (isInside !== undefined && stands(text, start, start + length, isInside)) yield { start, end: start + length };
      }
    }
  };
};

export const memoryCustodian = (id: string, credentials: ReadonlyArray<Credential>): Custodian => {
  const codes = [...new Set(credentials.flatMap(({ value, isCode }) => (isCode === true && value.length >= codeSeed ? [value] : [])))];
  const alone = standingAlone(codes);
  const values = [
    ...new Set(
      credentials.filter(({ isCode }) => isCode !== true).flatMap(({ value, identified }) => {
        const floor = identified ? 1 : lengthFloor;
        const bare = unquoted(value);
        return bare.length < floor ? [] : [value, bare, ...(decoded(bare).length < floor ? [] : [decoded(bare)])];
      }),
    ),
  ];
  const written = searching([...new Set(values.flatMap(spellings))]);
  const holding = holdingOne([...new Set([...values, ...codes].filter((value) => value.length >= runFloor).flatMap(bytesOf))]);
  const divided = dividing([...values, ...codes]);
  const find = (text: string) => readings(text).flatMap(({ text: read, original }) => [...written(read), ...holding(read), ...alone(read), ...divided(read)].map(original));
  return { id, find: (text) => Effect.sync(() => (credentials.length === 0 ? [] : find(text))) };
};

const widestSpelling = 12;

const beginning = 3;

const unfinished = [/(?:%(?:25)*[\da-f]?|\\+(?:u[\da-f]{0,3}|x[\da-f]?)?|&[#\w]{0,8})$/iu, /(?:%(?:25)*[\da-f]{2}){1,3}(?:%(?:25)*[\da-f]?)?$/iu];

const endings = (text: string) => {
  const once = unfinished.map((end) => text.replace(end, ""));
  return [...new Set([text, ...once, ...once.flatMap((rest) => unfinished.map((end) => rest.replace(end, "")))])];
};

const isAscending = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const beginningOne = (values: ReadonlyArray<string>) => {
  const sorted = [...new Set(values)].toSorted(isAscending);
  return (text: string) => {
    let [low, high] = [0, sorted.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((sorted[middle] ?? "") < text) low = middle + 1;
      else high = middle;
    }
    return sorted[low]?.startsWith(text) === true;
  };
};

export const withoutBeginning = (values: ReadonlyArray<string>) => {
  const all = [...new Set(values.flatMap((value) => [value, unquoted(value), ...bytesOf(value).flatMap(coresOf)]))].filter((value) => value !== "");
  const codes = codesOf(values);
  const longest = all.reduce((most, { length }) => Math.max(most, length), codes.size === 0 ? 0 : codeEnd * (widestCut + 1));
  const [firsts, begins, isStart] = [new Set(all.map(([first]) => first)), beginningOne(all), startingWith(codes)];
  const beginsCode = beginningOne([...codes]);
  const isBeginning = (text: string, at: number) => {
    if (firsts.has(text[at]) && begins(text.slice(at))) return true;
    const code = isStart(text, at) ? lettersFrom(text, at) : "";
    return code.length >= beginning && beginsCode(code);
  };
  const startIn = (text: string) => {
    for (let at = Math.max(0, text.length - longest); at <= text.length - beginning; at += 1) if (isBeginning(text, at)) return at;
    return undefined;
  };
  return (text: RedactedText): RedactedText => {
    const from = Math.max(0, text.length - widestSpelling * longest);
    const tail = text.slice(from);
    const starts = endings(tail).flatMap(readings).flatMap(({ text: read, original }) => {
      const found = endings(read).flatMap((whole) => startIn(whole) ?? []);
      return found.length === 0 ? [] : [original({ start: Math.min(...found), end: read.length }).start];
    });
    return starts.length === 0 ? text : (text.slice(0, from + Math.min(...starts)) as RedactedText);
  };
};

const cookieFloor = 8;

const removedCookie = /;\s*(?:max-age=(?:0|-\d+)\s*(?:;|$)|expires=[^;]*\b1970\b)/iu;

const cookieValue = (pair: string) => {
  const at = pair.indexOf("=");
  return at < 0 ? "" : pair.slice(at + 1).trim();
};

export const fromSetCookie = (header: string): ReadonlyArray<Credential> => {
  const cookies = header.split(/[\r\n]+/u).flatMap((line) => [line, ...line.split(/,(?=\s*[^;,=\s]+=)/u)]);
  const values = cookies.filter((cookie) => !removedCookie.test(cookie)).map((cookie) => cookieValue(cookie.split(";")[0] ?? ""));
  return [...new Set(values)].filter((value) => unquoted(value).length >= cookieFloor).map((value) => ({ value, identified: true }));
};

const scheme = /^(?:(?:bearer|basic)[ \t]+(.+)|[\w-]+[ \t]+(\S+))$/iu;

export const fromMaskedHeader = (name: string, value: string): ReadonlyArray<Credential> => {
  const complete = value.trim();
  if (complete === "") return [];
  const [, known, other] = scheme.exec(complete) ?? [];
  const component = known ?? (plainName(name).endsWith("authorization") ? other : undefined);
  const cookies = plainName(name) === "cookie" ? complete.split(";").map(cookieValue).filter((cookie) => cookie !== "") : [];
  return [complete, ...(component === undefined ? [] : [component])].map((credential) => ({ value: credential, identified: true })).concat(cookies.map((cookie) => ({ value: cookie, identified: false })));
};
