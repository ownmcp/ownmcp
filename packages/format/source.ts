import { pointerOf } from "@ownmcp.dev/contracts/errors";
import { Result } from "effect";

export type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [name: string]: Json };

export type SourceIssueKind = "encoding" | "syntax" | "depth" | "duplicateName" | "unpairedSurrogate" | "noncharacter" | "unsafeInteger" | "inexactNumber" | "numberRange";

export interface Place {
  readonly offset: number;
  readonly line: number;
  readonly column: number;
  readonly pointer: string;
}

export interface SourceIssue {
  readonly kind: SourceIssueKind;
  readonly place: Place;
}

export const maximumDepth = 256;
export const maximumIssues = 64;

const isNoncharacter = (code: number) => (code >= 0xfdd0 && code <= 0xfdef) || (code & 0xfffe) === 0xfffe;

const invalidUtf8At = (bytes: Uint8Array): number | undefined => {
  let index = 0;
  while (index < bytes.length) {
    const lead = bytes[index] ?? 0;
    const length = lead < 0x80 ? 1 : lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
    if (length === 0 || index + length > bytes.length) return index;
    const second = bytes[index + 1] ?? 0;
    const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
    const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
    if (length > 1 && (second < low || second > high)) return index;
    for (let next = 2; next < length; next++) if (((bytes[index + next] ?? 0) & 0xc0) !== 0x80) return index;
    index += length;
  }
  return undefined;
};

const numberGrammar = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const numberParts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const largestSafe = BigInt(Number.MAX_SAFE_INTEGER);

const exactInteger = (literal: string): bigint | "unsafe" | undefined => {
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = numberParts.exec(literal) ?? [];
  const digits = (whole + fraction).replace(/^0+/, "");
  if (digits === "") return 0n;
  let trailing = 0;
  while (trailing < digits.length && digits[digits.length - 1 - trailing] === "0") trailing++;
  const scale = Number(exponent) - fraction.length;
  if (scale + trailing < 0) return undefined;
  if (digits.length + scale > 16) return "unsafe";
  const significant = digits.slice(0, digits.length + Math.min(scale, 0));
  const magnitude = BigInt(significant) * 10n ** BigInt(Math.max(scale, 0));
  return sign === "-" ? -magnitude : magnitude;
};

export const numberIssueOf = (literal: string): "numberRange" | "unsafeInteger" | "inexactNumber" | undefined => {
  const value = Number(literal);
  if (!Number.isFinite(value)) return "numberRange";
  const exact = exactInteger(literal);
  if (exact === "unsafe" || (exact !== undefined && (exact > largestSafe || exact < -largestSafe))) return "unsafeInteger";
  return exact === undefined && Number.isInteger(value) ? "inexactNumber" : undefined;
};

class Stop {
  constructor(readonly issue: SourceIssue) {}
}

class Saturated {}

