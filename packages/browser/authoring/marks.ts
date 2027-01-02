import { atOnce, makeBeat, type Steps } from "@ownmcp.dev/core/paced";
import { type Marker, type Range, withoutGaps } from "@ownmcp.dev/core/redact";
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { isScattered, isTangled } from "./letters.ts";
import { isWord } from "./plain.ts";
import { releasedIn } from "./released.ts";
import { decoding, decodings } from "./typed.ts";

export interface MarkKey {
  readonly label: string;
  readonly key: Uint8Array;
}

export interface Marks {
  readonly isKept: boolean;
  readonly of: (value: string) => string;
  readonly clear: () => void;
}

const bound = 65_536;

const letters = "bcdfghjklmnpqrstvwxz";

const session = () => Array.from({ length: 5 }, () => letters[randomInt(letters.length)]).join("");

export const makeMarks = (label = session(), limit = bound, kept?: MarkKey): Marks => {
  const key = randomBytes(32);
  const numbers = new Map<string, number>();
  let open = true;
  const counted = (value: string) => {
    if (!open) return label;
    const digest = createHmac("sha256", key).update(value).digest("base64");
    const number = numbers.get(digest) ?? (numbers.size < limit ? numbers.size + 1 : undefined);
    if (number === undefined) return label;
    numbers.set(digest, number);
    return `${label}:${number}`;
  };
  return {
    isKept: kept !== undefined,
    of: kept === undefined ? counted : (value) => (open ? `${kept.label}:${createHmac("sha256", kept.key).update(value).digest().readBigUInt64BE()}` : kept.label),
    clear: () => {
      open = false;
      key.fill(0);
      numbers.clear();
    },
  };
};

const floor = 8;

const namedFloor = 4;

const longest = 4096;

const own = /^\[(?:(?:redacted|value):[a-z]+(?::[a-z]+)?(?::\d+)*|(?:typed|path)(?::\d+)?|protected)\]$/u;

export const isMark = (text: string) => own.test(text);

const readOf = (written: string) => {
  const read = decodings(written) ?? [];
  return (read.find(({ text }) => !/[%\\&]/u.test(text)) ?? read[0])?.text ?? written;
};

export const markerOf = (marks: Marks, isNamed: (value: string) => boolean): Marker => (rule, written) => {
  if (own.test(written)) return written;
  if (rule === "header" || rule === "shape" || written.length > longest) return `[redacted:${rule}]`;
  const read = readOf(written);
  const bare = /^".*"$/su.test(read) ? read.slice(1, -1) : read;
  const learnt = [withoutGaps(bare), bare.trim(), bare].find(isNamed);
  const [value, named] = [learnt ?? bare, learnt !== undefined];
  return value.length < (named ? namedFloor : floor) || (rule === "known" && !named) ? `[redacted:${rule}]` : `[redacted:${rule}:${marks.of(value)}]`;
};

export const valueMark = (marks: Marks, value: string) => (value.length < floor ? "[value:short]" : `[value:${marks.of(value)}]`);

const nameFloor = 16;

const nameDigits = 3;

const randomNameFloor = 20;

const nested = "%(?:25)*";

const later = `${nested}[89abAB][\\da-fA-F]`;

const host = String.raw`(?::|${nested}3[aA])(?:\\*\/|${nested}2[fF]){2}[A-Za-z\d.-]+(?![\w.@-]|:[^\s/?#"'<>@]*@)|(?<![^\s"'(=])(?:\\*\/){2}[A-Za-z\d-]+(?:\.[A-Za-z\d-]+)+(?![\w.@-])`;

const escape = String.raw`${nested}(?:[0-7][\da-fA-F]|[cdCD][\da-fA-F]${later}|[eE][\da-fA-F]${later}${later}|[fF][0-4]${later}${later}${later})|\\+(?:u[\da-fA-F]{4}|x[\da-fA-F]{2}|["\\/bfnrt])|&(?:amp;)*(?:#x?[\da-fA-F]{1,7}|[a-z]{2,8});`;

