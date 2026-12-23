import { type Brand, Effect, Schema } from "effect";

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

type Decoded = { readonly text: string; readonly original: (range: Range) => Range };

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

const jsonEscape = /\\(?:u[\da-fA-F]{4}|["\\/bfnrt])/gu;

const unpercented = (written: string) => {
  if (written === "+") return " ";
  try {
    return decodeURIComponent(written);
  } catch {
    return written;
  }
};

const unescaped = (written: string): string => JSON.parse(`"${written}"`);

const htmlEntity = /&(?:quot|amp|lt|gt|apos|#\d{1,7}|#x[\da-f]{1,6});/giu;

const entities: Readonly<Record<string, string>> = { "&quot;": '"', "&amp;": "&", "&lt;": "<", "&gt;": ">", "&apos;": "'" };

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

const unescapedLevels = (written: Decoded) => {
  const levels = [written];
  for (let level = 0; level < parseDepth; level += 1) {
    const next = levels.slice(-1).flatMap((last) => (last.text.includes("\\") ? inside(last, jsonEscape, unescaped) : []));
    if (next.length === 0) break;
    levels.push(...next);
  }
  return levels;
};

const readings = (text: string): ReadonlyArray<Decoded> => {
  const written: Decoded = { text, original: (range) => range };
  const bases = [written, ...(text.includes("&") ? inside(written, htmlEntity, unentitied) : []), ...(text.includes("\n") ? inside(written, wrappedLine, () => "") : [])];
  return bases.flatMap(unescapedLevels).flatMap((base) => [
    base,
    ...(base.text.includes("%") ? inside(base, percent, unpercented) : []),
    ...(base.text.includes("+") ? inside(base, percentOrPlus, unpercented) : []),
  ]);
};

const rules = ["known", "name", "param", "header", "shape"] as const;

type Rule = (typeof rules)[number];

type Mark = Range & { readonly rule: Rule };

const markerOf = (rule: Rule) => `[redacted:${rule}]`;

const plainName = (name: string) => name.toLowerCase().replace(/[-_\]]/gu, "");

const headerNames = ["cookie", "set-cookie", "authorization", "proxy-authorization"].map(plainName);

const listed = [...headerNames, ...["password", "passwd", "passphrase", "secret", "client_secret", "access_token", "refresh_token", "id_token", "auth_token", "x-auth-token", "sessionid", "api_key", "x-api-key", "private_key"].map(plainName)];

const lengthy = new Set(["token", "session"]);

const lengthFloor = 16;

type Names = {
  readonly always: (name: string) => boolean;
  readonly inline: (name: string) => boolean;
  readonly strongest: (labels: ReadonlyArray<string>) => string | undefined;
  readonly covers: (name: string, value: () => string) => boolean;
};

const naming = (extra: ReadonlyArray<string>): Names => {
  const [names, inline] = [new Set([...listed, ...extra.map(plainName)]), new Set([...headerNames, ...["x-api-key", "x-auth-token"].map(plainName), ...extra.map(plainName)])];
  const within = (known: ReadonlySet<string>) => (name: string) => {
    const key = plainName(name);
    return known.has(key) || key.includes("csrf") || key.includes("xsrf");
  };
  const listedOrCsrf = within(names);
  const always = (name: string) => listedOrCsrf(name) || plainName(name).endsWith("password");
  const covers = (name: string, value: () => string) => {
    if (always(name)) return true;
    if (!lengthy.has(plainName(name))) return false;
    const text = value();
    return text.length >= lengthFloor && !/\s/u.test(text);
  };
  return { always, inline: within(inline), strongest: (labels) => labels.find(always) ?? labels.find((label) => lengthy.has(plainName(label))), covers };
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
    heads: /(?<=(^|[=?&#;,\s"'({[]))([^=&#?;,\s"'({[]+)=/gu,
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

const multipart = (text: string, { covers }: Names) =>
  underNames(text, covers, {
    heads: /content-disposition:[ \t]*form-data;[^\r\n]{0,256}?\bname="([^"\r\n]{0,256})"[^\r\n]{0,1024}\r?\n(?:[^\r\n]+\r?\n){0,8}\r?\n/giu,
    rule: "param",
    name: (match) => match[1] ?? "",
    value: (written) => written,
    endOf: firstOf(text, /\r?\n--/gu),
  });

const attribute = (tag: string, name: RegExp) => {
  const match = name.exec(tag);
  const value = match?.[2] ?? "";
  return match === null || value === "" ? undefined : { value, start: match.index + match[0].length - 1 - value.length };
};

const fields = (text: string, { covers }: Names) =>
  [...text.matchAll(/<(?:input|meta)\b[^<>]*>/giu)].flatMap(({ 0: tag, index }): ReadonlyArray<Mark> => {
    const name = attribute(tag, /(?<![\w-])name\s*=\s*(["'])(.*?)\1/isu);
    const held = attribute(tag, /(?<![\w-])(?:value|content)\s*=\s*(["'])(.*?)\1/isu);
    if (name === undefined || held === undefined || !covers(name.value, () => held.value)) return [];
    return [{ start: index + held.start, end: index + held.start + held.value.length, rule: "param" }];
  });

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

const recognized = (text: string, names: Names) =>
  readings(text).flatMap(({ text: read, original }) =>
    [
      ...members(read, names),
      ...pairs(read, names),
      ...literals(read, names),
      ...params(read, names),
      ...redirectCodes(read),
      ...multipart(read, names),
      ...fields(read, names),
      ...userInfo(read),
      ...headers(read, names),
      ...tokens(read),
      ...bearers(read),
      ...basics(read),
      ...privateKeys(read),
    ].map((mark): Mark => ({ ...original(mark), rule: mark.rule })),
  );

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

const masked = (text: string, marks: ReadonlyArray<Mark>, marker: (rule: Rule) => string = markerOf) => spliced(text, joined(marks).map(({ start, end, rule }) => ({ start, end, copy: marker(rule) })));

class NumberText {
  constructor(readonly source: string) {}
}

type Node = string | boolean | null | NumberText | ReadonlyArray<Node> | { readonly [key: string]: Node };

const parsed = (text: string): Node | undefined => {
  if (!/^\s*[[{"]/u.test(text)) return undefined;
  try {
    return JSON.parse(text, (_, value, context?: { readonly source?: string }) => (typeof value === "number" ? new NumberText(context?.source ?? JSON.stringify(value)) : value));
  } catch {
    return undefined;
  }
};

const nodeOf = (value: Json): Node => {
  if (typeof value === "number") return new NumberText(JSON.stringify(value));
  if (Array.isArray(value)) return value.map(nodeOf);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, nodeOf(inner)]));
  return value;
};

const isList = (node: Node): node is ReadonlyArray<Node> => Array.isArray(node);

const jsonOf = (node: Node): Json => {
  if (node instanceof NumberText) return Number(node.source);
  if (isList(node)) return node.map(jsonOf);
  if (typeof node === "object" && node !== null) return Object.fromEntries(Object.entries(node).map(([key, inner]) => [key, jsonOf(inner)]));
  return node;
};

const textOf = (node: Node): string => {
  if (node instanceof NumberText) return node.source;
  if (isList(node)) return `[${node.map(textOf).join(",")}]`;
  if (typeof node === "object" && node !== null) return `{${Object.entries(node).map(([key, inner]) => `${JSON.stringify(key)}:${textOf(inner)}`).join(",")}}`;
  return JSON.stringify(node);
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

const redactor = (comparison: Established, names: Names) => {
  const known = (text: string) => Effect.map(comparison.find(text), (ranges) => ranges.map((range): Mark => ({ ...range, rule: "known" })));

  const inJson = (text: string, node: Node, depth: number): Effect.Effect<string | undefined, CustodianUnavailable> =>
    Effect.gen(function* () {
      const across = acrossLeaves(text, yield* known(text));
      const kept = across.length === 0 ? node : parsed(masked(text, across, (rule) => JSON.stringify(markerOf(rule))));
      if (kept === undefined || (typeof kept === "string" && typeof node !== "string")) return undefined;
      const copy = textOf(yield* inNode(kept, depth + 1));
      return copy === textOf(node) && copy === compact(text) ? text : copy;
    });

  const inPlainText = (text: string, depth: number): Effect.Effect<string, CustodianUnavailable> =>
    Effect.gen(function* () {
      const marks = joined([...(yield* known(text)), ...recognized(text, names)]);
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
      return spliced(text, [...copies, ...marks.map(({ start, end, rule }) => ({ start, end, copy: markerOf(rule) }))]);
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
      if (name !== undefined && names.covers(name, () => text)) return masked(text, [...(yield* known(text)), { ...whole, rule: "name" }]);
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
        if (first !== undefined && first.start === 0 && first.end === text.length) return markerOf("known");
      }
      return node instanceof NumberText && name !== undefined && names.always(name) ? markerOf("name") : node;
    });

  const inNode = (node: Node, depth: number, name?: string): Effect.Effect<Node, CustodianUnavailable> =>
    Effect.gen(function* () {
      if (typeof node === "string") return yield* inText(node, depth, name);
      if (node === null || typeof node === "boolean" || node instanceof NumberText) return yield* inScalar(node, name);
      if (isList(node)) return yield* Effect.forEach(node, (inner) => inNode(inner, depth, name));
      const labels = Object.entries(node).flatMap(([key, label]) => (/^(?:name|key)$/iu.test(key) && typeof label === "string" ? [label] : []));
      const keys = yield* inKeys(Object.keys(node));
      const entries: Array<readonly [string, Node]> = [];
      for (const [index, [key, inner]] of Object.entries(node).entries()) {
        const under = key.toLowerCase() === "value" ? (names.strongest([...labels, key]) ?? key) : key;
        entries.push([keys[index] ?? key, yield* inNode(inner, depth, under)]);
      }
      return Object.fromEntries(entries);
    });

  return inNode;
};

export const redact: {
  (value: string, comparison: Established, names: ReadonlyArray<string>): Effect.Effect<RedactedText, CustodianUnavailable>;
  (value: Json, comparison: Established, names: ReadonlyArray<string>): Effect.Effect<RedactedJson, CustodianUnavailable>;
} = (value: Json, comparison: Established, names: ReadonlyArray<string>) =>
  Effect.suspend(() => Effect.map(redactor(comparison, naming(names))(nodeOf(value), 0), (copy) => jsonOf(copy) as RedactedText));

export const serialized = (copy: RedactedJson) => JSON.stringify(copy) as RedactedText;

export const clip = (text: RedactedText, maxBytes: number) => text.slice(0, new TextEncoder().encodeInto(text, new Uint8Array(maxBytes)).read) as RedactedText;

export type Credential = { readonly value: string; readonly identified: boolean };

const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));

export const spellings = (value: string): ReadonlyArray<string> => {
  const percent = encodeURIComponent(value.toWellFormed());
  const standard = base64(new TextEncoder().encode(value));
  const urlSafe = standard.replaceAll("+", "-").replaceAll("/", "_");
  return [...new Set([value, percent, percent.replace(/%[0-9A-F]{2}/gu, (code) => code.toLowerCase()), standard, standard.replace(/=+$/u, ""), urlSafe, urlSafe.replace(/=+$/u, "")])];
};

const occurrences = (text: string, part: string) => {
  const found: Array<Range> = [];
  for (let start = text.indexOf(part); start >= 0; start = text.indexOf(part, start + 1)) found.push({ start, end: start + part.length });
  return found;
};

const unquoted = (value: string) => (value.length > 1 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value);

const bytesOf = (value: string): ReadonlyArray<string> => [
  Array.from(new TextEncoder().encode(value), (byte) => String.fromCharCode(byte)).join(""),
  ...(/^[\x00-\xff]*$/u.test(value) ? [value] : []),
  value.replace(/[\s\S]/g, (unit) => String.fromCharCode(unit.charCodeAt(0) & 0xff, unit.charCodeAt(0) >> 8)),
];

const runFloor = 8;

const base64Run = /[\w+/-]+={0,2}/gu;

const holding = (text: string, values: ReadonlyArray<string>) => {
  if (values.length === 0) return [];
  const shortest = Math.ceil((Math.min(...values.map((value) => value.length)) * 4) / 3);
  return [...text.matchAll(base64Run)].flatMap(({ 0: run, index }): ReadonlyArray<Range> => {
    if (run.length < shortest) return [];
    const holds = [0, 1, 2, 3].some((offset) => {
      const bytes = bytesIn(run.slice(offset));
      return values.some((value) => bytes.includes(value));
    });
    return holds ? [{ start: index, end: index + run.length }] : [];
  });
};

export const memoryCustodian = (id: string, credentials: ReadonlyArray<Credential>): Custodian => {
  const values = [
    ...new Set(
      credentials.flatMap(({ value, identified }) => {
        const floor = identified ? 1 : lengthFloor;
        const bare = unquoted(value);
        return bare.length < floor ? [] : [value, bare, ...(decoded(bare).length < floor ? [] : [decoded(bare)])];
      }),
    ),
  ];
  const written = [...new Set(values.flatMap(spellings))];
  const bytes = [...new Set(values.filter((value) => value.length >= runFloor).flatMap(bytesOf))];
  const find = (text: string) => readings(text).flatMap(({ text: read, original }) => [...written.flatMap((part) => occurrences(read, part)), ...holding(read, bytes)].map(original));
  return { id, find: (text) => Effect.sync(() => (values.length === 0 ? [] : find(text))) };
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
