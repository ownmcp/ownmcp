import { isPlain } from "./plain.ts";

export const marker = "[redacted]";

const usedFrom = 8;

const deepest = 5;

const deepestPercent = 3;

const mostCompared = 2 ** 27;

const issuing = /auth|token|sess|sid|csrf|xsrf|secret|key|jwt|pass|login|credential|signature|ticket|nonce|otp|verif|assertion|(?:^|[_-])(?:pin|code)$/iu;

const addresses = /[a-z][a-z\d+.-]{0,30}:\/\/[^\s"'<>|,;]+/giu;

const removedCookie = /;\s*(?:max-age=(?:0|-\d+)\s*(?:;|$)|expires=[^;]*\b1970\b)/iu;

const percentEncoded = String.raw`%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-4](?:%[89ab][\da-f]){3}`;

const jsonEscaped = String.raw`\\(?:u[\da-f]{4}|["\\/bfnrt])`;

const percent = new RegExp(percentEncoded, "giu");

const jsonEscape = new RegExp(jsonEscaped, "giu");

const either = new RegExp(`${percentEncoded}|${jsonEscaped}`, "giu");

const eitherOrPlus = new RegExp(String.raw`${either.source}|\+`, "giu");

const unwritten = (written: string): string => {
  if (written === "+") return " ";
  try {
    return written.startsWith("%") ? decodeURIComponent(written) : String(JSON.parse(`"${written}"`));
  } catch {
    return written;
  }
};

type Range = { readonly start: number; readonly end: number };

type Reading = { readonly text: string; readonly original: (range: Range) => Range };

const reading = (text: string, pattern: RegExp): Reading => {
  const escapes: Array<Range & { readonly at: number; readonly size: number }> = [];
  const parts: string[] = [];
  let [copied, at] = [0, 0];
  for (const match of text.matchAll(pattern)) {
    const [start, end, character] = [match.index, match.index + match[0].length, unwritten(match[0])];
    parts.push(text.slice(copied, start), character);
    at += start - copied;
    escapes.push({ at, size: character.length, start, end });
    at += character.length;
    copied = end;
  }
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

const percentReadings = (text: string): ReadonlyArray<Reading> => {
  const first = reading(text, percent);
  const all = [first];
  let [before, last] = [text, first];
  while (all.length < deepestPercent && before.includes("%25")) {
    const [outer, inner] = [last, reading(last.text, percent)];
    before = outer.text;
    last = { text: inner.text, original: (range) => outer.original(inner.original(range)) };
    all.push(last);
  }
  return all;
};

const readingsOf = (text: string): ReadonlyArray<Reading> => {
  const [hasPercent, hasEscape] = [text.includes("%"), text.includes("\\")];
  return [
    { text, original: (range) => range },
    ...(hasPercent ? percentReadings(text) : []),
    ...(hasEscape ? [reading(text, jsonEscape)] : []),
    ...(hasPercent && hasEscape ? [reading(text, either)] : []),
  ];
};

const decodingsOf = (value: string) => {
  const all = new Set([value]);
  let level = [value];
  for (let depth = 0; depth < deepest && level.length > 0; depth += 1) {
    level = level.flatMap((text) => [text.replace(either, unwritten), text.replace(eitherOrPlus, unwritten)]).filter((text) => !all.has(text));
    for (const text of level) all.add(text);
  }
  return [...all];
};

const unquoted = (value: string) => (value.length > 1 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value);

const valueOf = (pair: string) => pair.slice(pair.indexOf("=") + 1).trim();

const nameOf = (pair: string) => pair.slice(0, Math.max(pair.indexOf("="), 0));

const pairsSetBy = (line: string) =>
  [line, ...line.split(/,(?=\s*[^;,=\s]+=)/u)]
    .filter((cookie) => !removedCookie.test(cookie))
    .map((cookie) => cookie.split(";")[0] ?? "")
    .filter((pair) => pair.includes("=") && unquoted(valueOf(pair)).length >= usedFrom)
    .map((pair) => ({ name: nameOf(line), value: valueOf(pair) }));

const longestNested = 3;

const endOfString = (text: string, start: number) => {
  let end = start + 1;
  while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
  return end + 1;
};

const isJson = (text: string) => {
  if (!/^\s*[[{"]/u.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

export type Headers = Readonly<Record<string, string>>;

export type Values = {
  readonly learn: (headers: Headers) => void;
  readonly list: () => ReadonlyArray<string>;
  readonly inText: (text: string) => string;
  readonly inBody: (text: string) => string;
  readonly withinBudget: <A>(clean: () => A) => A | undefined;
};

export const openValues = (): Values => {
  const taught = new Set<string>();
  const byStart = new Map<string, string[]>();
  const firsts = new Set<number>();
  let left = mostCompared;

  const keep = (value: string) => {
    const start = value.slice(0, usedFrom);
    const known = byStart.get(start) ?? [];
    if (known.includes(value)) return;
    byStart.set(start, [...known, value].sort((one, other) => other.length - one.length));
    firsts.add(value.charCodeAt(0));
  };

  const teach = (name: string, value: string) => {
    const pair = `${name}=${value}`;
    if (taught.has(pair)) return;
    taught.add(pair);
    const read = decodingsOf(value);
    if (issuing.test(name) || !read.some(isPlain)) for (const text of [...read, ...read.map(unquoted)]) if (text.length >= usedFrom) keep(text);
    for (const text of read.length > 1 ? read.slice(1) : read)
      for (const piece of text.replace(addresses, " ").split(/[^\w+/~-]+/u)) if (piece !== value && piece.length >= usedFrom && !isPlain(piece)) keep(piece);
  };

  const isAt = (value: string, text: string, start: number) => {
    left -= value.length;
    return text.startsWith(value, start);
  };

  const rangesIn = (text: string) => {
    const ranges: Range[] = [];
    for (let start = 0; start + usedFrom <= text.length && left > 0; start += 1) {
      if (!firsts.has(text.charCodeAt(start))) continue;
      const value = byStart.get(text.slice(start, start + usedFrom))?.find((candidate) => isAt(candidate, text, start));
      if (value !== undefined) ranges.push({ start, end: start + value.length });
    }
    return ranges;
  };

  const inText = (text: string) => {
    if (byStart.size === 0 || text.length < usedFrom) return text;
    const ranges = readingsOf(text).flatMap((read) => rangesIn(read.text).map(read.original));
    if (ranges.length === 0) return text;
    const parts: string[] = [];
    let at = 0;
    for (const { start, end } of ranges.sort((one, other) => one.start - other.start)) {
      if (start >= at) parts.push(text.slice(at, start), marker);
      at = Math.max(at, end);
    }
    return parts.join("") + text.slice(at);
  };

  const inNested = (text: string, depth: number): string => (depth <= longestNested && isJson(text) ? inJson(text, depth) : inText(text));

  const inJson = (text: string, depth: number): string => {
    const parts: string[] = [];
    let [copied, at] = [0, 0];
    const put = (end: number, copy: string | undefined) => {
      if (copy !== undefined) {
        parts.push(text.slice(copied, at), copy);
        copied = end;
      }
      at = end;
    };
    const number = /-?\d[\d.eE+-]*/y;
    while (at < text.length) {
      number.lastIndex = at;
      if (text[at] === '"') {
        const end = endOfString(text, at);
        const read = String(JSON.parse(text.slice(at, end)));
        const copy = inNested(read, depth + 1);
        put(end, copy === read ? undefined : JSON.stringify(copy));
      } else if (number.test(text)) {
        const written = text.slice(at, number.lastIndex);
        put(number.lastIndex, inText(written) === written ? undefined : JSON.stringify(marker));
      } else at += 1;
    }
    return parts.join("") + text.slice(copied);
  };

  return {
    learn: (headers) => {
      for (const [name, value] of Object.entries(headers)) {
        const key = name.toLowerCase();
        if (key === "cookie") for (const pair of value.split(";")) teach(nameOf(pair), valueOf(pair));
        if (key === "set-cookie") for (const { name: cookie, value: set } of value.split("\n").flatMap(pairsSetBy)) teach(cookie, set);
      }
    },
    list: () => [...byStart.values()].flat(),
    inText,
    inBody: (text) => (byStart.size === 0 ? text : inNested(text, 0)),
    withinBudget: (clean) => {
      left = mostCompared;
      const cleaned = clean();
      return left > 0 ? cleaned : undefined;
    },
  };
};
