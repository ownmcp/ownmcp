import { Effect } from "effect";
import { originOf } from "./binding.ts";
import { documentsOf, type Drawn, type Laid } from "./drawn.ts";
import { type Field, fieldsIn, isSecretField } from "./fields.ts";
import { changedIn, type Compared, makeMatching, type Matching, mostCompared } from "./matching.ts";
import { piecesHolding } from "./hidden.ts";
import { joinedTexts, textsUnread } from "./joined.ts";
import { type Lettered, overhang } from "./letters.ts";
import { type Named, namedIn } from "./named.ts";
import { failed, NoPicture } from "./no-picture.ts";
import type { Page } from "./page.ts";
import { makePause, type Pause } from "./pause.ts";
import { hasPicture, isDrawnOutside, isGlass, isOpen, isPicture, isPicturedListItem, isSmall } from "./pictures.ts";
import { type Box, isInside, spanning, type View, viewOf } from "./view.ts";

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

export interface Piece {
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
  readonly page: Page;
}

const matchedIn = (drawn: Drawn, pieces: ReadonlyArray<Piece>, isRead: (piece: Piece) => boolean, { isFrame, isWhole }: { readonly isFrame: boolean; readonly isWhole: boolean }, { matching: { copyOf, isMatch, inNeighbours }, pause }: Around) =>
  Effect.gen(function* () {
    const found = new Set([...(yield* inNeighbours(pieces.map(({ shown }) => shown))), ...(yield* inNeighbours(pieces.map(({ written }) => written)))]);
    const read = new Set(pieces.flatMap((piece, index) => (isRead(piece) ? [index] : [])));
    for (const [index, piece] of pieces.entries()) {
      if (found.has(index) || !read.has(index)) continue;
      for (const text of piece.field?.texts ?? [piece.shown, piece.written]) if (yield* isMatch(text)) found.add(index);
    }
    yield* pause;
    for (const { text, of } of yield* joinedTexts(drawn, pieces, pause)) if (of.some((index) => read.has(index)) && (yield* isMatch(text))) for (const index of of) found.add(index);
    yield* pause;
    for (const { text, parts } of yield* textsUnread(drawn, pieces, isWhole, pause)) {
      const read = text.trimEnd();
      const [from, to] = isFrame && read.length > mostCompared ? [0, read.length] : changedIn(read, yield* copyOf(read));
      for (const { index, start, end } of parts) if (start < to && end > from) found.add(index);
    }
    return new Set([...found].filter((index) => read.has(index)));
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

const letteredIn = (drawn: Drawn, { laid: { node }, shown, field }: Piece): Lettered => {
  const [own, above] = [drawn.name(node), drawn.name(drawn.parent(node))];
  return { elements: elementsAt(drawn, node), pseudo: [own, above].find((name) => name.startsWith("::")) ?? "", text: own === "select" ? (field?.texts.join(" ") ?? "") : shown };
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

const rounding = 2;

const isEmpty = ({ width, height }: Box) => width <= 0 || height <= 0;

const withOverhang = ({ x, y, width, height }: Box): Box => {
  const more = overhang * Math.min(width, height);
  return { x: x - more, y: y - more, width: width + 2 * more, height: height + 2 * more };
};

const displaced = new NoPicture({ reason: "place" });

const placesIn = ({ drawn, svgs }: Shown, { page, view }: Around) => {
  const slack = rounding + 1 / view.unit;
  return {
    slack,
    placesOf: (nodes: ReadonlyArray<number>) => Effect.map(page.placesOf(nodes.map((node) => ({ node: drawn.identity(node), isPseudo: drawn.name(node).startsWith("::") }))), (places) => (index: number) => places[index] ?? []),
    ofElement: (node: number, box: Box, places: ReadonlyArray<Box>) => {
      const [first, ...others] = places;
      if (first === undefined) return Effect.fail(displaced);
      const place = spanning(first, others);
      if (svgs[node] !== undefined && svgs[node] !== node) return Effect.succeed([box, place]);
      return isInside(box, [place], slack) && (drawn.name(node).startsWith("::") || isInside(place, [box], slack)) ? Effect.succeed([box, place]) : Effect.fail(displaced);
    },
    ofText: (lines: ReadonlyArray<Box>, places: ReadonlyArray<Box>, isDrawing: boolean) => {
      const drawnLines = lines.filter((line) => !isEmpty(line));
      if (lines.length === 0 && places.length === 0) return Effect.fail(new NoPicture({ reason: "unplaced" }));
      if (places.length === 0) return drawnLines.length === 0 ? Effect.succeed([]) : Effect.fail(displaced);
      if (isDrawing) return Effect.succeed(places);
      return drawnLines.length > 0 && drawnLines.every((line) => isInside(line, places, slack)) ? Effect.succeed([...drawnLines, ...places]) : Effect.fail(displaced);
    },
  };
};

interface Wanted {
  readonly node: number;
  readonly box: Box;
  readonly reason: Reason;
}

const elementsIn = (shown: Shown, pieces: ReadonlyArray<Piece>, { documents, matching, pause }: Around, drawnInPlace: (node: number) => Effect.Effect<void, NoPicture>) =>
  Effect.gen(function* () {
    const { drawn, svgs } = shown;
    const address = documents[0]?.address ?? "";
    const wanted: Array<Wanted> = [];
    const worded = new Set(pieces.flatMap(({ laid, shown: text }) => (text.trim() === "" ? [] : [svgs[laid.node]])));
    const fields = new Map(pieces.map(({ laid, field }) => [laid.node, field]));
    const markers = new Map(drawn.laid.flatMap((laid) => (drawn.name(laid.node) === "::marker" ? [[drawn.parent(laid.node), laid] as const] : [])));
    const openDrawings = new Map(drawn.laid.flatMap((laid) => (svgs[laid.node] === laid.node && !worded.has(laid.node) && isOpen(laid) ? [[laid.node, laid.box] as const] : [])));
    const isDefined = downwards(drawn, false, (above, node) => above || drawn.name(node) === "symbol" || defining.has(drawn.name(node)));
    const filters = new Set(drawn.laid.flatMap((laid) => (effectsOf(laid).includes("filter") ? [laid.node] : [])));
    const isFiltered = downwards(drawn, false, (above, node) => svgs[node] !== undefined && svgs[node] !== node && (above || filters.has(node)));
    for (const laid of drawn.laid) {
      yield* pause;
      if (laid.text !== undefined) continue;
      const { node, box } = laid;
      const name = drawn.name(node);
      if (isDrawnOutside(laid, isPicture(name, drawn.attribute(node, "type")))) return yield* displaced;
      const drawing = openDrawings.get(svgs[node] ?? -1);
      if (drawing !== undefined && isDefined[node] !== true && !isInside(box, [drawing], rounding)) {
        if (isFiltered[node] === true) return yield* new NoPicture({ reason: "filter" });
        wanted.push({ node, box, reason: "picture" });
      }
      if (frames.has(name)) {
        const inner = documents[drawn.inner(node) ?? documents.length]?.address;
        if (inner === undefined || !isSameOrigin(inner, address)) wanted.push({ node, box, reason: "frame" });
      }
      const field = fields.get(node);
      if (field !== undefined && (yield* isSecretField(field, matching))) {
        if (!field.isDotted && field.value !== "") yield* drawnInPlace(node);
        wanted.push({ node, box, reason: field.isPassword ? "password" : "field" });
      }
      const isDrawing = svgs[node] === node && !worded.has(node);
      if (!isSmall(box) && (isPicture(name, drawn.attribute(node, "type")) || isDrawing || hasPicture(laid, name))) wanted.push({ node, box, reason: "picture" });
      if (!isPicturedListItem(laid)) continue;
      const marker = markers.get(node);
      if (marker === undefined) return yield* new NoPicture({ reason: "unplaced" });
      if (!isSmall(marker.box)) wanted.push({ node: marker.node, box: marker.box, reason: "picture" }, { node, box, reason: "picture" });
    }
    return wanted;
  });

const readShown = (shown: Shown, index: number, around: Around, outer?: Named["hidden"]) =>
  Effect.gen(function* () {
    const { view, documents, matching, pause, page } = around;
    const { drawn, frame, effects, svgs } = shown;
    const [areas, matches]: [Array<Area>, Array<string>] = [[], []];
    const holder = documents[0];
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
    const [isCopied, skipped, laidOf] = [copiedIn(shown), skippedIn(drawn), new Map(drawn.laid.map((laid) => [laid.node, laid]))];
    const isDrawnElsewhere = (node: number) => (effects[node]?.size ?? 0) > 0 || isCopied(node);
    const isRead = ({ laid, field }: Piece) => {
      if (isDrawnElsewhere(laid.node)) return true;
      if (frame !== undefined) return isVisible([]);
      const skippedAt = skipped[laid.node];
      return field !== undefined || laid.lines.length > 0 || skippedAt === undefined || isVisible(skippedAt);
    };
    if (yield* holdsCopied(shown, isCopied, matching)) return yield* new NoPicture({ reason: "use" });
    const { names, isBehind } = frame === undefined ? yield* page.names : { names: [], isBehind: true };
    const found = yield* matchedIn(drawn, pieces, isRead, { isFrame: frame !== undefined, isWhole: isBehind }, around);
    const named = yield* namedIn({ drawn, pieces, svgs, names }, page, matching, placesIn(shown, around).slack, pause);
    for (const index of named.found) found.add(index);
    const hidden = outer ?? named.hidden;
    for (const index of yield* piecesHolding(drawn, pieces, hidden, frame !== undefined, pause)) if (pieces.slice(index, index + 1).some(isRead)) found.add(index);
    const matched = [...found].toSorted((one, other) => one - other).flatMap((at) => pieces[at] ?? []).filter(({ field, shown: text }) => field !== undefined || text.trim() !== "");
    for (const { laid } of matched) {
      yield* drawnInPlace(laid.node);
      if (isCopied(laid.node)) return yield* new NoPicture({ reason: "use" });
    }

    if (frame !== undefined) {
      for (const { laid, shown: text } of matched) {
        matches.push(JSON.stringify([index, text, laid.lines, frame.box]));
        yield* cover(laid.node, [], "frame");
      }
      for (const { node, box, reason } of yield* elementsIn(shown, pieces, around, drawnInPlace)) yield* cover(node, [box], reason);
      return { areas, matches, hidden };
    }

    const covered = yield* elementsIn(shown, pieces, around, drawnInPlace);
    const holders = drawn.laid.filter(({ node }) => frames.has(drawn.name(node)));
    const elementsOf = (nodes: ReadonlyArray<number>) => [...new Set(nodes.flatMap((node) => elementsAt(drawn, node)))];
    yield* page.withoutPseudo(elementsOf(matched.map(({ laid }) => laid.node)), elementsOf([...covered, ...holders].map(({ node }) => node)));
    const read = new Set([...matched.map(({ laid }) => laid.node), ...covered.map(({ node }) => node)]);
    yield* page.withinLines(pieces.filter(({ laid }) => read.has(laid.node) && (drawn.name(laid.node) === "select" || matched.some((piece) => piece.laid === laid))).map((piece) => letteredIn(drawn, piece)));
    const { placesOf, ofElement, ofText } = placesIn(shown, around);
    const textNode = ({ laid: { node } }: Piece) => (drawn.name(node) === "::first-letter" ? (pieces[pieces.findIndex(({ laid }) => laid.node === node) + 1]?.laid.node ?? node) : node);
    const placeOf = yield* placesOf(matched.map(textNode));
    const wanted: Array<Wanted> = [];
    for (const [at, piece] of matched.entries()) {
      const { laid, shown: text, field } = piece;
      const svg = svgs[laid.node];
      const boxes = field === undefined ? (yield* ofText(laid.lines, placeOf(at), svg !== undefined)).map(withOverhang) : yield* ofElement(laid.node, laid.box, placeOf(at));
      if (!isVisible(boxes)) continue;
      matches.push(JSON.stringify([index, text, boxes]));
      yield* cover(laid.node, boxes, field === undefined ? "text" : "field");
      const outermost = svg === undefined ? undefined : laidOf.get(svg);
      if (outermost !== undefined) wanted.push({ node: outermost.node, box: outermost.box, reason: "picture" });
    }
    wanted.push(...covered);
    const elementPlace = yield* placesOf(wanted.map(({ node }) => node));
    for (const [at, { node, box, reason }] of wanted.entries()) yield* cover(node, yield* ofElement(node, box, elementPlace(at)), reason);
    const holderPlace = yield* placesOf(holders.map(({ node }) => node));
    for (const [at, { node, box }] of holders.entries()) yield* ofElement(node, box, holderPlace(at));
    return { areas, matches, hidden };
  });

const keyOf = ({ node, reason, x, y, width, height }: Area) => [node, reason, x, y, width, height].join(" ");

const once = (areas: ReadonlyArray<Area>): ReadonlyArray<Area> => [...new Map(areas.map((area) => [keyOf(area), area])).values()];

export const readingOf = ({ metrics, snapshot }: Answers, compared: Compared, page: Page): Effect.Effect<Reading, NoPicture> =>
  Effect.gen(function* () {
    const pause = makePause();
    const view = yield* viewOf(metrics);
    const documents = yield* documentsOf(snapshot, view);
    yield* pause;
    if (documents.some(({ laid }) => laid.some(isGlass))) return yield* new NoPicture({ reason: "backdrop" });
    const matching = yield* makeMatching(compared, pause);
    const [first, ...frames] = shownIn(documents);
    yield* pause;
    if (first === undefined) return yield* failed;
    const around = { view, documents, matching, pause, page };
    const whole = yield* readShown(first, 0, around);
    const read = [whole, ...(yield* Effect.forEach(frames, (shown) => readShown(shown, documents.indexOf(shown.drawn), around, whole.hidden)))];
    return { view, scroll: documents[0]?.scroll ?? [0, 0], matches: new Set(read.flatMap(({ matches }) => matches)), areas: once(read.flatMap(({ areas }) => areas)) };
  }).pipe(Effect.catchDefect(() => Effect.fail(failed)));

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
