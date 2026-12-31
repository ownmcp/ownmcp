import { Effect, Schema, type Scope } from "effect";
import { type Bare, type Bound, worldOf } from "./binding.ts";
import { type Lettered, withinLines } from "./lines.ts";
import { failed, NoPicture } from "./no-picture.ts";
import type { Matching } from "./matching.ts";
import { type Outlines, withoutPseudo } from "./pseudo.ts";
import { areClear, structureLimits, walkOf, type WalkLimits, watched } from "./snapshot.ts";
import type { Box } from "./view.ts";

export interface Asked {
  readonly node: number;
  readonly isPseudo: boolean;
}

export interface Text {
  readonly node: number;
  readonly text: string;
}

export interface Page {
  readonly watch: object;
  readonly drawnAmong: (texts: ReadonlySet<string>) => Effect.Effect<ReadonlyArray<string>, NoPicture>;
  readonly areClear: (texts: ReadonlyArray<Text>, isChanged: Matching["isMatch"]) => Effect.Effect<ReadonlyArray<boolean>, NoPicture>;
  readonly placesOf: (nodes: ReadonlyArray<Asked>) => Effect.Effect<ReadonlyArray<ReadonlyArray<Box>>, NoPicture>;
  readonly withoutPseudo: (texts: ReadonlyArray<number>, others: ReadonlyArray<number>) => Effect.Effect<void, NoPicture>;
  readonly withinLines: (texts: ReadonlyArray<Lettered>) => Effect.Effect<void, NoPicture>;
}

const limits: WalkLimits = { elements: 200_000, characters: structureLimits.characters, read: 1_048_576 };

const longestHold = 100;

const mostParts = 20;

const [watchedFor, firstFrameWithin] = [60_000, 1000];

const Boxes = Schema.Array(Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number }));

const Drawn = Schema.Struct({ texts: Schema.Array(Schema.String), isDone: Schema.Boolean });

const Quads = Schema.decodeUnknownEffect(Schema.Struct({ quads: Schema.Array(Schema.Array(Schema.Number)) }));

interface PageNode {
  readonly nodeType: number;
  readonly data?: string;
  readonly parentElement: PageNode | null;
  readonly shadowRoot: PageNode | null;
  readonly assignedSlot: PageNode | null;
  readonly getRootNode: () => { readonly host?: PageNode };
  readonly childNodes: Iterable<PageNode>;
  readonly closest: (selector: string) => PageNode | null;
  readonly getBoundingClientRect: () => Box;
  readonly checkVisibility: (options: { readonly contentVisibilityAuto: boolean }) => boolean;
  readonly getScreenCTM?: () => Readonly<Record<"a" | "b" | "c" | "d", number>> | null;
}

interface InPage {
  readonly bare: Bare;
  boxesOf: (node: PageNode) => ReadonlyArray<Box>;
  readonly outlines: Outlines;
  search: { readonly asked: ReadonlySet<string>; readonly open: Array<PageNode>; readonly outlined: Map<PageNode, boolean> };
}

declare const performance: { readonly now: () => number };
declare const document: { readonly documentElement: PageNode | null };
declare const visualViewport: Readonly<Record<"offsetLeft" | "offsetTop" | "width" | "height", number>>;
declare const getComputedStyle: (node: PageNode) => Readonly<Record<"display" | "stroke" | "strokeWidth", string>>;
declare const Range: new () => { readonly selectNodeContents: (node: PageNode) => void; readonly getClientRects: () => Iterable<Box> };