export const checkSource = (bytes: Uint8Array): Result.Result<Json, readonly [SourceIssue, ...SourceIssue[]]> => {
  const invalid = invalidUtf8At(bytes);
  const text = invalid === undefined ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) : "";
  const encoder = new TextEncoder();
  const placeAt = (index: number, path: ReadonlyArray<string | number>): Place => {
    const before = text.slice(0, index);
    const lineStart = before.lastIndexOf("\n") + 1;
    return {
      offset: encoder.encode(before).length,
      line: before.split("\n").length,
      column: [...before.slice(lineStart)].length + 1,
      pointer: pointerOf(path),
    };
  };
  if (invalid !== undefined) {
    const line = bytes.subarray(0, invalid).filter((byte) => byte === 0x0a).length + 1;
    return Result.fail([{ kind: "encoding", place: { offset: invalid, line, column: 0, pointer: "" } }]);
  }
  const issues: SourceIssue[] = [];
  let index = 0;
  const stop = (kind: SourceIssueKind, at: number, path: ReadonlyArray<string | number>) => new Stop({ kind, place: placeAt(at, path) });
  const note = (kind: SourceIssueKind, at: number, path: ReadonlyArray<string | number>) => {
    issues.push({ kind, place: placeAt(at, path) });
    if (issues.length >= maximumIssues) throw new Saturated();
  };
  const skipSpace = () => {
    while (index < text.length && (text[index] === " " || text[index] === "\t" || text[index] === "\n" || text[index] === "\r")) index++;
  };
  const expect = (literal: string, path: ReadonlyArray<string | number>) => {
    if (!text.startsWith(literal, index)) throw stop("syntax", index, path);
    index += literal.length;
  };

  const readString = (path: ReadonlyArray<string | number>): string => {
    expect('"', path);
    let value = "";
    while (true) {
      const char = text[index];
      if (char === undefined) throw stop("syntax", index, path);
      if (char === '"') {
        index++;
        break;
      }
      if (char < " ") throw stop("syntax", index, path);
      if (char !== "\\") {
        const code = text.codePointAt(index) ?? 0;
        if (isNoncharacter(code)) note("noncharacter", index, path);
        value += String.fromCodePoint(code);
        index += code > 0xffff ? 2 : 1;
        continue;
      }
      const escape = text[index + 1];
      const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
      if (escape !== undefined && escape in simple) {
        value += simple[escape];
        index += 2;
        continue;
      }
      const unit = (at: number) => (/^u[0-9a-fA-F]{4}$/.test(text.slice(at + 1, at + 6)) ? Number.parseInt(text.slice(at + 2, at + 6), 16) : undefined);
      const first = unit(index);
      if (first === undefined) throw stop("syntax", index, path);
      const escapeAt = index;
      index += 6;
      if (first >= 0xd800 && first <= 0xdbff) {
        const second = text[index] === "\\" ? unit(index) : undefined;
        if (second !== undefined && second >= 0xdc00 && second <= 0xdfff) {
          index += 6;
          const code = 0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00);
          if (isNoncharacter(code)) note("noncharacter", escapeAt, path);
          value += String.fromCodePoint(code);
        } else {
          note("unpairedSurrogate", escapeAt, path);
          value += "\ufffd";
        }
      } else if (first >= 0xdc00 && first <= 0xdfff) {
        note("unpairedSurrogate", escapeAt, path);
        value += "\ufffd";
      } else {
        if (isNoncharacter(first)) note("noncharacter", escapeAt, path);
        value += String.fromCharCode(first);
      }
    }
    return value;
  };

  const readValue = (path: ReadonlyArray<string | number>): Json => {
    if (path.length > maximumDepth) throw stop("depth", index, path);
    skipSpace();
    const char = text[index];
    if (char === "{") {
      index++;
      const members: Array<readonly [string, Json]> = [];
      const seen = new Set<string>();
      skipSpace();
      if (text[index] === "}") {
        index++;
        return Object.fromEntries(members);
      }
      while (true) {
        skipSpace();
        const nameAt = index;
        const name = readString(path);
        if (seen.has(name)) note("duplicateName", nameAt, [...path, name]);
        seen.add(name);
        skipSpace();
        expect(":", path);
        members.push([name, readValue([...path, name])]);
        skipSpace();
        if (text[index] === ",") {
          index++;
          continue;
        }
        expect("}", path);
        return Object.fromEntries(members);
      }
    }
    if (char === "[") {
      index++;
      const items: Json[] = [];
      skipSpace();
      if (text[index] === "]") {
        index++;
        return items;
      }
      while (true) {
        items.push(readValue([...path, items.length]));
        skipSpace();
        if (text[index] === ",") {
          index++;
          continue;
        }
        expect("]", path);
        return items;
      }
    }
    if (char === '"') return readString(path);
    if (text.startsWith("true", index)) return (index += 4), true;
    if (text.startsWith("false", index)) return (index += 5), false;
    if (text.startsWith("null", index)) return (index += 4), null;
    numberGrammar.lastIndex = index;
    const literal = numberGrammar.exec(text)?.[0];
    if (literal === undefined) throw stop("syntax", index, path);
    const issue = numberIssueOf(literal);
    if (issue !== undefined) note(issue, index, path);
    index += literal.length;
    return Number(literal);
  };

  try {
    if (text.startsWith("\ufeff")) throw stop("encoding", 0, []);
    const value = readValue([]);
    skipSpace();
    if (index !== text.length) throw stop("syntax", index, []);
    const [first, ...rest] = issues;
    return first === undefined ? Result.succeed(value) : Result.fail([first, ...rest]);
  } catch (error) {
    if (error instanceof Stop) return Result.fail([error.issue]);
    const [first, ...rest] = issues;
    if (error instanceof Saturated && first !== undefined) return Result.fail([first, ...rest]);
    throw error;
  }
};
