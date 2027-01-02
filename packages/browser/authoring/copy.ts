import type { RedactedJson } from "@ownmcp.dev/core/redact";
import { Effect, Schema } from "effect";
import type { Bare, Bound, World } from "./binding.ts";
import type { Redacted } from "./snapshot.ts";

export const copyLimits = { bytes: 2 * 1024 * 1024, text: 65_536, nodes: 20_000, hosts: 2000, readings: 3 } as const;

const Style = Schema.Struct({ display: Schema.String, visibility: Schema.String, textTransform: Schema.String, whiteSpace: Schema.String });

const Scrolls = Schema.Struct({ overflowY: Schema.String, height: Schema.Number, top: Schema.Number });

const shape = { depth: Schema.Number, tag: Schema.String, style: Schema.Number, width: Schema.Number, height: Schema.Number, without: Schema.optionalKey(Schema.Literals(["entered", "code", "frame", "closed"])), origin: Schema.optionalKey(Schema.String), scrolls: Schema.optionalKey(Scrolls) };

const Text = Schema.Struct({ depth: Schema.Number, text: Schema.NullOr(Schema.String) });

const Read = Schema.Struct({
  address: Schema.NullOr(Schema.String),
  styles: Schema.Array(Style),
  nodes: Schema.Array(Schema.Union([Text, Schema.Struct({ ...shape, attributes: Schema.Array(Schema.Tuple([Schema.String, Schema.NullOr(Schema.String)])) })])),
  hosts: Schema.Array(Schema.Number),
  cut: Schema.Boolean,
});

const Listed = Schema.decodeUnknownEffect(Schema.Struct({ result: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.optionalKey(Schema.Struct({ objectId: Schema.optionalKey(Schema.String) })) })) }));

const Described = Schema.decodeUnknownEffect(Schema.Struct({ node: Schema.Struct({ shadowRoots: Schema.optionalKey(Schema.Array(Schema.Struct({ shadowRootType: Schema.optionalKey(Schema.String) }))) }) }));

type CopiedElement = Omit<Extract<(typeof Read.Type)["nodes"][number], { readonly tag: string }>, "attributes"> & { readonly attributes: Readonly<Record<string, string>> };

export type PageCopy = {
  readonly address: string;
  readonly addressChanged?: true;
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
  readonly getClientRects: () => { readonly length: number };
  readonly contentWindow?: { readonly origin: string } | null;
  readonly contentDocument?: object | null;
  readonly src?: string;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly scrollTop: number;
}

declare const document: { readonly documentElement: PageNode | null; readonly scrollingElement: PageNode | null; readonly body: PageNode | null; readonly baseURI: string };
declare const location: { readonly href: string };
declare const getComputedStyle: (node: PageNode) => typeof Style.Type & { readonly overflowY: string };

