import { Effect, Schema } from "effect";
import type { Reading } from "./areas.ts";
import type { Bare, World } from "./binding.ts";
import { failed, NoPicture } from "./no-picture.ts";

interface PageElement {
  readonly assignedSlot: PageElement | null;
  readonly parentElement: PageElement | null;
  readonly getRootNode: () => { readonly host?: PageElement };
}

declare const CSS: { readonly escape: (name: string) => string; readonly supports: (condition: string) => boolean; readonly highlights: { readonly keys: () => Iterable<string> } };

declare const getComputedStyle: (element: PageElement, pseudo: string) => { readonly textShadow: string; readonly webkitTextStrokeWidth: string };

function pseudoInPage(this: { readonly bare: Bare }, ...elements: ReadonlyArray<PageElement>) {
  const highlights = Array.from(CSS.highlights.keys(), (name) => `::highlight(${CSS.escape(name)})`);
  const marked = ["::spelling-error", "::grammar-error", "::search-text"].filter((pseudo) => CSS.supports(`selector(${pseudo})`));
  const pseudos = ["::first-line", "::selection", "::target-text", ...marked, ...highlights];
  const known = new Set<PageElement>();
  for (const first of elements)
    for (let element: PageElement | undefined = first; element !== undefined && !known.has(element); ) {
      known.add(element);
      for (const pseudo of pseudos) {
        const { textShadow, webkitTextStrokeWidth } = getComputedStyle(element, pseudo);
        if (textShadow !== "none") return "shadow";
        if (webkitTextStrokeWidth !== "0px") return "stroke";
      }
      const own: PageElement = this.bare(element);
      element = own.assignedSlot ?? own.parentElement ?? own.getRootNode().host;
    }
  return "none";
}

const sideBySide = 8;

export const withoutPseudo = (world: World, { elements }: Pick<Reading, "elements">): Effect.Effect<void, NoPicture> =>
  Effect.gen(function* () {
    if (elements.length === 0) return;
    const given = yield* Effect.forEach(elements, (element) => Effect.filterOrFail(world.node(element), (held) => held !== undefined, () => failed), { concurrency: sideBySide });
    const reason = yield* world.ask(pseudoInPage, Schema.Literals(["none", "shadow", "stroke"]), given);
    if (reason !== "none") return yield* new NoPicture({ reason });
  }).pipe(Effect.mapError((failure) => (failure._tag === "NoPicture" ? failure : failed)));