function drawnInPage(this: InPage, within: number, texts: ReadonlyArray<string> | undefined): typeof Drawn.Type {
  const until = performance.now() + within;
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
  const { width: across, height: down } = visualViewport;
  const isNear = ({ x, y, width, height }: Box) => x < across && y < down && x + width > 0 && y + height > 0;
  const isLaid = (text: PageNode) => {
    let above = text.parentElement;
    const isSeen = (element: PageNode) => this.bare(element).checkVisibility({ contentVisibilityAuto: true });
    while (above !== null && !isSeen(above) && getComputedStyle(above).display === "contents") above = this.bare(above).parentElement;
    return above === null || isSeen(above);
  };
  const around = (node: PageNode) => {
    const own = node.nodeType === 1 ? this.bare(node) : node;
    return own.assignedSlot ?? own.parentElement ?? own.getRootNode().host;
  };
  if (texts !== undefined) this.search = { asked: new Set(texts), open: document.documentElement === null || texts.length === 0 ? [] : [document.documentElement], outlined: new Map() };
  const { asked, open, outlined } = this.search;
  const outlineOf = this.outlines();
  const isOutlined = (node: PageNode): boolean => {
    const element = around(node);
    if (element === undefined) return false;
    const before = outlined.get(element);
    if (before !== undefined) return before;
    const is = outlineOf(element, true) !== "none" || isOutlined(element);
    outlined.set(element, is);
    return is;
  };
  const drawn = new Set<string>();
  while (performance.now() < until) {
    const node = open.pop();
    if (node === undefined) break;
    const { nodeType, data = "" } = node;
    if (nodeType === 3 && asked.has(data) && !drawn.has(data) && isLaid(node) && (this.boxesOf(node).some(isNear) || isOutlined(node))) drawn.add(data);
    if (nodeType !== 1 && nodeType !== 11) continue;
    const { childNodes, shadowRoot } = nodeType === 1 ? this.bare(node) : node;
    open.push(...childNodes, ...(shadowRoot == null ? [] : [shadowRoot]));
  }
  return { texts: [...drawn], isDone: open.length === 0 };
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

const asked = <A, E, R>(question: Effect.Effect<A, E, R>) => Effect.mapError(question, () => failed);

const inParts = <A extends { readonly isDone: boolean }, E>(ask: (isFirst: boolean) => Effect.Effect<A, E>, take: (part: A) => Effect.Effect<void, NoPicture>) =>
  Effect.gen(function* () {
    for (let part = 0; part < mostParts; part += 1) {
      const answer = yield* asked(ask(part === 0));
      yield* take(answer);
      if (answer.isDone) return;
    }
    return yield* new NoPicture({ reason: "size" });
  });

export const pageOf = (bound: Bound): Effect.Effect<Page, NoPicture, Scope.Scope> =>
  Effect.map(asked(Effect.tap(worldOf(bound), (world) => watched(world, watchedFor, firstFrameWithin))), (world) => {
    const held = (nodes: ReadonlyArray<number>) => Effect.forEach(nodes, (node) => Effect.filterOrFail(world.node(node), (one) => one !== undefined, () => failed), { concurrency: sideBySide });
    const placesOfNodes = (nodes: ReadonlyArray<number>) => (nodes.length === 0 ? Effect.succeed([]) : Effect.flatMap(held(nodes), (given) => world.ask(placesInPage, Schema.Array(Boxes), given)));
    const placeOfPseudo = (backendNodeId: number) => Effect.map(Effect.flatMap(bound.call("DOM.getContentQuads", { backendNodeId }), Quads), ({ quads }) => quads.map(boxOf));
    return {
      watch: {},
      drawnAmong: (texts) =>
        Effect.gen(function* () {
          const drawn = new Set<string>();
          yield* inParts(
            (isFirst) => walkOf(world, limits, longestHold, isFirst),
            ({ cut, isChanging }) => (isChanging ? Effect.fail(new NoPicture({ reason: "transition" })) : cut ? Effect.fail(new NoPicture({ reason: "size" })) : Effect.void),
          );
          yield* inParts(
            (isFirst) => world.ask(drawnInPage, Drawn, [{ value: longestHold }, ...(isFirst ? [{ value: [...texts] }] : [])]),
            (part) => Effect.sync(() => part.texts.forEach((text) => drawn.add(text))),
          );
          return [...drawn];
        }),
      areClear: (texts, isChanged) => Effect.flatMap(asked(held(texts.map(({ node }) => node))), (given) => Effect.mapError(areClear(world, given.map(({ objectId }, at) => ({ objectId, text: texts[at]?.text ?? "" })), isChanged), (failure) => (failure._tag === "NoPicture" ? failure : failed))),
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
