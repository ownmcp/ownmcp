import { Effect, Schema } from "effect";
import { type Bare, type Bound, worldOf } from "./binding.ts";
import { type Lettered, withinLines } from "./letters.ts";
import { failed, NoPicture } from "./no-picture.ts";
import { withoutPseudo } from "./pseudo.ts";
import type { Box } from "./view.ts";

export interface PageText {
  readonly data: string;
  readonly boxes: ReadonlyArray<Box>;
}

export interface PageName {
  readonly texts: ReadonlyArray<PageText>;
  readonly undrawn: ReadonlyArray<string>;
}

export interface AskedName {
  readonly index: number;
  readonly hidden: string;
}

export interface Asked {
  readonly node: number;
  readonly isPseudo: boolean;
}

export interface Page {
  readonly names: Effect.Effect<{ readonly names: ReadonlyArray<string>; readonly isBehind: boolean }, NoPicture>;
  readonly textsOf: (names: ReadonlyArray<AskedName>) => Effect.Effect<ReadonlyArray<PageName>, NoPicture>;
  readonly placesOf: (nodes: ReadonlyArray<Asked>) => Effect.Effect<ReadonlyArray<ReadonlyArray<Box>>, NoPicture>;
  readonly withoutPseudo: (texts: ReadonlyArray<number>, others: ReadonlyArray<number>) => Effect.Effect<void, NoPicture>;
  readonly withinLines: (texts: ReadonlyArray<Lettered>) => Effect.Effect<void, NoPicture>;
}

const mostNamed = 1_048_576;

const Boxes = Schema.Array(Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number }));

const Names = Schema.Struct({ names: Schema.Array(Schema.String), isCut: Schema.Boolean, isBehind: Schema.Boolean });

const Quads = Schema.decodeUnknownEffect(Schema.Struct({ quads: Schema.Array(Schema.Array(Schema.Number)) }));

const Texts = Schema.Array(Schema.Struct({ texts: Schema.Array(Schema.Struct({ data: Schema.String, boxes: Boxes })), undrawn: Schema.Array(Schema.String) }));

interface PageNode {
  readonly nodeType: number;
  readonly data?: string;
  readonly localName: string;
  readonly label?: string;
  readonly value?: string;
  readonly options?: Iterable<PageNode>;
  readonly labels?: Iterable<PageNode> | null;
  readonly parentElement: PageNode | null;
  readonly shadowRoot: { readonly childNodes: Iterable<PageNode> } | null;
  readonly childNodes: Iterable<PageNode>;
  readonly assignedNodes?: (options: object) => ReadonlyArray<PageNode>;
  readonly isContentEditable?: boolean;
  readonly matches: (selector: string) => boolean;
  readonly closest: (selector: string) => PageNode | null;
  readonly getAttribute: (name: string) => string | null;
  readonly getRootNode: () => { readonly getElementById?: (id: string) => PageNode | null; readonly host?: PageNode };
  readonly getBoundingClientRect: () => Box;
  readonly getScreenCTM?: () => Readonly<Record<"a" | "b" | "c" | "d", number>> | null;
}

interface InPage {
  readonly bare: Bare;
  readonly role: (node: PageNode) => string | null;
  readonly name: (node: PageNode) => string | null;
  walked: ReadonlyArray<readonly [name: string, nodes: ReadonlyArray<PageNode>]>;
  boxesOf: (node: PageNode) => ReadonlyArray<Box>;
}

declare const document: { readonly body: PageNode | null; readonly querySelector: (selector: string) => object | null };
declare const visualViewport: { readonly offsetLeft: number; readonly offsetTop: number };
declare const getComputedStyle: (node: PageNode, pseudo?: string) => Readonly<Record<"content" | "display" | "visibility" | "contentVisibility" | "stroke" | "strokeWidth", string>>;
declare const Range: new () => { readonly selectNodeContents: (node: PageNode) => void; readonly getClientRects: () => Iterable<Box> };

