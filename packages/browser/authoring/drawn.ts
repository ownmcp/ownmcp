import { Effect, Schema } from "effect";
import { failed, type NoPicture } from "./no-picture.ts";
import type { Box, View } from "./view.ts";

const styles = [
  "display",
  "visibility",
  "text-shadow",
  "-webkit-text-stroke-width",
  "filter",
  "-webkit-box-reflect",
  "backdrop-filter",
  "background-image",
  "background-size",
  "background-repeat",
  "border-image-source",
  "mask-image",
  "-webkit-mask-box-image-source",
  "list-style-image",
  "content",
  "initial-letter",
  "content-visibility",
  "overflow-x",
  "overflow-y",
  "overflow-clip-margin",
  "object-fit",
  "object-position",
  "object-view-box",
  "border-image-outset",
] as const;

export type Style = (typeof styles)[number];

export const snapshotAsked = { computedStyles: styles, includePaintOrder: false, includeDOMRects: false } as const;

const Numbers = Schema.Array(Schema.Number);

const Lists = Schema.Array(Numbers);

const Rare = Schema.optionalKey(Schema.Struct({ index: Numbers, value: Numbers }));

const Document = Schema.Struct({
  documentURL: Schema.Number,
  scrollOffsetX: Schema.optionalKey(Schema.Number),
  scrollOffsetY: Schema.optionalKey(Schema.Number),
  nodes: Schema.Struct({ parentIndex: Numbers, nodeName: Numbers, nodeValue: Numbers, backendNodeId: Numbers, attributes: Lists, shadowRootType: Rare, textValue: Rare, inputValue: Rare, contentDocumentIndex: Rare }),
  layout: Schema.Struct({ nodeIndex: Numbers, styles: Lists, bounds: Lists, text: Numbers }),
  textBoxes: Schema.Struct({ layoutIndex: Numbers, bounds: Lists }),
});

const Snapshot = Schema.decodeUnknownEffect(Schema.Struct({ documents: Schema.Array(Document), strings: Schema.Array(Schema.String) }));

export interface Laid {
  readonly node: number;
  readonly box: Box;
  readonly text: string | undefined;
  readonly lines: ReadonlyArray<Box>;
  readonly style: (name: Style) => string;
}

export interface Drawn {
  readonly address: string;
  readonly scroll: readonly [x: number, y: number];
  readonly names: ReadonlyArray<string>;
  readonly laid: ReadonlyArray<Laid>;
  readonly parent: (node: number) => number;
  readonly name: (node: number) => string;
  readonly written: (node: number) => string;
  readonly identity: (node: number) => number;
  readonly attribute: (node: number, name: string) => string | undefined;
  readonly value: (node: number) => string | undefined;
  readonly inner: (node: number) => number | undefined;
  readonly root: (node: number) => string;
}

const isWhole = ({ nodes, layout, textBoxes }: typeof Document.Type, index: number) =>
  nodes.parentIndex.every((parent, node) => parent < node) &&
  (nodes.contentDocumentIndex?.value.every((inner) => inner > index) ?? true) &&
  [nodes.nodeName, nodes.nodeValue, nodes.backendNodeId, nodes.attributes].every(({ length }) => length === nodes.parentIndex.length) &&
  [layout.styles, layout.bounds, layout.text].every(({ length }) => length === layout.nodeIndex.length) &&
  textBoxes.bounds.length === textBoxes.layoutIndex.length &&
  [...layout.bounds, ...textBoxes.bounds].every(({ length }) => length === 4);

const none: { readonly index: ReadonlyArray<number>; readonly value: ReadonlyArray<number> } = { index: [], value: [] };

export const documentsOf = (snapshot: unknown, view: View): Effect.Effect<ReadonlyArray<Drawn>, NoPicture> =>
  Effect.gen(function* () {
    const { documents, strings } = yield* Effect.mapError(Snapshot(snapshot), () => failed);
    if (documents.length === 0 || !documents.every(isWhole)) return yield* failed;
    yield* Effect.yieldNow;
    const said = (index: number | undefined) => strings[index ?? -1] ?? "";
    return documents.map(({ documentURL, scrollOffsetX = 0, scrollOffsetY = 0, nodes, layout, textBoxes }): Drawn => {
      const boxOf = ([x = NaN, y = NaN, width = NaN, height = NaN]: ReadonlyArray<number>): Box => ({ x: (x - scrollOffsetX) / view.unit - view.left, y: (y - scrollOffsetY) / view.unit - view.top, width: width / view.unit, height: height / view.unit });
      const lines = Map.groupBy(textBoxes.layoutIndex.map((at, index) => ({ at, box: boxOf(textBoxes.bounds[index] ?? []) })), ({ at }) => at);
      const rare = ({ index, value } = none) => new Map(index.map((node, at) => [node, value[at] ?? -1]));
      const [inputs, areas, inners, roots] = [rare(nodes.inputValue), rare(nodes.textValue), rare(nodes.contentDocumentIndex), rare(nodes.shadowRootType)];
      const names = nodes.nodeName.map((name) => said(name).toLowerCase().replace(/^[^:]+:/u, ""));
      return {
        address: said(documentURL),
        scroll: [scrollOffsetX, scrollOffsetY],
        names,
        laid: layout.nodeIndex.map((node, at) => ({
          node,
          box: boxOf(layout.bounds[at] ?? []),
          text: (layout.text[at] ?? -1) < 0 ? undefined : said(layout.text[at]),
          lines: lines.get(at)?.map(({ box }) => box) ?? [],
          style: (name) => said(layout.styles[at]?.[styles.indexOf(name)]),
        })),
        parent: (node) => nodes.parentIndex[node] ?? -1,
        name: (node) => names[node] ?? "",
        written: (node) => said(nodes.nodeValue[node]),
        identity: (node) => nodes.backendNodeId[node] ?? -1,
        attribute: (node, name) => {
          const listed = nodes.attributes[node] ?? [];
          const at = listed.findIndex((index, place) => place % 2 === 0 && said(index).toLowerCase() === name);
          return at < 0 ? undefined : said(listed[at + 1]);
        },
        value: (node) => (inputs.has(node) || areas.has(node) ? said(inputs.get(node) ?? areas.get(node)) : undefined),
        inner: (node) => inners.get(node),
        root: (node) => said(roots.get(node)),
      };
    });
  });
