import { Effect } from "effect";
import type { Piece } from "./areas.ts";
import type { Drawn } from "./drawn.ts";
import { changedIn, type Matching, withoutSpaces } from "./matching.ts";
import { NoPicture } from "./no-picture.ts";
import type { Page } from "./page.ts";
import { isPicture, isSmall } from "./pictures.ts";
import { isInside } from "./view.ts";

interface Read {
  readonly drawn: Drawn;
  readonly pieces: ReadonlyArray<Piece>;
  readonly svgs: ReadonlyArray<number | undefined>;
  readonly names: ReadonlyArray<string>;
}

const compact = (text: string) => withoutSpaces(text).toLowerCase();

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
    isPlaced: (start: number, end: number) => placed.subarray(start, end).every((one) => one === 1),
  };
};

export const namedIn = ({ drawn, pieces, svgs, names }: Read, page: Page, { copyOf }: Matching, slack: number): Effect.Effect<ReadonlySet<number>, NoPicture> =>
  Effect.gen(function* () {
    const found = new Set<number>();
    const changed: Array<{ readonly index: number; readonly name: string; readonly copy: string }> = [];
    for (const [index, name] of names.entries()) {
      const copy = yield* copyOf(name);
      if (copy !== name) changed.push({ index, name: compact(name), copy: compact(copy) });
    }
    if (changed.length === 0) return found;
    const texts = yield* page.textsOf(changed.map(({ index }) => index));
    const numbered = pieces.map((piece, index) => ({ ...piece, index }));
    const byText = Map.groupBy(numbered.filter(({ field }) => field === undefined), ({ written }) => written);
    const alternatives = drawn.laid.flatMap(({ node, box }) => (isPicture(drawn.name(node), drawn.attribute(node, "type")) && !isSmall(box) ? [compact(drawn.attribute(node, "alt") ?? "")] : []));
    const others = Map.groupBy(
      numbered.flatMap(({ index, field, laid, shown }) => (field !== undefined ? field.texts : drawn.name(laid.node).startsWith("::") ? [shown] : []).map((text) => ({ index, text: compact(text) }))),
      ({ text }) => text,
    );
    for (const [at, { name, copy }] of changed.entries()) {
      const { place, isPlaced } = placedIn(name);
      for (const { data, boxes } of (texts[at] ?? []).toSorted((one, other) => other.data.length - one.data.length)) {
        const text = compact(data);
        if (boxes.length === 0 || !name.includes(text)) continue;
        place(text);
        const same = (byText.get(data) ?? []).filter(({ laid }) => svgs[laid.node] !== undefined || (laid.lines.length > 0 && laid.lines.every((line) => isInside(line, boxes, slack))));
        if (same.length === 0) return yield* new NoPicture({ reason: "place" });
        for (const { index } of same) found.add(index);
      }
      for (const text of alternatives) place(text);
      for (const [text, same] of others) if (place(text)) for (const { index } of same) found.add(index);
      if (!isPlaced(...changedIn(name, copy))) return yield* new NoPicture({ reason: "name" });
    }
    return found;
  });