function namesInPage(this: InPage, most: number): typeof Names.Type {
  this.boxesOf = (node) => {
    const seen = ({ x, y, width, height }: Box, more = 0): Box => ({ x: x - visualViewport.offsetLeft - more, y: y - visualViewport.offsetTop - more, width: width + 2 * more, height: height + 2 * more });
    if (node.nodeType !== 3) return [seen(this.bare(node).getBoundingClientRect())];
    const drawing = node.parentElement === null ? null : this.bare(node.parentElement).closest("text");
    if (drawing?.getScreenCTM === undefined) {
      const range = new Range();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects(), (box) => seen(box)).filter(({ width, height }) => width > 0 && height > 0);
    }
    const [{ stroke, strokeWidth }, { a, b, c, d }] = [getComputedStyle(node.parentElement ?? drawing), drawing.getScreenCTM() ?? { a: 1, b: 0, c: 0, d: 1 }];
    const more = stroke === "none" ? 0 : (Number.parseFloat(strokeWidth) || 0) * Math.max(Math.hypot(a, b), Math.hypot(c, d));
    return [seen(drawing.getBoundingClientRect(), more)].filter(({ width, height }) => width > 0 && height > 0);
  };
  const byName = new Map<string, Array<PageNode>>();
  const silent = new Set(["", "none", "generic"]);
  let left = most;
  const open = document.body === null ? [] : [document.body];
  for (let node = open.pop(); node !== undefined && left >= 0; node = open.pop()) {
    if (node.nodeType !== 1) continue;
    const element = this.bare(node);
    const { localName } = element;
    const { display, visibility, contentVisibility } = getComputedStyle(node);
    if (localName !== "option" && display === "none") continue;
    const role = this.role(node) ?? (localName === "option" ? "option" : null);
    if ((localName === "option" || visibility === "visible") && role !== null && !silent.has(role)) {
      const name = (this.name(node) ?? element.label ?? "").replace(/\s+/gu, " ").trim();
      left -= name.length;
      const named = byName.get(name) ?? [];
      byName.set(name, named);
      named.push(node);
    }
    if (contentVisibility === "hidden" || element.isContentEditable === true || element.matches("input, textarea, video, audio")) continue;
    const slotted = localName === "slot" ? (element.assignedNodes?.({ flatten: true }) ?? []) : [];
    const all = [...(slotted.length > 0 ? slotted : (element.shadowRoot ?? element).childNodes)];
    open.push(...(element.matches("details:not([open])") ? all.filter(({ localName: of }) => of === "summary").slice(0, 1) : all).reverse());
  }
  byName.delete("");
  this.walked = [...byName];
  return { names: [...byName.keys()], isCut: left < 0, isBehind: document.querySelector("dialog:modal") !== null };
}

function textsInPage(this: InPage, names: ReadonlyArray<AskedName>): typeof Texts.Type {
  const spaced = (text: string | null) => (text ?? "").replace(/\s+/gu, " ").trim();
  const compact = (text: string) => text.replace(/[\s\p{Default_Ignorable_Code_Point}]+/gu, "").toLowerCase();
  const lettersOf = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  const shares = (text: string, hidden: string) => text !== "" && (hidden.includes(text) || Array.from({ length: Math.max(0, text.length - 2) }, (_, at) => text.slice(at, at + 3)).some((part) => hidden.includes(part)));
  const typedIn = (element: PageNode) => {
    if (element.matches("optgroup")) return [element.getAttribute("label") ?? ""];
    return element.matches("input, textarea, select") ? [element.value ?? "", element.getAttribute("placeholder") ?? "", ...Array.from(element.options ?? [], ({ label = "" }) => label)] : [];
  };
  const isGenerated = (node: PageNode, hidden: string) =>
    ["::before", "::after", "::marker"].some((pseudo) =>
      Array.from(getComputedStyle(node, pseudo).content.matchAll(/"((?:[^"\\]|\\.)*)"/gsu), ([, text = ""]) => lettersOf(text.replace(/\\(.)/gsu, "$1"))).some((text) => shares(text, hidden)),
    );
  return names.map(({ index, hidden: written }) => {
    const [name, nodes] = this.walked[index] ?? ["", []];
    const hidden = lettersOf(written);
    const isMore = (text: string) => !compact(name).includes(compact(text)) && shares(lettersOf(text), hidden);
    let isDrawn = nodes.some((node) => {
      let above: PageNode | undefined = node;
      while (above !== undefined && !isGenerated(above, hidden)) {
        const inner: PageNode = this.bare(above);
        above = inner.parentElement ?? inner.getRootNode().host;
      }
      return above !== undefined;
    });
    const labels: Array<string> = [];
    const texts: Array<PageText> = [];
    const known = new Set<PageNode>();
    const open = [...nodes];
    for (let node = open.pop(); node !== undefined; node = open.pop()) {
      if (known.has(node)) continue;
      known.add(node);
      const { nodeType, data = "" } = node;
      if (nodeType === 3 && data.trim() !== "") {
        const boxes = this.boxesOf(node);
        texts.push({ data, boxes });
        isDrawn ||= boxes.length > 0 && isMore(data);
      }
      if (nodeType !== 1) continue;
      const element = this.bare(node);
      isDrawn ||= isGenerated(node, hidden) || typedIn(element).some(isMore);
      const label = [element.getAttribute("aria-label"), element.getAttribute("title")].map(spaced).find((one) => one !== "") ?? "";
      if (label !== spaced(element.getAttribute("alt"))) labels.push(label);
      const root = element.getRootNode();
      const ids = ["aria-labelledby", "aria-owns"].flatMap((list) => element.getAttribute(list)?.split(/\s+/u) ?? []);
      const slotted = element.localName === "slot" ? (element.assignedNodes?.({ flatten: true }) ?? []) : [];
      open.push(...(slotted.length > 0 ? slotted : (element.shadowRoot ?? element).childNodes), ...(element.labels ?? []), ...ids.flatMap((id) => (id === "" ? [] : (root.getElementById?.(id) ?? []))));
    }
    return { texts, undrawn: isDrawn ? [] : labels };
  });
}

