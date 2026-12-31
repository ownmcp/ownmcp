import { Effect } from "effect";
import type { Piece } from "./areas.ts";
import type { Drawn } from "./drawn.ts";
import { changedIn, withoutSpaces } from "./matching.ts";
import type { Pause } from "./pause.ts";

const marks = /\[(?:redacted|value):[^\]]*\]/u;

const run = 3;

export const compact = (text: string) => withoutSpaces(text).toLowerCase();

const lettersOf = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();

export const hiddenIn = (name: string, copy: string): ReadonlyArray<string> => {
  const parts = [name.slice(...changedIn(name, copy))];
  let at = 0;
  for (const [index, kept] of copy.split(marks).entries()) {
    if (kept === "") continue;
    const next = name.indexOf(kept, at);
    if (next < 0) return parts;
    if (index > 0) parts.push(name.slice(at, next));
    at = next + kept.length;
  }
  return [...parts, name.slice(at)].filter((part) => part !== "");
};

const holding = (texts: ReadonlyArray<string>) => {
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

const drawing = (texts: ReadonlyArray<readonly [index: number, text: string]>) => {
  const byRun = new Map<string, Set<number>>();
  for (const [index, text] of texts) {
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
};

const unreadIn = (drawn: Drawn, isFrame: boolean) => {
  const isUnread: Array<boolean> = [];
  for (let node = 0; node < drawn.names.length; node += 1) isUnread.push(isFrame || isUnread[drawn.parent(node)] === true || drawn.root(node) === "closed" || (drawn.name(node).startsWith("::") && drawn.name(node) !== "::first-letter"));
  return ({ laid: { node } }: Piece) => isUnread[node] === true;
};

export const piecesHolding = (drawn: Drawn, pieces: ReadonlyArray<Piece>, hidden: ReadonlySet<string>, isFrame: boolean, pause: Pause): Effect.Effect<ReadonlySet<number>> =>
  Effect.gen(function* () {
    const found = new Set<number>();
    if (hidden.size === 0) return found;
    const [shown, written] = [pieces.map((piece) => compact(piece.shown)), pieces.map((piece) => compact(piece.written))];
    const fields = pieces.flatMap(({ field }, index) => (field === undefined ? [] : field.texts.map((text) => [index, compact(text)] as const)));
    const isUnread = unreadIn(drawn, isFrame);
    const searches = [holding(shown), holding(written), drawing(pieces.flatMap((piece, index) => (isUnread(piece) ? [[index, piece.shown] as const] : [])))];
    for (const part of hidden) {
      yield* pause;
      if (part.length < run) {
        for (const [index, text] of [...shown.entries(), ...written.entries(), ...fields]) if (text === part) found.add(index);
        continue;
      }
      for (const search of searches) for (const index of search(part)) found.add(index);
      for (const [index, text] of fields) if (text.includes(part)) found.add(index);
    }
    return found;
  });