function copyInPage(this: { readonly bare: Bare; hosts: ReadonlyArray<PageNode>; address: string }, limits: typeof copyLimits): string {
  const codes = new Set(["script", "style", "noscript", "template"]);
  const drawing = new Set(["src", "srcset", "href", "xlink:href", "poster", "data", "d", "points", "values", "style"]);
  const framed = new Set(["iframe", "frame", "embed", "object", "fencedframe"]);
  const hosting = new Set(["article", "aside", "blockquote", "body", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav", "p", "section", "span"]);
  const hosts: Array<{ readonly at: number; readonly node: PageNode }> = [];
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
  const originOf = ({ contentWindow, contentDocument, src, data }: PageNode) => {
    if (contentWindow != null && contentDocument != null) return contentWindow.origin;
    const address = src ?? data ?? "";
    return address !== "" && URL.canParse(address, document.baseURI) ? new URL(address, document.baseURI).origin : undefined;
  };
  const overflowOf = (node: PageNode | null) => (node === null ? "visible" : getComputedStyle(node).overflowY);
  const window = overflowOf(document.documentElement) === "visible" ? document.body : document.documentElement;
  const scrollsOf = (node: PageNode, { scrollHeight, clientHeight, scrollTop }: PageNode, own: string) => {
    const overflowY = node === document.scrollingElement ? overflowOf(window).replace("visible", "auto") : node === window ? "visible" : own;
    return (overflowY === "auto" || overflowY === "scroll") && scrollHeight > clientHeight + 1 ? { scrolls: { overflowY, height: scrollHeight, top: Math.round(scrollTop) } } : {};
  };
  const isEmpty = (element: PageNode) => [...element.childNodes].every((node) => (node.nodeType === 1 ? this.bare(node).getClientRects().length === 0 : node.nodeType !== 3 || (node.data ?? "").trim() === ""));
  this.address = location.href;
  const address = kept(this.address);
  const open: ReturnType<typeof inside> = document.documentElement === null ? [] : [{ depth: 0, node: document.documentElement }];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const { depth } = next;
    if ("text" in next) {
      const text = kept(next.isCollapsed ? next.text.replace(/[ \t\n\r\f]+/gu, " ") : next.text);
      if (show({ depth, text }, (text?.length ?? 0) + 20)) continue;
      break;
    }
    const element = this.bare(next.node);
    const { display, visibility, textTransform, whiteSpace, overflowY } = getComputedStyle(next.node);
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
    const isFrame = framed.has(localName) && (localName !== "object" || element.contentWindow != null);
    const origin = isFrame ? originOf(element) : undefined;
    const without = isFrame ? { without: "frame" as const, ...(origin === undefined ? {} : { origin }) } : isEntered ? { without: "entered" as const } : isCode ? { without: "code" as const } : {};
    if (!show({ depth, tag: localName, style: style.at, width: Math.round(width), height: Math.round(height), ...without, ...(isEntered ? {} : scrollsOf(next.node, element, overflowY)), attributes }, length)) break;
    if (isEntered || isCode || isFrame) continue;
    if (element.shadowRoot === null && width > 0 && height > 0 && (localName.includes("-") || (hosting.has(localName) && isEmpty(element)))) {
      if (hosts.length < limits.hosts) hosts.push({ at: nodes.length - 1, node: next.node });
      else cut = true;
    }
    const isCollapsed = whiteSpace === "normal" || whiteSpace === "nowrap";
    open.push(...inside(element, depth + 1, isCollapsed));
    if (element.shadowRoot !== null) {
      const parts = inside(element.shadowRoot, depth + 2, isCollapsed);
      if (!show({ depth: depth + 1, tag: "#shadow-root", style: style.at, width: 0, height: 0, attributes: [] }, 60)) break;
      open.push(...parts);
    }
  }
  this.hosts = hosts.map(({ node }) => node);
  return JSON.stringify({ address, hosts: hosts.map(({ at }) => at), styles: [...styles.values()].map(({ at: _, ...style }) => style), nodes, cut } satisfies typeof Read.Type);
}

function isSameInPage(this: { readonly address: string }): boolean {
  return this.address === location.href;
}

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;

export type CopyRead = typeof Read.Type & Pick<PageCopy, "addressChanged">;

interface Reading {
  readonly bound: Pick<Bound, "call">;
  readonly world: World;
}

const readOnce = ({ bound, world }: Reading) =>
  Effect.gen(function* () {
    const read = yield* world.ask(copyInPage, Schema.fromJsonString(Read), [{ value: copyLimits }]);
    if (read.hosts.length === 0) return read;
    const { result } = yield* Effect.flatMap(bound.call("Runtime.getProperties", { ...(yield* world.held("hosts")), ownProperties: true }), Listed);
    const closed = yield* Effect.forEach(
      read.hosts,
      (at, index) =>
        Effect.gen(function* () {
          const objectId = result.find(({ name }) => name === String(index))?.value?.objectId;
          if (objectId === undefined) return [];
          const { node } = yield* Effect.flatMap(bound.call("DOM.describeNode", { objectId }), Described);
          return node.shadowRoots?.some(({ shadowRootType }) => shadowRootType === "closed") === true ? [at] : [];
        }),
      { concurrency: 16 },
    );
    const isClosed = new Set(closed.flat());
    return { ...read, nodes: read.nodes.map((node, at) => (isClosed.has(at) && "tag" in node ? { ...node, without: "closed" as const } : node)) };
  });

export const readCopy = (reading: Reading) =>
  Effect.gen(function* () {
    for (let count = 1; ; count += 1) {
      const read: CopyRead = yield* readOnce(reading);
      if (yield* reading.world.ask(isSameInPage, Schema.Boolean)) return read;
      if (count === copyLimits.readings) return { ...read, addressChanged: true as const };
    }
  });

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
      copies.push({ ...node, ...(node.origin === undefined ? {} : { origin: yield* redacted.part(node.origin, protectedFrom < Infinity) }), attributes });
    }
    const about = { address: yield* redacted.address(read.address), ...(read.addressChanged === undefined ? {} : { addressChanged: read.addressChanged }), styles: read.styles };
    let left = copyLimits.bytes - sizeOf({ ...about, nodes: [], cut: false });
    const nodes: Array<PageCopy["nodes"][number]> = [];
    for (const node of copies) {
      left -= sizeOf(node);
      if (left < 0) break;
      nodes.push(node);
    }
    const copy: PageCopy = { ...about, nodes, cut: read.cut || nodes.length < copies.length };
    const stored: Schema.Json = copy;
    return { copy, stored: stored as RedactedJson };
  });