const power = String.raw`(?<![\w.])\d+(?:\.\d+[eE][+ -]?|[eE][+-])\d+(?!\w)`;

const time = String.raw`(?<![\w-])\d{4}-?\d{2}-?\d{2}T\d{2}(?:(?::|${nested}3[aA])?\d{2}){1,2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?(?!\w)`;

const words = new RegExp(String.raw`${host}|${time}|${escape}|${power}|([A-Za-z\d]+(?:[_-]+[A-Za-z\d]+)*)`, "gu");

const identifier = /(?<![\da-f])[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}(?![\da-f])/giu;

const ordinary = /^(?:(?:[a-z]+|[a-z]*[A-Z][a-z]*)\d{1,3}|\d{8}T\d{4,6}Z?|v\d+|\d{1,4}[a-z]{1,3}|\d{1,2}T\d{1,2}|\d{1,2}Z)$/u;

const isMixed = (run: string) => /\d/u.test(run) && /[A-Za-z]/u.test(run);

const isOpaque = (run: string) => isScattered(run.replace(/\d+/gu, "")) || (isMixed(run) ? !ordinary.test(run) : /[a-z]/u.test(run) && /[A-Z]/u.test(run) && !isWord(run));

const readable = /^(?:[A-Z]?[a-z]+|[A-Z]{1,4}|\d+)$/u;

interface Run {
  readonly text: string;
  readonly at: number;
}

const opaqueIn = (word: string, from: number): ReadonlyArray<Run> => {
  const segments = [...word.matchAll(/[A-Za-z\d]+/gu)];
  const opaque = segments.filter(({ 0: run }) => isOpaque(run));
  if (!opaque.some(({ 0: run }) => isMixed(run) || isScattered(run))) return [];
  const spanOf = (taken: typeof segments) => {
    const [first, last] = [taken[0], taken.at(-1)];
    return first === undefined || last === undefined ? { text: "", at: from } : { text: word.slice(first.index, last.index + last[0].length), at: from + first.index };
  };
  const isBroken = isTangled(spanOf(segments.filter(({ 0: run }) => !readable.test(run))).text);
  const hidden = spanOf(segments.filter(({ 0: run }) => isOpaque(run) || (isBroken ? !readable.test(run) : opaque.length > 1 && isMixed(run))));
  return hidden.text.length < floor ? [] : [hidden];
};

const tokenIn = (word: string, from: number): ReadonlyArray<Run> => {
  const opaque = opaqueIn(word, from);
  const { 0: whole, index = 0 } = /[A-Za-z\d](?:.*[A-Za-z\d])?/su.exec(word) ?? { 0: "" };
  return opaque.length === 0 && isTangled(whole) ? [{ text: whole, at: from + index }] : opaque;
};

const runsIn = (word: string): ReadonlyArray<Run> => {
  const runs: Array<Run> = [];
  let at = 0;
  for (const { 0: text, index } of word.matchAll(identifier)) {
    runs.push(...tokenIn(word.slice(at, index), at), { text, at: index });
    at = index + text.length;
  }
  return [...runs, ...tokenIn(word.slice(at), at)];
};

