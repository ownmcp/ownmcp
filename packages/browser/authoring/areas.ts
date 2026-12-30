import { Effect } from "effect";
import { originOf } from "./binding.ts";
import { documentsOf, type Drawn, type Laid } from "./drawn.ts";
import { type Field, fieldsIn, isSecretField } from "./fields.ts";
import { type Compared, makeMatching, type Matching } from "./matching.ts";
import { joinedTexts } from "./joined.ts";
import { NoPicture } from "./no-picture.ts";
import { makePause, type Pause } from "./pause.ts";
import { hasPicture, isGlass, isPicture, isPicturedListItem, isSmall } from "./pictures.ts";
import { type Box, type View, viewOf } from "./view.ts";

export type Reason = "field" | "frame" | "password" | "picture" | "text";

export interface Area extends Box {
  readonly reason: Reason;
  readonly node: number;
}

export interface Answers {
  readonly metrics: unknown;
  readonly snapshot: unknown;
}

export interface Reading {
  readonly view: View;
  readonly scroll: Drawn["scroll"];
  readonly matches: ReadonlySet<string>;
  readonly elements: ReadonlyArray<number>;
  readonly areas: ReadonlyArray<Area>;
}

type Effects = "filter" | "initial-letter" | "reflection" | "shadow" | "stroke";

interface Shown {
  readonly drawn: Drawn;
  readonly frame: Laid | undefined;
  readonly effects: ReadonlyArray<ReadonlySet<Effects>>;
  readonly svgs: ReadonlyArray<number | undefined>;
}

const margin = 2;

const isIn = (view: View, { x, y, width, height }: Box) => x - margin < view.width && y - margin < view.height && x + width + margin > 0 && y + height + margin > 0;

const downwards = <A>(drawn: Drawn, first: A, next: (above: A, node: number) => A): ReadonlyArray<A> => {
  const all: Array<A> = [];
  for (let node = 0; node < drawn.names.length; node += 1) all.push(next(all[drawn.parent(node)] ?? first, node));
  return all;
};

const isSet = (value: string, unset: string) => value !== "" && value !== unset;

const effectsOf = ({ style }: Laid): ReadonlyArray<Effects> => [
  ...(isSet(style("filter"), "none") ? (["filter"] as const) : []),
  ...(isSet(style("initial-letter"), "normal") ? (["initial-letter"] as const) : []),
  ...(isSet(style("-webkit-box-reflect"), "none") ? (["reflection"] as const) : []),
  ...(isSet(style("text-shadow"), "none") ? (["shadow"] as const) : []),
  ...(isSet(style("-webkit-text-stroke-width"), "0px") ? (["stroke"] as const) : []),
];

const shownIn = (documents: ReadonlyArray<Drawn>): ReadonlyArray<Shown> => {
  const all: Array<Shown | undefined> = [];
  const holders = new Map<number, { readonly outer: number; readonly node: number }>();
  documents.forEach((drawn, index) => {
    for (const { node } of drawn.laid) {
      const inner = drawn.inner(node);
      if (inner !== undefined) holders.set(inner, { outer: index, node });
    }
    const holder = holders.get(index);
    const outer = holder === undefined ? undefined : all[holder.outer];
    if (index > 0 && (holder === undefined || outer === undefined)) return void all.push(undefined);
    const laid = Map.groupBy(drawn.laid, ({ node }) => node);
    all.push({
      drawn,
      frame: holder === undefined || outer === undefined ? undefined : (outer.frame ?? outer.drawn.laid.find(({ node }) => node === holder.node)),
      effects: downwards<ReadonlySet<Effects>>(drawn, holder === undefined ? new Set() : (outer?.effects[holder.node] ?? new Set()), (above, node) => {
        const own = laid.get(node)?.flatMap(effectsOf) ?? [];
        return own.every((effect) => above.has(effect)) ? above : new Set([...above, ...own]);
      }),
      svgs: downwards<number | undefined>(drawn, undefined, (above, node) => above ?? (drawn.name(node) === "svg" ? node : undefined)),
    });
  });
  return all.flatMap((shown) => shown ?? []);
};