function placesInPage(this: InPage, ...nodes: ReadonlyArray<PageNode>): ReadonlyArray<typeof Boxes.Type> {
  return nodes.map((node) => this.boxesOf(node));
}

const sideBySide = 64;

const boxOf = (quad: ReadonlyArray<number>): Box => {
  const [across, down] = [quad.filter((_, at) => at % 2 === 0), quad.filter((_, at) => at % 2 === 1)];
  const [x, y] = [Math.min(...across), Math.min(...down)];
  return { x, y, width: Math.max(...across) - x, height: Math.max(...down) - y };
};

const asked = <A, E>(question: Effect.Effect<A, E>) => Effect.mapError(question, () => failed);

export const pageOf = (bound: Bound): Effect.Effect<Page, NoPicture> =>
  Effect.map(asked(worldOf(bound)), (world) => {
    const placesOfNodes = (nodes: ReadonlyArray<number>) =>
      Effect.gen(function* () {
        if (nodes.length === 0) return [];
        const given = yield* Effect.forEach(nodes, (node) => Effect.filterOrFail(world.node(node), (held) => held !== undefined, () => failed), { concurrency: sideBySide });
        return yield* world.ask(placesInPage, Schema.Array(Boxes), given);
      });
    const placeOfPseudo = (backendNodeId: number) => Effect.map(Effect.flatMap(bound.call("DOM.getContentQuads", { backendNodeId }), Quads), ({ quads }) => quads.map(boxOf));
    return {
      names: Effect.gen(function* () {
        yield* asked(world.named);
        const { names, isCut, isBehind } = yield* asked(world.ask(namesInPage, Names, [{ value: mostNamed }]));
        return isCut ? yield* new NoPicture({ reason: "size" }) : { names, isBehind };
      }),
      textsOf: (names) => (names.length === 0 ? Effect.succeed([]) : asked(world.ask(textsInPage, Texts, [{ value: names }]))),
      placesOf: (nodes) =>
        asked(
          Effect.gen(function* () {
            const [own, pseudo] = [nodes.filter(({ isPseudo }) => !isPseudo), nodes.filter(({ isPseudo }) => isPseudo)];
            const places = [...(yield* placesOfNodes(own.map(({ node }) => node))), ...(yield* Effect.forEach(pseudo, ({ node }) => placeOfPseudo(node), { concurrency: sideBySide }))];
            const byNode = new Map([...own, ...pseudo].map(({ node }, at) => [node, places[at] ?? []]));
            return nodes.map(({ node }) => byNode.get(node) ?? []);
          }),
        ),
      withoutPseudo: (texts, others) => withoutPseudo(world, texts, others),
      withinLines: (texts) => withinLines(world, texts),
    };
  });