const nameAfter = /[\w[\].-]{0,128}(?:\\*"[ \t]*:|=(?![=&"'\s<>,;:)\]}|]|$))/uy;

const namedBefore = /=[\w[\].-]{0,128}$/u;

const isName = (text: string, start: number, end: number) => {
  if (text[start - 1] === "/") return false;
  nameAfter.lastIndex = end;
  return nameAfter.test(text) && (text[nameAfter.lastIndex - 1] === ":" || !namedBefore.test(text.slice(Math.max(0, start - 129), start)));
};

const isLongName = (run: string) => run.length >= nameFloor && (run.match(/\d/gu)?.length ?? 0) >= nameDigits;

const isRandomName = (run: string, word: string) => word.length >= randomNameFloor && (run.split(/[_-]+/u).some((part) => isScattered(part.replace(/\d+/gu, ""))) || isTangled(run) || isTangled(word));

const control = /^(?:[A-Z][a-z]{2,})+\d{1,3}$/u;

const joinsBefore = new RegExp(String.raw`[A-Za-z]\w*(?:\$|${nested}24)$`, "u");

const joinsAfter = new RegExp(String.raw`(?:\$|${nested}24)[A-Za-z]\w{2}`, "uy");

const isControl = (run: string, text: string, start: number, end: number) => {
  joinsAfter.lastIndex = end;
  return control.test(run) && (joinsBefore.test(text.slice(Math.max(0, start - 32), start)) || joinsAfter.test(text));
};

interface Found extends Range {
  readonly run: string;
}

const often = 256;

const candidatesIn = function* (text: string): Generator<Found | undefined> {
  const isDue = makeBeat(often);
  for (const { 1: word, index } of text.matchAll(words)) {
    if (isDue()) yield undefined;
    if (word === undefined || word.length < floor) continue;
    for (const { text: run, at } of runsIn(word)) {
      const [start, end] = [index + at, index + at + run.length];
      if (isRandomName(run, word) || (!isControl(run, text, start, end) && (isLongName(run) || !isName(text, start, end)))) yield { run, start, end };
    }
  }
};

const base64 = /(?<![\w+/=.:%-])(?!\/)[A-Za-z\d+/]{8,}={0,2}(?![\w+/=-])/gu;

const pieceFloor = 4;

const isBase64 = (run: string) => {
  const pieces = run.replace(/=+$/u, "").split(/[+/]/u);
  if (!isMixed(run) || (pieces.length === 1 && !run.endsWith("="))) return false;
  return (run.endsWith("=") && run.length % 4 === 0) || pieces.every((piece) => piece.length < pieceFloor || isOpaque(piece));
};

const base64In = function* (text: string): Generator<Found | undefined> {
  const isDue = makeBeat(often);
  for (const { 0: whole, index } of text.matchAll(base64)) {
    if (isDue()) yield undefined;
    const run = whole.replace(/=+$/u, "");
    if (isBase64(whole) && (whole !== run || !isName(text, index, index + run.length))) yield { run, start: index, end: index + run.length };
  }
};

const byPlace = (left: Range, right: Range) => left.start - right.start || right.end - left.end;

const foundIn = function* (text: string, also: ReadonlyArray<RegExp>): Steps<ReadonlyArray<Found> | undefined> {
  const read = yield* decoding(text);
  if (read === undefined) return undefined;
  const released: Array<Range> = [];
  const found: Array<Found> = [];
  for (const { text: level, original } of read) {
    released.push(...releasedIn(level, also).map(original));
    yield;
    for (const candidates of [candidatesIn(level), base64In(level)]) for (const one of candidates) {
      if (one === undefined) yield;
      else found.push({ run: one.run, ...original(one) });
    }
  }
  released.sort(byPlace);
  let [next, reach] = [0, 0];
  return found.toSorted(byPlace).filter(({ start, end }) => {
    for (; (released[next]?.start ?? Infinity) <= start; next += 1) reach = Math.max(reach, released[next]?.end ?? 0);
    return end > reach;
  });
};

export const isUnmarked = (text: string) => atOnce(foundIn(text, []))?.length === 0;

export const marking = function* (text: string, marks: Marks, also: ReadonlyArray<RegExp> = []): Steps<string | undefined> {
  const found = yield* foundIn(text, also);
  if (found === undefined) return undefined;
  const isDue = makeBeat(often);
  const copies: Array<string> = [];
  let at = 0;
  for (const { run, start, end } of found) {
    if (isDue()) yield;
    if (start >= at) copies.push(text.slice(at, start), `[value:${marks.of(run)}]`);
    at = Math.max(at, end);
  }
  return copies.join("") + text.slice(at);
};

export const withMarks = (text: string, marks: Marks): string | undefined => atOnce(marking(text, marks));
