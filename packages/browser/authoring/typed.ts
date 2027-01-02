import { isList, type Node, NumberText, numberIn, parsing, textOf } from "@ownmcp.dev/core/json-text";
import { atOnce, makeBeat, type Steps } from "@ownmcp.dev/core/paced";
import { decodedFurther, type Decoded, type Range, searching, spellings, undivided, withoutGaps } from "@ownmcp.dev/core/redact";

export const typedMark = "[typed]";

export const beginning = 3;

export const laterFrom = 3;

const inside = 16;

const fieldValues = /[\s"'<>#?]+|=([^\s"'<>&#]*)/gu;

const fieldName = /^[\w$-]{1,15}$/u;

const parseDepth = 3;

const deepest = 5;

const start = /(?:^|["'>=&?#]|(?<!\/)\/)\s*/gmu;

const end = /\s*(?:$|["'<>&#?/])/muy;

const often = 256;

export const decoding = function* (text: string): Steps<ReadonlyArray<Decoded> | undefined> {
  const all: Array<Decoded> = [{ text, original: (range) => range }];
  const seen = new Set([text]);
  let level = [...all];
  for (let depth = 0; level.length > 0; depth += 1) {
    const further: Array<Decoded> = [];
    for (const from of level) further.push(...(yield* decodedFurther(from)));
    level = further.filter((next) => !seen.has(next.text) && seen.add(next.text).size > 0);
    if (level.length > 0 && depth === deepest) return undefined;
    all.push(...level);
  }
  return all;
};

export const decodings = (text: string) => atOnce(decoding(text));

const linesOf = (text: string) => (/[\r\n]/u.test(text) ? [...["\n", "\r\n", " ", ""].map((line) => text.replace(/\r\n|[\r\n]/gu, line)), ...text.split(/[\r\n]+/u)] : [text]);

const spaced = (text: string) => text.replace(/[^\S\r\n ]/gu, " ");

const asShown = (texts: ReadonlyArray<string>) => [...new Set([...texts, ...texts.map((text) => text.replace(/ {2,}/gu, " "))])].filter((text) => text !== "");

const suffixesOf = (texts: ReadonlyArray<string>, between: string): ReadonlyArray<string> => {
  const whole = texts.join(between);
  let at = 0;
  return texts.map((text) => {
    const from = at;
    at += text.length + between.length;
    return whole.slice(from);
  });
};

const commonAt = (text: string, at: number, run: string) => {
  let length = 0;
  while (length < run.length && text[at + length] === run[length]) length += 1;
  return length;
};

const longestIn = (runs: ReadonlyArray<string>) => {
  const sorted = [...new Set(runs)].toSorted((left, right) => (left < right ? -1 : 1));
  const firsts = new Set(sorted.map((run) => run[0]));
  return (text: string, at: number) => {
    if (!firsts.has(text[at])) return 0;
    let [low, high, longest] = [0, sorted.length, 0];
    while (low < high) {
      const middle = (low + high) >> 1;
      const run = sorted[middle] ?? "";
      const length = commonAt(text, at, run);
      longest = Math.max(longest, length);
      if (length === run.length || (run[length] ?? "") < (text[at + length] ?? "")) low = middle + 1;
      else high = middle;
    }
    return longest;
  };
};

const keyed = 8;

const wholeIn = (values: ReadonlyArray<string>) => {
  const firsts = new Set(values.map((value) => value[0]));
  const short = new Set(values.filter(({ length }) => length < keyed));
  const long = new Map<string, Map<number, Set<string>>>();
  for (const value of values.filter(({ length }) => length >= keyed)) {
    const lengths = long.get(value.slice(0, keyed)) ?? new Map<number, Set<string>>();
    long.set(value.slice(0, keyed), lengths.set(value.length, (lengths.get(value.length) ?? new Set()).add(value)));
  }
  return (text: string, at: number): ReadonlyArray<number> =>
    firsts.has(text[at])
      ? [
          ...[1, 2, 3, 4, 5, 6, 7].filter((length) => short.has(text.slice(at, at + length))),
          ...[...(long.get(text.slice(at, at + keyed)) ?? [])].flatMap(([length, ofLength]) => (ofLength.has(text.slice(at, at + length)) ? [length] : [])),
        ]
      : [];
};

const rowFrom = 4;

const widestStep = 4;

const words = /(?<![\p{L}\p{N}.])[\p{L}\p{N}](?:\.[\p{L}\p{N}]){3}(?![\p{L}\p{N}.])|[\p{L}\p{N}]+/gu;

const isOne = (text: string) => /^[\p{L}\p{N}]$/u.test(text);

const rowsIn = (group: ReadonlyArray<string>) => {
  const rows = group.reduce<ReadonlyArray<string>>((before, text) => (isOne(text.trim()) ? [...before.slice(0, -1), `${before.at(-1) ?? ""}${text.trim()}`] : [...before, ""]), [""]);
  return rows.filter((row) => row.length >= rowFrom);
};

interface Row {
  readonly value: string;
  readonly ones: ReadonlyArray<string>;
  readonly isWhole: boolean;
}

const headOf = (ones: ReadonlyArray<string>) => ones.slice(0, rowFrom).join("");

const piecesFrom = (pieces: ReadonlyArray<string>, from: number, whole: string) => {
  let [count, length] = [0, 0];
  while (length < whole.length) {
    const piece = pieces[from + count] ?? "";
    if (piece === "" || !whole.startsWith(piece, length)) return 0;
    count += 1;
    length += piece.length;
  }
  return count;
};

const ofOnes = /^[\p{L}\p{N}]+$/u;

const headFrom = (pieces: ReadonlyArray<string>, from: number) => {
  let head = "";
  for (let at = from; head.length < rowFrom && (pieces[at] ?? "") !== ""; at += 1) head += pieces[at];
  return head.slice(0, rowFrom);
};

export const makeCarrying = () => {
  const heads = new Map<string, Array<Row>>();
  const add = (row: Row) => {
    if (row.ones.length < rowFrom) return;
    const ofHead = heads.get(headOf(row.ones)) ?? [];
    ofHead.push(row);
    heads.set(headOf(row.ones), ofHead);
  };
  const headAt = (shown: ReadonlyArray<string | undefined>, from: number, step: number) => {
    let head = "";
    for (let index = 0; index < rowFrom; index += 1) {
      const one = shown[from + index * step];
      if (one === undefined) return undefined;
      head += one;
    }
    return head;
  };
  return {
    isEmpty: () => heads.size === 0,
    typed: (row: string) => Array.from(row).forEach((_, from, ones) => add({ value: row, ones: ones.slice(from), isWhole: false })),
    whole: (value: string) => {
      const written = undivided(value) ?? value;
      if (ofOnes.test(written)) add({ value, ones: Array.from(written), isWhole: true });
    },
    find: function* (texts: ReadonlyArray<string>, isJoined = true): Steps<ReadonlyMap<number, string>> {
      const found = new Map<number, string>();
      if (heads.size === 0) return found;
      const isDue = makeBeat(often);
      const [places, pieces]: [Array<number>, Array<string>] = [[], []];
      for (const [at, text] of texts.entries()) {
        if (isDue()) yield;
        const piece = withoutGaps(text.trim());
        if (piece === "" && text !== "") continue;
        places.push(at);
        pieces.push(ofOnes.test(piece) ? piece : "");
      }
      const marks = (at: number, value: string) => {
        const place = places[at];
        if (place !== undefined && !found.has(place)) found.set(place, value);
      };
      for (let from = 0; isJoined && from < pieces.length; from += 1) {
        if (isDue()) yield;
        let longest = { value: "", count: 1 };
        for (const { value, ones, isWhole } of heads.get(headFrom(pieces, from)) ?? []) {
          const count = isWhole && ones.length > rowFrom ? piecesFrom(pieces, from, ones.join("")) : 0;
          if (count > longest.count) longest = { value, count };
        }
        for (let index = 0; longest.count > 1 && index < longest.count; index += 1) marks(from + index, longest.value);
      }
      const shown = pieces.map((piece) => (isOne(piece) ? piece : undefined));
      for (let step = 1; step <= widestStep; step += 1) {
        for (let from = 0; from + (rowFrom - 1) * step < shown.length; from += 1) {
          if (isDue()) yield;
          for (const { value, ones, isWhole } of heads.get(headAt(shown, from, step) ?? "") ?? []) {
            const other = ones.findIndex((one, index) => shown[from + index * step] !== one);
            const length = other < 0 ? ones.length : isWhole ? 0 : other;
            for (let index = 0; index < length; index += 1) marks(from + index * step, isWhole ? value : (ones[index] ?? value));
          }
        }
      }
      return found;
    },
  };
};

type Parent = Exclude<Node, string | number | boolean | null | NumberText>;

const isParent = (node: Node): node is Parent => typeof node === "object" && node !== null && !(node instanceof NumberText);

const leavesOf = function* (node: Node): Steps<ReadonlyArray<string>> {
  const leaves: Array<string> = [];
  const isDue = makeBeat(often);
  const walk = function* (at: Parent): Steps<void> {
    for (const next of isList(at) ? at : Object.values(at)) {
      if (isDue()) yield;
      if (isParent(next)) yield* walk(next);
      else leaves.push(typeof next === "string" ? next : (numberIn(next) ?? ""));
    }
  };
  yield* walk([node]);
  return leaves;
};

export interface Typed {
  readonly inText: (text: string) => Steps<string | undefined>;
  readonly inJson: (node: Node) => Steps<Node>;
}

interface Turn {
  readonly text: string;
  readonly number: number;
}

const turnsOf = (texts: ReadonlyArray<string>): ReadonlyArray<Turn> => texts.map((text, index) => ({ text, number: index + 1 }));

const numbersOf = (turns: ReadonlyArray<Turn>) => {
  const shown = turns.flatMap(({ text, number }) => asShown([text, ...linesOf(text), text.trim()]).map((one) => ({ text: one, number })));
  const spelled = shown.flatMap(({ text, number }) => spellings(text).map((one) => ({ text: one, number })));
  const known = new Map<string, number>();
  const look = (text: string) => [...shown, ...spelled].find((turn) => turn.text === text)?.number ?? [...shown, ...spelled].find((turn) => turn.text.startsWith(text))?.number ?? 1;
  return (text: string) => {
    const number = known.get(text) ?? look(text);
    known.set(text, number);
    return number;
  };
};

export const typedText = (given: ReadonlyArray<ReadonlyArray<string>>, current: number | undefined, { mark, rows = [] }: { readonly mark?: (text: string) => string; readonly rows?: ReadonlyArray<string> } = {}): Typed => {
  const groups = given.map((group) => group.map(spaced));
  const isKept = ({ text, number }: Turn) => number === current || text.trim().length >= laterFrom;
  const alone = groups.flatMap((group) => turnsOf(group).filter(isKept));
  const texts = asShown(alone.flatMap(({ text }) => linesOf(text)));
  const inARow = groups.filter(({ length }) => length > 1).flatMap((group) => [group, group.map((text) => text.trim())].flatMap((turns, index) => turnsOf(suffixesOf(turns, index === 0 ? "" : " ")).filter((turn) => current !== undefined || isKept(turn))));
  const joined = inARow.map(({ text }) => text);
  const numberOf = numbersOf([...alone, ...inARow, ...groups.flatMap(turnsOf)]);
  const markOf = (text: string) => mark?.(text) ?? `[typed:${numberOf(text)}]`;
  const plain = new Set(asShown([...texts, ...texts.map((text) => text.trim()), ...joined]));
  const values = [...new Set(asShown([...texts, ...groups.flatMap((group) => [group.join(""), group.map((text) => text.trim()).join(" ")])]).flatMap(spellings))];
  const longestAt = longestIn([...plain]);
  const wholeAt = wholeIn([...plain, ...values]);
  const inFields = makeCarrying();
  if (mark === undefined) groups.flatMap(rowsIn).forEach(inFields.typed);
  else rows.forEach(inFields.whole);
  const long = searching(values.filter((value) => value.trim().length >= inside));

  const isValue = (text: string) => plain.has(text) || (text.length >= beginning && longestAt(text, 0) === text.length);

  const endsAt = (text: string, at: number) => {
    end.lastIndex = at;
    return end.test(text);
  };

  const beginningAt = (text: string, at: number) => {
    let length = longestAt(text, at);
    while (length >= beginning && !endsAt(text, at + length)) length -= 1;
    return length >= beginning ? [length] : [];
  };

  const marksIn = function* ({ text: written, original }: Decoded): Steps<ReadonlyArray<Range & { readonly mark: string }>> {
    const isDue = makeBeat(often);
    const text = spaced(written);
    const found: Array<Range & { readonly value?: string }> = [];
    for (const { 0: opening, index } of text.matchAll(start)) {
      if (isDue()) yield;
      const at = index + opening.length;
      for (const length of [...beginningAt(text, at), ...wholeAt(text, at).filter((whole) => endsAt(text, at + whole))]) found.push({ start: at, end: at + length });
    }
    for (const range of long(text)) {
      if (range === undefined) yield;
      else found.push(range);
    }
    yield;
    if (!inFields.isEmpty()) {
      const all: Array<Range & { readonly word: string }> = [];
      for (const { 0: word, index } of text.matchAll(words)) {
        if (isDue()) yield;
        all.push({ word, start: index, end: index + word.length });
      }
      const sent: Array<Range & { readonly word: string }> = [];
      for (const { 0: whole, 1: word = "", index } of text.matchAll(fieldValues)) {
        if (isDue()) yield;
        sent.push({ word, start: index + whole.length - word.length, end: index + whole.length });
      }
      for (const [at, value] of yield* inFields.find(sent.map(({ word }) => word))) found.push(...sent.slice(at, at + 1).map((range) => ({ ...range, value })));
      for (const [at, value] of yield* inFields.find(all.map(({ word }) => word), false)) found.push(...all.slice(at, at + 1).map((range) => ({ ...range, value })));
    }
    return found.map((range) => ({ ...original(range), mark: markOf(range.value ?? text.slice(range.start, range.end)) }));
  };

  const inText = function* (text: string): Steps<string | undefined> {
    if (plain.size === 0) return text;
    if (isValue(spaced(text))) return markOf(spaced(text));
    const read = yield* decoding(text);
    if (read === undefined) return undefined;
    const found: Array<Range & { readonly mark: string }> = [];
    for (const level of read) found.push(...(yield* marksIn(level)));
    const copies: Array<string> = [];
    let at = 0;
    for (const mark of found.toSorted((left, right) => left.start - right.start || right.end - left.end)) {
      if (mark.start >= at) copies.push(text.slice(at, mark.start), mark.mark);
      at = Math.max(at, mark.end);
    }
    return copies.join("") + text.slice(at);
  };

  const isDue = makeBeat(often);

  const inLeaf = function* (text: string, depth: number): Steps<string> {
    const inner = depth < parseDepth && !isValue(spaced(text)) ? yield* parsing(text) : undefined;
    if (inner === undefined || typeof inner === "string") return (yield* inText(text)) ?? typedMark;
    const copy = yield* inNode(yield* withoutRows(inner), depth + 1);
    return copy === inner ? text : textOf(copy);
  };

  const inName = (name: string) => (fieldName.test(name) ? name : (atOnce(inText(name)) ?? typedMark));

  const withoutRows = function* (node: Node): Steps<Node> {
    if (inFields.isEmpty() || typeof node !== "object") return node;
    const hidden = yield* inFields.find(yield* leavesOf(node));
    if (hidden.size === 0) return node;
    let leaf = -1;
    const copied = (at: Node): Node => {
      if (at !== null && typeof at === "object" && !(at instanceof NumberText)) return isList(at) ? at.map(copied) : Object.fromEntries(Object.entries(at).map(([name, value]) => [name, copied(value)]));
      leaf += 1;
      const value = hidden.get(leaf);
      return value === undefined ? at : markOf(value);
    };
    return copied(node);
  };

  const inNode = function* (node: Node, depth: number): Steps<Node> {
    if (isDue()) yield;
    if (typeof node === "string") return yield* inLeaf(node, depth);
    const number = numberIn(node);
    if (number !== undefined) return isValue(number) ? markOf(number) : node;
    if (node === null || typeof node !== "object" || node instanceof NumberText) return node;
    if (isList(node)) {
      const items: Array<Node> = [];
      for (const item of node) items.push(yield* inNode(item, depth));
      return items.every((item, index) => item === node[index]) ? node : items;
    }
    const entries = Object.entries(node);
    const names = new Set<string>();
    const copies: Array<readonly [string, Node]> = [];
    for (const [index, [name, value]] of entries.entries()) {
      const copy = inName(name);
      const unique = names.has(copy) ? `${copy}:${index}` : copy;
      names.add(unique);
      copies.push([unique, yield* inNode(value, depth)]);
    }
    return copies.every(([name, copy], index) => name === entries[index]?.[0] && copy === entries[index][1]) ? node : Object.fromEntries(copies);
  };

  const inJson = function* (node: Node): Steps<Node> {
    return plain.size === 0 ? node : yield* inNode(yield* withoutRows(node), 0);
  };

  return { inText, inJson };
};