const isSameOrigin = (inner: string, outer: string) => inner.startsWith("about:") || (originOf(inner) !== undefined && originOf(inner) === originOf(outer));

const frames = new Set(["fencedframe", "frame", "iframe"]);

interface Piece {
  readonly laid: Laid;
  readonly shown: string;
  readonly written: string;
  readonly field: Field | undefined;
}

const piecesOf = (drawn: Drawn): ReadonlyArray<Piece> => {
  const fieldOf = fieldsIn(drawn);
  return drawn.laid.flatMap((laid): ReadonlyArray<Piece> => {
    if (laid.text !== undefined) return [{ laid, shown: laid.text, written: drawn.written(laid.node), field: undefined }];
    const field = fieldOf(laid.node);
    return field === undefined ? [] : [{ laid, shown: field.isDotted ? "" : field.value, written: field.isDotted ? "" : field.value, field }];
  });
};

interface Around {
  readonly view: View;
  readonly documents: ReadonlyArray<Drawn>;
  readonly matching: Matching;
  readonly pause: Pause;
}

const matchedIn = (drawn: Drawn, pieces: ReadonlyArray<Piece>, isShown: (piece: Piece) => boolean, { isMatch, inNeighbours }: Matching) =>
  Effect.gen(function* () {
    const found = new Set([...(yield* inNeighbours(pieces.map(({ shown }) => shown))), ...(yield* inNeighbours(pieces.map(({ written }) => written)))]);
    const known = pieces.filter((_, index) => found.has(index));
    const shownPieces = new Set(pieces.flatMap((piece, index) => (isShown(piece) ? [index] : [])));
    for (const [index, piece] of pieces.entries()) {
      if (found.has(index) || !shownPieces.has(index)) continue;
      for (const text of piece.field?.texts ?? [piece.shown, piece.written]) if (yield* isMatch(text)) found.add(index);
    }
    for (const { texts, of } of joinedTexts(drawn, pieces)) {
      if (!of.some((index) => shownPieces.has(index))) continue;
      for (const text of texts) if (yield* isMatch(text)) for (const index of of) found.add(index);
    }
    return { known, matched: pieces.filter((piece, index) => found.has(index) && shownPieces.has(index) && (piece.field !== undefined || piece.shown.trim() !== "")) };
  });

const copying = new Set(["feimage", "use"]);

const defining = new Set(["clippath", "marker", "mask", "pattern"]);

const undrawn = new Set(["desc", "metadata", "script", "style", "title"]);

const copiedIn = ({ drawn, svgs }: Shown) => {
  const hasCopies = drawn.names.some((name) => copying.has(name));
  const defined = downwards(drawn, false, (above, node) => above || defining.has(drawn.name(node)));
  return (node: number) => svgs[node] !== undefined && (hasCopies || defined[node] === true);
};

const holdsCopied = ({ drawn, svgs }: Shown, isCopied: (node: number) => boolean, { isMatch, inNeighbours }: Matching) =>
  Effect.gen(function* () {
    const written = drawn.names.flatMap((name, node) => (name === "#text" && isCopied(node) && !undrawn.has(drawn.name(drawn.parent(node))) ? [{ svg: svgs[node], text: drawn.written(node) }] : []));
    if ((yield* inNeighbours(written.map(({ text }) => text))).size > 0) return true;
    const whole = [...Map.groupBy(written, ({ svg }) => svg).values()].flatMap((texts) => ["", " "].map((between) => texts.map(({ text }) => text).join(between)));
    for (const text of [...written.map(({ text }) => text), ...whole]) if (yield* isMatch(text)) return true;
    return false;
  });

