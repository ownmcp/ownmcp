import { isList, type Node, NumberText, parsed, textOf } from "@ownmcp.dev/core/json-text";
import { decodedFurther, type Decoded, type Range, searching, spellings, undivided, withoutGaps } from "@ownmcp.dev/core/redact";

export const typedMark = "[typed]";

export const beginning = 3;

export const laterFrom = 3;

const inside = 16;

const fieldName = /^[\w$-]{1,15}$/u;

const parseDepth = 3;

const deepest = 5;

const start = /(?:^|["'>=&?#]|(?<!\/)\/)\s*/gmu;

const end = /\s*(?:$|["'<>&#?/])/muy;

export const decodings = (text: string): ReadonlyArray<Decoded> | undefined => {
  const all: Array<Decoded> = [{ text, original: (range) => range }];
  const seen = new Set([text]);
  let level = [...all];
  for (let depth = 0; level.length > 0; depth += 1) {
    level = level.flatMap(decodedFurther).filter((next) => !seen.has(next.text) && seen.add(next.text).size > 0);
    if (level.length > 0 && depth === deepest) return undefined;
    all.push(...level);
  }
  return all;
};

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
  const short = new Set(values.filter(({ length }) => length < keyed));
  const long = new Map<string, Map<number, Set<string>>>();
  for (const value of values.filter(({ length }) => length >= keyed)) {
    const lengths = long.get(value.slice(0, keyed)) ?? new Map<number, Set<string>>();
    long.set(value.slice(0, keyed), lengths.set(value.length, (lengths.get(value.length) ?? new Set()).add(value)));
  }
  return (text: string, at: number): ReadonlyArray<number> => [
    ...[1, 2, 3, 4, 5, 6, 7].filter((length) => short.has(text.slice(at, at + length))),
    ...[...(long.get(text.slice(at, at + keyed)) ?? [])].flatMap(([length, ofLength]) => (ofLength.has(text.slice(at, at + length)) ? [length] : [])),
  ];
};

const rowFrom = 4;

const widestStep = 4;

const words = /[\p{L}\p{N}]+/gu;

const isOne = (text: string) => /^[\p{L}\p{N}]$/u.test(text);

const ofOnes = /^[\p{L}\p{N}]+$/u;

const rowsIn = (group: ReadonlyArray<string>) => {
  const rows = group.reduce<ReadonlyArray<string>>((before, text) => (isOne(text.trim()) ? [...before.slice(0, -1), `${before.at(-1) ?? ""}${text.trim()}`] : [...before, ""]), [""]);
  return rows.filter((row) => row.length >= rowFrom);
};

interface Row {
  readonly value: string;
  readonly ones: ReadonlyArray<string>;
  readonly isWhole: boolean;
}

const headOf = (ones: ReadonlyArray<string | undefined>) => ones.slice(0, rowFrom).join("");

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

const carrying = (rows: ReadonlyArray<Row>) => {
  const heads = Map.groupBy(
    rows.flatMap((row) => (row.isWhole ? [row] : row.ones.map((_, from) => ({ ...row, ones: row.ones.slice(from) })))).filter(({ ones }) => ones.length >= rowFrom && ones.every(isOne)),
    ({ ones }) => headOf(ones),
  );
  return (given: ReadonlyArray<string>, isJoined = true): ReadonlyMap<number, string> => {
    const found = new Map<number, string>();
    if (heads.size === 0) return found;
    const [places, pieces]: [Array<number>, Array<string>] = [[], []];
    for (const [at, text] of given.entries()) {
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
      let [head, next] = ["", from];
      while (head.length < rowFrom && (pieces[next] ?? "") !== "") {
        head += pieces[next];
        next += 1;
      }
      const wholes = (heads.get(head.slice(0, rowFrom)) ?? []).filter(({ isWhole }) => isWhole).map(({ value, ones }) => ({ value, count: piecesFrom(pieces, from, ones.join("")) }));
      const longest = wholes.reduce((most, whole) => (whole.count > most.count ? whole : most), { value: "", count: 1 });
      if (longest.count > 1) for (let index = 0; index < longest.count; index += 1) marks(from + index, longest.value);
    }
    const shown = pieces.map((piece) => (isOne(piece) ? piece : undefined));
    for (let step = 1; step <= widestStep; step += 1) {
      for (let from = 0; from + (rowFrom - 1) * step < shown.length; from += 1) {
        if (shown[from] === undefined) continue;
        const near = Array.from({ length: rowFrom }, (_, index) => shown[from + index * step]);
        if (near.includes(undefined)) continue;
        for (const { value, ones, isWhole } of heads.get(headOf(near)) ?? []) {
          const other = ones.findIndex((one, index) => shown[from + index * step] !== one);
          const length = other < 0 ? ones.length : isWhole ? 0 : other;
          for (let index = 0; index < length; index += 1) marks(from + index * step, isWhole ? value : (ones[index] ?? value));
        }
      }
    }
    return found;
  };
};

export const inRows = (values: ReadonlyArray<string>) => carrying(values.map((value) => ({ value, ones: Array.from(undivided(value) ?? value), isWhole: true })));

const leavesOf = (node: Node): ReadonlyArray<string> => {
  const leaves: Array<string> = [];
  const walk = (at: Node): void => {
    if (typeof at === "string") leaves.push(at);
    else if (at instanceof NumberText) leaves.push(at.source);
    else if (at === null || typeof at === "boolean") leaves.push("");
    else for (const next of isList(at) ? at : Object.values(at)) walk(next);
  };
  walk(node);
  return leaves;
};

export interface Typed {
  readonly inText: (text: string) => string | undefined;
  readonly inJson: (node: Node) => Node;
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
  const inFields = mark === undefined ? carrying(groups.flatMap(rowsIn).map((value) => ({ value, ones: Array.from(value), isWhole: false }))) : inRows(rows);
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

  const marksIn = ({ text: written, original }: Decoded): ReadonlyArray<Range & { readonly mark: string }> => {
    const text = spaced(written);
    const found: Array<Range & { readonly value?: string }> = [];
    for (const { 0: opening, index } of text.matchAll(start)) {
      const at = index + opening.length;
      for (const length of [...beginningAt(text, at), ...wholeAt(text, at).filter((whole) => endsAt(text, at + whole))]) found.push({ start: at, end: at + length });
    }
    found.push(...long(text));
    const all = [...text.matchAll(words)];
    for (const [at, value] of inFields(all.map(([word]) => word), false)) found.push({ start: all[at]?.index ?? 0, end: (all[at]?.index ?? 0) + (all[at]?.[0].length ?? 0), value });
    return found.map((range) => ({ ...original(range), mark: markOf(range.value ?? text.slice(range.start, range.end)) }));
  };

  const inText = (text: string): string | undefined => {
    if (plain.size === 0) return text;
    if (isValue(spaced(text))) return markOf(spaced(text));
    const read = decodings(text);
    if (read === undefined) return undefined;
    const copies: Array<string> = [];
    let at = 0;
    for (const mark of read.flatMap(marksIn).toSorted((left, right) => left.start - right.start || right.end - left.end)) {
      if (mark.start >= at) copies.push(text.slice(at, mark.start), mark.mark);
      at = Math.max(at, mark.end);
    }
    return copies.join("") + text.slice(at);
  };

  const inLeaf = (text: string, depth: number): string => {
    const inner = depth < parseDepth && !isValue(spaced(text)) ? parsed(text) : undefined;
    if (inner === undefined || typeof inner === "string") return inText(text) ?? typedMark;
    const copy = inNode(withoutRows(inner), depth + 1);
    return copy === inner ? text : textOf(copy);
  };

  const inName = (name: string) => (fieldName.test(name) ? name : (inText(name) ?? typedMark));

  const withoutRows = (node: Node): Node => {
    const hidden = typeof node === "object" ? inFields(leavesOf(node)) : new Map<number, string>();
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

  const inNode = (node: Node, depth: number): Node => {
    if (typeof node === "string") return inLeaf(node, depth);
    if (node instanceof NumberText) return isValue(node.source) ? markOf(node.source) : node;
    if (node === null || typeof node === "boolean") return node;
    if (isList(node)) {
      const items = node.map((item) => inNode(item, depth));
      return items.every((item, index) => item === node[index]) ? node : items;
    }
    const entries = Object.entries(node);
    const names = new Set<string>();
    const copies = entries.map(([name, value], index) => {
      const copy = inName(name);
      const unique = names.has(copy) ? `${copy}:${index}` : copy;
      names.add(unique);
      return [unique, inNode(value, depth)] as const;
    });
    return copies.every(([name, copy], index) => name === entries[index]?.[0] && copy === entries[index][1]) ? node : Object.fromEntries(copies);
  };

  return { inText, inJson: (node) => (plain.size === 0 ? node : inNode(withoutRows(node), 0)) };
};
