import { type Node, parsed } from "@ownmcp.dev/core/json-text";
import type { Range } from "@ownmcp.dev/core/redact";

export interface Part extends Range {
  readonly node?: Node;
}

const guard = /^\s*(?:\)\]\}'?,?|for\s*\(\s*;\s*;\s*\)\s*;|while\s*\(\s*1\s*\)\s*;)/u;

const field = /^(?:(?:data|event|id|retry)(?:: ?|$)|:)/u;

const frame = /;0x[\da-f]{8};/gu;

export const scalar = /^(?:true|false|null|-?\d[\d.eE+-]*)$/u;

const essenceOf = (type: string | undefined) => (type?.split(";")[0] ?? "").trim().toLowerCase();

const partOf = (text: string, from: number, to: number, plain: boolean): Part | undefined => {
  const range = { start: from + (/^\s*/u.exec(text.slice(from, to))?.[0].length ?? 0), end: to };
  const written = text.slice(range.start, range.end).trimEnd();
  const part = { start: range.start, end: range.start + written.length };
  if (/^[[{"]/u.test(written)) {
    const node = parsed(written);
    return node === undefined ? undefined : { ...part, node };
  }
  return plain || written === "" || scalar.test(written) ? part : undefined;
};

const every = (parts: ReadonlyArray<Part | undefined>): ReadonlyArray<Part> | undefined => (parts.includes(undefined) ? undefined : parts.filter((part) => part !== undefined));

const framesIn = (text: string) => {
  const heads = [...text.matchAll(frame)];
  return heads[0]?.index === 0 ? every(heads.map(({ index, 0: head }, at) => partOf(text, index + head.length, heads[at + 1]?.index ?? text.length, false))) : [];
};

export const partsIn = (text: string, type: string | undefined): ReadonlyArray<Part> | undefined => {
  const essence = essenceOf(type);
  const frames = framesIn(text);
  if (frames === undefined ? !/javascript|ecmascript/u.test(essence) : frames.length > 0) return frames;
  const opening = guard.exec(text)?.[0].length ?? 0;
  const lines = [...text.matchAll(/[^\r\n]+/gu)].filter(({ index, 0: line }) => index + line.length > opening);
  if (essence === "text/event-stream" || /^\s*(?:data|event): ?/u.test(text)) {
    return every(
      lines.map(({ 0: line, index }) => {
        const name = field.exec(line)?.[0];
        return name === undefined ? undefined : partOf(text, index + name.length, index + line.length, true);
      }),
    );
  }
  const isNumbered = essence === "text/x-script" && lines.length > 1;
  if (isNumbered) return every(lines.map(({ 0: line, index }) => partOf(text, index + (/^[PE]\d+:/u.exec(line)?.[0].length ?? 0), index + line.length, false)));
  const listed = /ndjson|json-seq|stream\+json/u.test(essence);
  if (opening === 0 && !listed && (!/^\s*[[{]/u.test(text) || /html|xml|javascript|ecmascript|css/u.test(essence))) return [];
  const whole = listed ? undefined : partOf(text, opening, text.length, false);
  return whole === undefined ? every(lines.map(({ 0: line, index }) => partOf(text, Math.max(opening, index + (line.startsWith("\u001e") ? 1 : 0)), index + line.length, false))) : [whole];
};
