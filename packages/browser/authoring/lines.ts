import { Effect, Schema } from "effect";
import type { Bare, World } from "./binding.ts";
import { failed, NoPicture } from "./no-picture.ts";

export interface Lettered {
  readonly elements: ReadonlyArray<number>;
  readonly pseudo: string;
  readonly text: string;
}

export const overhang = 0.1;

type Styled = Readonly<Record<"fontFamily" | "fontSize" | "fontStyle" | "fontVariantCaps" | "fontWeight" | "letterSpacing" | "textEmphasisStyle" | "wordSpacing", string>>;

interface PageElement {
  readonly assignedSlot: PageElement | null;
  readonly parentElement: PageElement | null;
  readonly getRootNode: () => { readonly host?: PageElement };
}

type Measured = Readonly<Record<`${"actual" | "font"}BoundingBox${"Ascent" | "Descent"}` | "actualBoundingBoxLeft" | "actualBoundingBoxRight" | "width", number>>;

declare const getComputedStyle: (element: PageElement, pseudo?: string) => Styled;

declare const OffscreenCanvas: new (width: number, height: number) => { readonly getContext: (kind: "2d") => { font: string; fontVariantCaps: string; letterSpacing: string; readonly measureText: (text: string) => Measured } };

function lettersInPage(this: { readonly bare: Bare }, most: number, texts: ReadonlyArray<Pick<Lettered, "pseudo" | "text"> & { readonly count: number }>, ...elements: ReadonlyArray<PageElement>): boolean {
  const canvas = new OffscreenCanvas(1, 1).getContext("2d");
  const unset = "1px serif";
  const fontOf = ({ fontStyle, fontWeight, fontSize, fontFamily, fontVariantCaps, letterSpacing }: Styled) => ({ font: [fontStyle, fontWeight, fontSize, fontFamily].join(" "), fontVariantCaps, letterSpacing: letterSpacing === "normal" ? "0px" : letterSpacing });
  const isOutside = (style: Styled, text: string) => {
    const [font, between] = [fontOf(style), Number(style.wordSpacing.replace(/px$/u, ""))];
    if (style.textEmphasisStyle !== "none" || !font.letterSpacing.endsWith("px")) return true;
    canvas.font = unset;
    Object.assign(canvas, font);
    if (canvas.font === unset) return true;
    return text.split(/\s+/u).some((word) => {
      if (word === "") return false;
      const { actualBoundingBoxAscent, actualBoundingBoxDescent, actualBoundingBoxLeft, actualBoundingBoxRight, fontBoundingBoxAscent, fontBoundingBoxDescent, width } = canvas.measureText(word);
      const past = Math.max(actualBoundingBoxAscent - fontBoundingBoxAscent, actualBoundingBoxDescent - fontBoundingBoxDescent, actualBoundingBoxLeft, actualBoundingBoxRight - width);
      return !(Math.max(past, -between) <= most * Math.min(width, fontBoundingBoxAscent + fontBoundingBoxDescent));
    });
  };
  const above = new Map<PageElement, ReadonlyArray<Styled>>();
  const firstLinesOf = (element: PageElement): ReadonlyArray<Styled> => {
    const known = above.get(element);
    if (known !== undefined) return known;
    const own: PageElement = this.bare(element);
    const outer = own.assignedSlot ?? own.parentElement ?? own.getRootNode().host;
    const line = getComputedStyle(element, "::first-line");
    const drawnBy = (style: Styled) => JSON.stringify([fontOf(style), style.textEmphasisStyle, style.wordSpacing]);
    const isOwn = drawnBy(line) !== drawnBy(getComputedStyle(element));
    const all = [...(outer === undefined ? [] : firstLinesOf(outer)), ...(isOwn ? [line] : [])];
    above.set(element, all);
    return all;
  };
  let at = 0;
  return texts.some(({ pseudo, text, count }) => {
    const around = elements.slice(at, at + count);
    at += count;
    const own = around.slice(0, 1).map((element) => (pseudo === "" ? getComputedStyle(element) : getComputedStyle(element, pseudo)));
    return own.length === 0 || [...own, ...around.flatMap(firstLinesOf)].some((style) => isOutside(style, text));
  });
}

const sideBySide = 64;

const outside = new NoPicture({ reason: "place" });

export const withinLines = (world: World, texts: ReadonlyArray<Lettered>): Effect.Effect<void, NoPicture> =>
  Effect.gen(function* () {
    if (texts.length === 0) return;
    const given = yield* Effect.forEach(texts.flatMap(({ elements }) => elements), (element) => Effect.filterOrFail(world.node(element), (held) => held !== undefined, () => failed), { concurrency: sideBySide });
    const isOutside = yield* world.ask(lettersInPage, Schema.Boolean, [{ value: overhang }, { value: texts.map(({ elements, pseudo, text }) => ({ pseudo, text, count: elements.length })) }, ...given]);
    if (isOutside) return yield* outside;
  }).pipe(Effect.mapError((failure) => (failure._tag === "NoPicture" ? failure : failed)));
