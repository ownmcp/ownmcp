import { type Node, parsing } from "@ownmcp.dev/core/json-text";
import { makeBeat, type Steps } from "@ownmcp.dev/core/paced";
import type { Range } from "@ownmcp.dev/core/redact";

export interface Part extends Range {
  readonly node?: Node;
}

const guard = /^\s*(?:\)\]\}'?,?|for\s*\(\s*;\s*;\s*\)\s*;|while\s*\(\s*1\s*\)\s*;)/u;

const field = /^(?:(?:data|event|id|retry)(?:: ?|$)|:)/u;

const frame = /;0x[\da-f]{8};/gu;

export const scalar = /^(?:true|false|null|-?\d[\d.eE+-]*)$/u;

const essenceOf = (type: string | undefined) => (type?.split(";")[0] ?? "").trim().toLowerCase();

const partOf = function* (text: string, from: number, to: number, plain: boolean): Steps<Part | undefined> {
  const range = { start: from + (/^\s*/u.exec(text.slice(from, to))?.[0].length ?? 0), end: to };
  const written = text.slice(range.start, range.end).trimEnd();
  const part = { start: range.start, end: range.start + written.length };
  if (/^[[{"]/u.test(written)) {
    const node = yield* parsing(written);
    return node === undefined ? undefined : { ...part, node };
  }
  return plain || written === "" || scalar.test(written) ? part : undefined;
};

const often = 256;

const every = function* <A>(given: ReadonlyArray<A>, read: (one: A, index: number) => Steps<Part | undefined> | undefined): Steps<ReadonlyArray<Part> | undefined> {
  const isDue = makeBeat(often);
  const parts: Array<Part> = [];
  for (const [index, one] of given.entries()) {
    if (isDue()) yield;
    const reading = read(one, index);
    const part = reading === undefined ? undefined : yield* reading;
    if (part === undefined) return undefined;
    parts.push(part);
  }
  return parts;
};

const framesIn = function* (text: string): Steps<ReadonlyArray<Part> | undefined> {
  const heads = [...text.matchAll(frame)];
  return heads[0]?.index === 0 ? yield* every(heads, ({ index, 0: head }, at) => partOf(text, index + head.length, heads[at + 1]?.index ?? text.length, false)) : [];
};

const linesIn = function* (text: string, opening: number): Steps<ReadonlyArray<{ readonly line: string; readonly index: number }>> {
  const isDue = makeBeat(often);
  const lines: Array<{ readonly line: string; readonly index: number }> = [];
  for (const { 0: line, index } of text.matchAll(/[^\r\n]+/gu)) {
    if (isDue()) yield;
    if (index + line.length > opening) lines.push({ line, index });
  }
  return lines;
};

export const partsIn = function* (text: string, type: string | undefined): Steps<ReadonlyArray<Part> | undefined> {
  const essence = essenceOf(type);
  const frames = yield* framesIn(text);
  if (frames === undefined ? !/javascript|ecmascript/u.test(essence) : frames.length > 0) return frames;
  const opening = guard.exec(text)?.[0].length ?? 0;
  const lines = yield* linesIn(text, opening);
  if (essence === "text/event-stream" || /^\s*(?:data|event): ?/u.test(text)) {
    return yield* every(lines, ({ line, index }) => {
      const name = field.exec(line)?.[0];
      return name === undefined ? undefined : partOf(text, index + name.length, index + line.length, true);
    });
  }
  const isNumbered = essence === "text/x-script" && lines.length > 1;
  if (isNumbered) return yield* every(lines, ({ line, index }) => partOf(text, index + (/^[PE]\d+:/u.exec(line)?.[0].length ?? 0), index + line.length, false));
  const listed = /ndjson|json-seq|stream\+json/u.test(essence);
  if (opening === 0 && !listed && (!/^\s*[[{]/u.test(text) || /html|xml|javascript|ecmascript|css/u.test(essence))) return [];
  const whole = listed ? undefined : yield* partOf(text, opening, text.length, false);
  return whole === undefined ? yield* every(lines, ({ line, index }) => partOf(text, Math.max(opening, index + (line.startsWith("\u001e") ? 1 : 0)), index + line.length, false)) : [whole];
};
