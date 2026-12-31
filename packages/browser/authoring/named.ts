import { Effect } from "effect";
import type { Piece } from "./areas.ts";
import type { Drawn } from "./drawn.ts";
import { compact, hiddenIn } from "./hidden.ts";
import { changedIn, type Matching } from "./matching.ts";
import { NoPicture } from "./no-picture.ts";
import type { Page } from "./page.ts";
import type { Pause } from "./pause.ts";
import { isPicture, isSmall } from "./pictures.ts";
import { type Box, isInside, spanning } from "./view.ts";

interface Numbered extends Piece {
  readonly index: number;
}

interface Read {
  readonly drawn: Drawn;
  readonly pieces: ReadonlyArray<Piece>;
  readonly svgs: ReadonlyArray<number | undefined>;
  readonly names: ReadonlyArray<string>;
}

const placedIn = (name: string) => {
  const placed = new Uint8Array(name.length);
  return {
    place: (text: string) => {
      if (text === "") return false;
      let at = name.indexOf(text);
      while (at >= 0 && placed[at] === 1) at = name.indexOf(text, at + 1);
      if (at >= 0) placed.fill(1, at, at + text.length);
      return at >= 0;
    },
    leaveOut: (text: string) => {
      for (let at = text === "" ? -1 : name.indexOf(text); at >= 0; at = name.indexOf(text, at + 1)) placed.fill(1, at, at + text.length);
    },
    isPlaced: (start: number, end: number) => placed.subarray(start, end).every((one) => one === 1),
  };
};

export interface Named {
  readonly found: ReadonlySet<number>;
  readonly hidden: ReadonlySet<string>;
}

const lowest = (lines: ReadonlyArray<Box>) => Math.max(...lines.map(({ y, height }) => y + height));

const byPlace = (same: ReadonlyArray<Numbered>, svgs: ReadonlyArray<number | undefined>) => {
  const inDrawings = same.filter(({ laid }) => svgs[laid.node] !== undefined).map(({ index }) => index);
  const inLines = same
    .filter(({ laid }) => svgs[laid.node] === undefined && laid.lines.length > 0)
    .map(({ index, laid: { lines } }) => ({ index, lines, end: lowest(lines) }))
    .toSorted((one, other) => one.end - other.end);
  return {
    inDrawings,
    within: (boxes: readonly [Box, ...ReadonlyArray<Box>], slack: number) => {
      const [first, ...others] = boxes;
      const { y, height } = spanning(first, others);
      let [low, high] = [0, inLines.length];
      while (low < high) {
        const middle = (low + high) >> 1;
        if ((inLines[middle]?.end ?? 0) < y - slack) low = middle + 1;
        else high = middle;
      }
      const found: Array<number> = [];
      for (let at = low; (inLines[at]?.end ?? Number.POSITIVE_INFINITY) <= y + height + slack; at += 1) {
        const { index, lines } = inLines[at] ?? { index: -1, lines: [] };
        if (lines.every((line) => isInside(line, boxes, slack))) found.push(index);
      }
      return found;
    },
  };
};

export const namedIn = ({ drawn, pieces, svgs, names }: Read, page: Page, { copyOf }: Matching, slack: number, pause: Pause): Effect.Effect<Named, NoPicture> =>
  Effect.gen(function* () {
    const [found, hidden] = [new Set<number>(), new Set<string>()];
    const changed: Array<{ readonly index: number; readonly name: string; readonly copy: string }> = [];
    for (const [index, name] of names.entries()) {
      const copy = yield* copyOf(name);
      if (copy !== name) changed.push({ index, name: compact(name), copy: compact(copy) });
    }
    if (changed.length === 0) return { found, hidden };
    const texts = yield* page.textsOf(changed.map(({ index }) => index));
    const numbered = pieces.map((piece, index) => ({ ...piece, index }));
    const byText = Map.groupBy(numbered.filter(({ field }) => field === undefined), ({ written }) => written);
    const placed = new Map<string, ReturnType<typeof byPlace>>();
    const placesOf = (data: string) => {
      const places = placed.get(data) ?? byPlace(byText.get(data) ?? [], svgs);
      placed.set(data, places);
      return places;
    };
    const isRepeated = new Set<string>();
    const alternatives = drawn.laid.flatMap(({ node, box }) => (isPicture(drawn.name(node), drawn.attribute(node, "type")) && !isSmall(box) ? [compact(drawn.attribute(node, "alt") ?? "")] : []));
    const others = Map.groupBy(
      numbered.flatMap(({ index, field, laid, shown }) => (field !== undefined ? field.texts : drawn.name(laid.node).startsWith("::") ? [shown] : []).map((text) => ({ index, text: compact(text) }))),
      ({ text }) => text,
    );
    for (const [at, { name, copy }] of changed.entries()) {
      const { place, leaveOut, isPlaced } = placedIn(name);
      const { texts: below, labels } = texts[at] ?? { texts: [], labels: [] };
      for (const { data, boxes } of below.toSorted((one, other) => other.data.length - one.data.length)) {
        yield* pause;
        const text = compact(data);
        const [first, ...others] = boxes;
        if (first === undefined || !name.includes(text)) continue;
        place(text);
        const { inDrawings, within } = placesOf(data);
        const same = within([first, ...others], slack);
        if (same.length + inDrawings.length === 0) return yield* new NoPicture({ reason: "place" });
        for (const index of same) found.add(index);
        if (!isRepeated.has(data)) for (const index of inDrawings) found.add(index);
        isRepeated.add(data);
      }
      for (const text of alternatives) place(text);
      for (const [text, same] of others) if (place(text)) for (const { index } of same) found.add(index);
      const [start, end] = changedIn(name, copy);
      if (isPlaced(start, end)) continue;
      const parts = hiddenIn(name, copy);
      for (const label of labels) leaveOut(compact(label));
      if (parts === undefined || !isPlaced(start, end)) return yield* new NoPicture({ reason: "name" });
      for (const part of parts) hidden.add(part);
    }
    return { found, hidden };
  });
