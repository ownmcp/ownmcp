import { Effect } from "effect";
import type { Piece } from "./areas.ts";
import type { Drawn } from "./drawn.ts";
import { withoutSpaces } from "./matching.ts";
import type { Pause } from "./pause.ts";

const marks = /\[(?:redacted|value):[^\]]*\]/u;

const run = 3;

export const compact = (text: string) => withoutSpaces(text).toLowerCase();

const lettersOf = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();

export const hiddenIn = (name: string, copy: string): ReadonlyArray<string> | undefined => {
  const [first = "", ...others] = copy.split(marks);
  const last = others.pop();
  if (last === undefined || !name.startsWith(first) || !name.slice(first.length).endsWith(last)) return undefined;
  const parts: Array<string> = [];
  let rest = name.slice(first.length, name.length - last.length);
  for (const kept of others) {
    if (kept === "") continue;
    const [before = "", after, ...more] = rest.split(kept);
    if (after === undefined || more.length > 0) return undefined;
    parts.push(before);
    rest = after;
  }
  return [...parts, rest].filter((part) => part !== "");
};

const joined = (texts: ReadonlyArray<string>) => {
  const starts: Array<number> = [];
  let length = 0;
  for (const text of texts) {
    starts.push(length);
    length += text.length;
  }
  const all = texts.join("");
  return (hidden: string) => {
    const found: Array<number> = [];
    for (let at = all.indexOf(hidden); at >= 0; at = all.indexOf(hidden, at + 1)) {
      let [low, high] = [0, starts.length];
      while (low < high) {
        const middle = (low + high) >> 1;
        if ((starts[middle] ?? 0) <= at) low = middle + 1;
        else high = middle;
      }
      for (let index = low - 1; (starts[index] ?? length) < at + hidden.length; index += 1) found.push(index);
    }
    return found;
  };
};

const holding = (texts: ReadonlyArray<string>) => {
  const [asWritten, asLetters] = [joined(texts.map(compact)), joined(texts.map(lettersOf))];
  return (hidden: string) => {
    const letters = lettersOf(hidden);
    return letters.length < run ? asWritten(hidden) : asLetters(letters);
  };
};

const drawing = (texts: ReadonlyArray<readonly [index: number, text: string]>, pause: Pause) =>
  Effect.gen(function* () {
    const byRun = new Map<string, Set<number>>();
    for (const [index, text] of texts) {
      yield* pause;
      const letters = lettersOf(text);
      for (let at = 0; at + run <= letters.length; at += 1) {
        const part = letters.slice(at, at + run);
        byRun.set(part, (byRun.get(part) ?? new Set()).add(index));
      }
    }
    return (hidden: string) => {
      const letters = lettersOf(hidden);
      const [covered, found] = [new Uint8Array(letters.length), new Set<number>()];
      for (let at = 0; at + run <= letters.length; at += 1) {
        const holders = byRun.get(letters.slice(at, at + run));
        if (holders === undefined) continue;
        covered.fill(1, at, at + run);
        for (const index of holders) found.add(index);
      }
      return covered.reduce((sum, one) => sum + one, 0) * 2 >= letters.length ? found : [];
    };
  });

const unreadIn = (drawn: Drawn, isFrame: boolean) => {
  const isUnread: Array<boolean> = [];
  for (let node = 0; node < drawn.names.length; node += 1) isUnread.push(isFrame || isUnread[drawn.parent(node)] === true || drawn.root(node) === "closed" || (drawn.name(node).startsWith("::") && drawn.name(node) !== "::first-letter"));
  return ({ laid: { node } }: Piece) => isUnread[node] === true;
};

export const piecesHolding = (drawn: Drawn, pieces: ReadonlyArray<Piece>, hidden: ReadonlySet<string>, isFrame: boolean, pause: Pause): Effect.Effect<ReadonlySet<number>> =>
  Effect.gen(function* () {
    const found = new Set<number>();
    if (hidden.size === 0) return found;
    const [shown, written] = [pieces.map((piece) => piece.shown), pieces.map((piece) => piece.written)];
    const fields = pieces.flatMap(({ field }, index) => (field === undefined ? [] : field.texts.map((text) => ({ index, text, holds: holding([text]) }))));
    const isUnread = unreadIn(drawn, isFrame);
    const searches = [holding(shown), holding(written), yield* drawing(pieces.flatMap((piece, index) => (isUnread(piece) ? [[index, piece.shown] as const] : [])), pause)];
    for (const part of hidden) {
      yield* pause;
      if (part.length < run) {
        for (const [index, text] of [...shown.entries(), ...written.entries(), ...fields.map(({ index, text }) => [index, text] as const)]) if (compact(text) === part) found.add(index);
        continue;
      }
      for (const search of searches) for (const index of search(part)) found.add(index);
      for (const { index, holds } of fields) if (holds(part).length > 0) found.add(index);
    }
    return found;
  });