const elementsAt = (drawn: Drawn, text: number): ReadonlyArray<number> => {
  let element = text;
  while (/^(?:#|::)/u.test(drawn.name(element))) element = drawn.parent(element);
  const slots: Array<number> = [];
  for (let above = drawn.parent(element); above >= 0; above = drawn.parent(above)) if (drawn.name(above) === "slot") slots.push(above);
  return [element, ...slots].map(drawn.identity);
};

const skippedIn = (drawn: Drawn) => {
  const boxes = new Map(
    drawn.laid.flatMap(({ node, box, style }) => {
      const shows = style("content-visibility");
      return shows === "auto" || shows === "hidden" ? [[node, shows === "auto" ? [box] : []] as const] : [];
    }),
  );
  return downwards<ReadonlyArray<Box> | undefined>(drawn, undefined, (above, node) => above ?? boxes.get(node));
};

const readShown = (shown: Shown, index: number, { view, documents, matching, pause }: Around) =>
  Effect.gen(function* () {
    const { drawn, frame, effects, svgs } = shown;
    const [areas, matches, elements]: [Array<Area>, Array<string>, Array<number>] = [[], [], []];
    const [holder, address] = [documents[0], documents[0]?.address ?? ""];
    const isVisible = (boxes: ReadonlyArray<Box>) => (frame === undefined ? boxes : [frame.box]).some((box) => isIn(view, box));
    const cover = (node: number, boxes: ReadonlyArray<Box>, reason: Reason) => {
      if (effects[node]?.has("reflection") === true) return Effect.fail(new NoPicture({ reason: "reflection" }));
      if (frame === undefined) for (const box of boxes) areas.push({ ...box, reason, node: drawn.identity(node) });
      else if (holder !== undefined) areas.push({ ...frame.box, reason: "frame", node: holder.identity(frame.node) });
      return Effect.void;
    };
    const drawnInPlace = (node: number) => {
      const [effect] = effects[node] ?? [];
      return effect === undefined ? Effect.void : Effect.fail(new NoPicture({ reason: effect }));
    };

    const pieces = piecesOf(drawn);
    yield* pause;
    const laidOf = new Map(drawn.laid.map((laid) => [laid.node, laid]));
    const [isCopied, skipped] = [copiedIn(shown), skippedIn(drawn)];
    const isDrawnElsewhere = (node: number) => (effects[node]?.size ?? 0) > 0 || isCopied(node);
    const isShown = ({ laid, field }: Piece) => isDrawnElsewhere(laid.node) || isVisible(field !== undefined ? [laid.box] : laid.lines.length > 0 ? laid.lines : (skipped[laid.node] ?? [laid.box]));
    if (yield* holdsCopied(shown, isCopied, matching)) return yield* new NoPicture({ reason: "use" });
    const { known, matched } = yield* matchedIn(drawn, pieces, isShown, matching);
    if (frame === undefined) for (const { laid } of [...known, ...matched]) elements.push(...elementsAt(drawn, laid.node));
    for (const { laid, shown: text, field } of matched) {
      yield* drawnInPlace(laid.node);
      const [svg, boxes] = [svgs[laid.node], field === undefined ? laid.lines : [laid.box]];
      if (isCopied(laid.node)) return yield* new NoPicture({ reason: "use" });
      if (boxes.length === 0) return yield* new NoPicture({ reason: "unplaced" });
      matches.push(JSON.stringify([index, text, boxes, frame?.box]));
      yield* cover(laid.node, boxes, field === undefined ? "text" : "field");
      if (svg === undefined) continue;
      const outermost = laidOf.get(svg);
      if (outermost !== undefined) yield* cover(svg, [outermost.box], "picture");
    }

    const worded = new Set(pieces.flatMap(({ laid, shown: text }) => (text.trim() === "" ? [] : [svgs[laid.node]])));
    const fields = new Map(pieces.map(({ laid, field }) => [laid.node, field]));
    const markers = new Map(drawn.laid.flatMap((laid) => (drawn.name(laid.node) === "::marker" ? [[drawn.parent(laid.node), laid] as const] : [])));
    for (const laid of drawn.laid) {
      yield* pause;
      if (laid.text !== undefined) continue;
      const [node, name, boxes] = [laid.node, drawn.name(laid.node), [laid.box]];
      if (frames.has(name)) {
        const inner = documents[drawn.inner(node) ?? documents.length]?.address;
        if (inner === undefined || !isSameOrigin(inner, address)) yield* cover(node, boxes, "frame");
      }
      const field = fields.get(node);
      if (field !== undefined && (yield* isSecretField(field, matching))) {
        if (!field.isDotted && field.value !== "") yield* drawnInPlace(node);
        yield* cover(node, boxes, field.isPassword ? "password" : "field");
      }
      const isDrawing = svgs[node] === node && !worded.has(node);
      if (!isSmall(laid.box) && (isPicture(name, drawn.attribute(node, "type")) || isDrawing || hasPicture(laid, name))) yield* cover(node, boxes, "picture");
      if (!isPicturedListItem(laid)) continue;
      const marker = markers.get(node);
      if (marker === undefined) return yield* new NoPicture({ reason: "unplaced" });
      if (isSmall(marker.box)) continue;
      yield* cover(marker.node, [marker.box], "picture");
      yield* cover(node, boxes, "picture");
    }
    return { areas, matches, elements };
  });

const keyOf = ({ node, reason, x, y, width, height }: Area) => [node, reason, x, y, width, height].join(" ");

const once = (areas: ReadonlyArray<Area>): ReadonlyArray<Area> => [...new Map(areas.map((area) => [keyOf(area), area])).values()];

export const readingOf = ({ metrics, snapshot }: Answers, compared: Compared): Effect.Effect<Reading, NoPicture> =>
  Effect.gen(function* () {
    const pause = makePause();
    const view = yield* viewOf(metrics);
    const documents = yield* documentsOf(snapshot, view);
    yield* pause;
    if (documents.some(({ laid }) => laid.some(isGlass))) return yield* new NoPicture({ reason: "backdrop" });
    const matching = yield* makeMatching(compared, pause);
    const shownDocuments = shownIn(documents);
    yield* pause;
    const read = yield* Effect.forEach(shownDocuments, (shown) => readShown(shown, documents.indexOf(shown.drawn), { view, documents, matching, pause }));
    return { view, scroll: documents[0]?.scroll ?? [0, 0], matches: new Set(read.flatMap(({ matches }) => matches)), elements: [...new Set(read.flatMap(({ elements }) => elements))], areas: once(read.flatMap(({ areas }) => areas)) };
  });

const spanning = <B extends Box>(first: B, others: ReadonlyArray<Box>): B =>
  others.reduce<B>((one, other) => {
    const [x, y] = [Math.min(one.x, other.x), Math.min(one.y, other.y)];
    return { ...one, x, y, width: Math.max(one.x + one.width, other.x + other.width) - x, height: Math.max(one.y + one.height, other.y + other.height) - y };
  }, first);

const placeOf = ({ view, scroll }: Reading) => JSON.stringify([view, scroll]);

export const areasOver = (first: Reading, second: Reading): ReadonlyArray<Area> | undefined => {
  if (placeOf(first) !== placeOf(second) || first.matches.size !== second.matches.size || ![...second.matches].every((match) => first.matches.has(match))) return undefined;
  const before = Map.groupBy(first.areas, ({ node }) => node);
  if (second.areas.some((area) => isIn(second.view, area) && !before.has(area.node))) return undefined;
  const unmoved = new Set(first.areas.map(keyOf));
  const ways = [...Map.groupBy(second.areas, ({ node }) => node)].flatMap(([node, now]) => {
    const [was, [moved]] = [before.get(node), now.filter((area) => !unmoved.has(keyOf(area)))];
    return was === undefined || moved === undefined ? [] : [spanning(moved, [...was, ...now])];
  });
  return once([...first.areas, ...second.areas, ...ways]);
};
