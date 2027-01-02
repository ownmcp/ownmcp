import type { RedactedJson } from "@ownmcp.dev/core/redact";
import { Effect, Schema } from "effect";
import type { Bare, World } from "./binding.ts";
import type { Redacted } from "./snapshot.ts";

export const copyLimits = { bytes: 2 * 1024 * 1024, text: 65_536, nodes: 20_000 } as const;

const Style = Schema.Struct({ display: Schema.String, visibility: Schema.String, textTransform: Schema.String, whiteSpace: Schema.String });

const shape = { depth: Schema.Number, tag: Schema.String, style: Schema.Number, width: Schema.Number, height: Schema.Number, without: Schema.optionalKey(Schema.Literals(["entered", "code"])) };

const Text = Schema.Struct({ depth: Schema.Number, text: Schema.NullOr(Schema.String) });

const Read = Schema.Struct({
  styles: Schema.Array(Style),
  nodes: Schema.Array(Schema.Union([Text, Schema.Struct({ ...shape, attributes: Schema.Array(Schema.Tuple([Schema.String, Schema.NullOr(Schema.String)])) })])),
  cut: Schema.Boolean,
});

type CopiedElement = Omit<Extract<(typeof Read.Type)["nodes"][number], { readonly tag: string }>, "attributes"> & { readonly attributes: Readonly<Record<string, string>> };

export type PageCopy = {
  readonly styles: ReadonlyArray<typeof Style.Type>;
  readonly nodes: ReadonlyArray<CopiedElement | { readonly depth: number; readonly text: string }>;
  readonly cut: boolean;
};

interface PageNode {
  readonly nodeType: number;
  readonly data?: string;
  readonly localName: string;
  readonly attributes: Iterable<{ readonly name: string; readonly value: string }>;
  readonly shadowRoot: PageNode | null;
  readonly childNodes: Iterable<PageNode>;
  readonly isContentEditable?: boolean;
  readonly matches: (selector: string) => boolean;
  readonly getBoundingClientRect: () => { readonly width: number; readonly height: number };
}

declare const document: { readonly documentElement: PageNode | null };
declare const getComputedStyle: (node: PageNode) => typeof Style.Type;

function copyInPage(this: { readonly bare: Bare }, limits: typeof copyLimits): string {
  const codes = new Set(["script", "style", "noscript", "template"]);
  const drawing = new Set(["src", "srcset", "href", "xlink:href", "poster", "data", "d", "points", "values", "style"]);
  const styles = new Map<string, typeof Style.Type & { readonly at: number }>();
  const nodes: Array<(typeof Read.Type)["nodes"][number]> = [];
  let [left, cut]: [number, boolean] = [limits.bytes, false];
  const kept = (text: string) => {
    if (text.length <= limits.text) return text;
    cut = true;
    return null;
  };
  const show = (node: (typeof Read.Type)["nodes"][number], length: number) => {
    left -= length;
    if (left >= 0 && nodes.length < limits.nodes) return nodes.push(node) > 0;
    cut = true;
    return false;
  };
  const inside = (parent: PageNode, depth: number, isCollapsed: boolean) => {
    const found: Array<{ readonly depth: number; readonly node: PageNode } | { readonly depth: number; text: string; readonly isCollapsed: boolean }> = [];
    for (const node of parent.childNodes) {
      const { nodeType, data = "" } = node;
      const last = found.at(-1);
      if (nodeType === 1) found.push({ depth, node });
      if (nodeType !== 3 || data === "") continue;
      if (last !== undefined && "text" in last) last.text += data;
      else found.push({ depth, text: data, isCollapsed });
    }
    return found.reverse();
  };
  const open: ReturnType<typeof inside> = document.documentElement === null ? [] : [{ depth: 0, node: document.documentElement }];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const { depth } = next;
    if ("text" in next) {
      const text = kept(next.isCollapsed ? next.text.replace(/[ \t\n\r\f]+/gu, " ") : next.text);
      if (show({ depth, text }, (text?.length ?? 0) + 20)) continue;
      break;
    }
    const element = this.bare(next.node);
    const { display, visibility, textTransform, whiteSpace } = getComputedStyle(next.node);
    const key = `${display},${visibility},${textTransform},${whiteSpace}`;
    const style = styles.get(key) ?? { at: styles.size, display, visibility, textTransform, whiteSpace };
    styles.set(key, style);
    const { width, height } = element.getBoundingClientRect();
    const { localName } = element;
    const isEntered = element.isContentEditable === true || localName === "textarea";
    const isPrinted = element.matches("button, data, li, meter, option, param, progress, input:is([type=button i], [type=submit i], [type=reset i])");
    const isCode = codes.has(localName);
    const attributes = [...element.attributes].map(({ name, value }) => [name, (name === "value" && !isPrinted) || name === "aria-valuetext" ? null : drawing.has(name) ? kept(value) : value] as const);
    const length = attributes.reduce((sum, [name, value]) => sum + name.length + (value?.length ?? 0) + 6, localName.length + 60);
    const without = isEntered ? { without: "entered" as const } : isCode ? { without: "code" as const } : {};
    if (!show({ depth, tag: localName, style: style.at, width: Math.round(width), height: Math.round(height), ...without, attributes }, length)) break;
    if (isEntered || isCode) continue;
    const isCollapsed = whiteSpace === "normal" || whiteSpace === "nowrap";
    open.push(...inside(element, depth + 1, isCollapsed));
    if (element.shadowRoot !== null) {
      const parts = inside(element.shadowRoot, depth + 2, isCollapsed);
      if (!show({ depth: depth + 1, tag: "#shadow-root", style: style.at, width: 0, height: 0, attributes: [] }, 60)) break;
      open.push(...parts);
    }
  }
  return JSON.stringify({ styles: [...styles.values()].map(({ at: _, ...style }) => style), nodes, cut } satisfies typeof Read.Type);
}

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;

export type CopyRead = typeof Read.Type;

export const readCopy = (world: World) => world.ask(copyInPage, Schema.fromJsonString(Read), [{ value: copyLimits }]);

export const copyOf = (read: CopyRead, redacted: Redacted) =>
  Effect.gen(function* () {
    const parted = yield* redacted.across(read.nodes.map((node) => ("text" in node ? (node.text ?? "") : "")));
    const copies: Array<PageCopy["nodes"][number]> = [];
    let protectedFrom = Infinity;
    for (const [index, node] of read.nodes.entries()) {
      if (node.depth <= protectedFrom) protectedFrom = Infinity;
      if ("text" in node) {
        copies.push({ depth: node.depth, text: yield* redacted.part(parted.has(index) ? null : node.text, protectedFrom < Infinity) });
        continue;
      }
      const { isProtected, attributes } = yield* redacted.attributes(node.attributes, protectedFrom < Infinity);
      if (isProtected) protectedFrom = Math.min(protectedFrom, node.depth);
      copies.push({ ...node, attributes });
    }
    let left = copyLimits.bytes - sizeOf({ styles: read.styles, nodes: [], cut: false });
    const nodes: Array<PageCopy["nodes"][number]> = [];
    for (const node of copies) {
      left -= sizeOf(node);
      if (left < 0) break;
      nodes.push(node);
    }
    const copy: PageCopy = { styles: read.styles, nodes, cut: read.cut || nodes.length < copies.length };
    const stored: Schema.Json = copy;
    return { copy, stored: stored as RedactedJson };
  });
