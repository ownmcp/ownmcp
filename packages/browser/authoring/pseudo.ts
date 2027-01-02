import { Effect, Schema } from "effect";
import type { Bare, World } from "./binding.ts";
import { failed, NoPicture } from "./no-picture.ts";

interface PageElement {
  readonly clientHeight: number;
  readonly clientWidth: number;
  readonly scrollHeight: number;
  readonly scrollWidth: number;
  readonly assignedSlot: PageElement | null;
  readonly parentElement: PageElement | null;
  readonly getRootNode: () => { readonly host?: PageElement };
  readonly matches: (selector: string) => boolean;
}

type Styled = Readonly<Record<"appearance" | "filter" | "overflowClipMargin" | "overflowX" | "overflowY" | "textShadow" | "webkitBoxReflect" | "webkitTextStrokeWidth", string>>;

declare const CSS: { readonly escape: (name: string) => string; readonly supports: (condition: string) => boolean; readonly highlights: { readonly keys: () => Iterable<string> } };

declare const getComputedStyle: (element: PageElement, pseudo?: string) => Styled;

export type Outlines = () => (element: object, holdsText: boolean) => "filter" | "none" | "reflection" | "shadow" | "stroke";

export function outlinesInPage(this: { readonly bare: Bare }): ReturnType<Outlines> {
  const highlights = Array.from(CSS.highlights.keys(), (name) => `::highlight(${CSS.escape(name)})`);
  const marked = ["::spelling-error", "::grammar-error", "::search-text"].filter((pseudo) => CSS.supports(`selector(${pseudo})`));
  const pseudos = ["::first-line", "::selection", "::target-text", ...marked, ...highlights];
  const hasContent = CSS.supports("selector(::details-content)");
  return (given, holdsText) => {
    const element = given as PageElement;
    for (const pseudo of holdsText ? pseudos : []) {
      const { textShadow, webkitTextStrokeWidth } = getComputedStyle(element, pseudo);
      if (textShadow !== "none") return "shadow";
      if (webkitTextStrokeWidth !== "0px") return "stroke";
    }
    if (!hasContent || !this.bare(element).matches("details")) return "none";
    const { filter, webkitBoxReflect } = getComputedStyle(element, "::details-content");
    return filter !== "none" ? "filter" : webkitBoxReflect !== "none" ? "reflection" : "none";
  };
}

function pseudoInPage(this: { readonly bare: Bare; readonly outlines: Outlines }, count: number, ...elements: ReadonlyArray<PageElement>) {
  const outlineOf = this.outlines();
  const known = new Set<PageElement>();
  for (const [index, first] of elements.entries())
    for (let element: PageElement | undefined = first; element !== undefined && !known.has(element); ) {
      known.add(element);
      const outline = outlineOf(element, index < count);
      if (outline !== "none") return outline;
      const own: PageElement = this.bare(element);
      if (own.matches("select, textarea")) {
        const { appearance, overflowClipMargin, overflowX, overflowY } = getComputedStyle(element);
        const isOpen = [overflowX, overflowY].includes("visible") || ([overflowX, overflowY].includes("clip") && /[1-9]/u.test(overflowClipMargin));
        const isClosed = appearance !== "base-select" && own.matches("select:not([multiple], [size])");
        if (own.matches(":open") && appearance === "base-select") return "place";
        if (isOpen && (!isClosed || own.scrollWidth > own.clientWidth || own.scrollHeight > own.clientHeight)) return "place";
      }
      element = own.assignedSlot ?? own.parentElement ?? own.getRootNode().host;
    }
  return "none";
}

const sideBySide = 64;

export const withoutPseudo = (world: World, texts: ReadonlyArray<number>, others: ReadonlyArray<number>): Effect.Effect<void, NoPicture> =>
  Effect.gen(function* () {
    const elements = [...texts, ...others];
    if (elements.length === 0) return;
    const given = yield* Effect.forEach(elements, (element) => Effect.filterOrFail(world.node(element), (held) => held !== undefined, () => failed), { concurrency: sideBySide });
    const reason = yield* world.ask(pseudoInPage, Schema.Literals(["filter", "none", "place", "reflection", "shadow", "stroke"]), [{ value: texts.length }, ...given]);
    if (reason !== "none") return yield* new NoPicture({ reason });
  }).pipe(Effect.mapError((failure) => (failure._tag === "NoPicture" ? failure : failed)));
