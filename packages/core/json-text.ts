import { atOnce, makeBeat, type Steps } from "./paced.ts";

declare global {
  interface JSON {
    readonly rawJSON: (text: string) => unknown;
  }
}

export class NumberText {
  constructor(readonly source: string) {}

  toJSON(): unknown {
    return JSON.rawJSON(this.source);
  }
}

export type Node = string | boolean | null | number | NumberText | ReadonlyArray<Node> | { readonly [key: string]: Node };

const unusual = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|(-0(?![.\d])|\d[.\d]{15}|0\.0{6}|\.\d*0(?!\d)|\d[eE])/gu;

const hasUnusual = function* (text: string): Steps<boolean> {
  const isDue = makeBeat(4096);
  for (const [, number] of text.matchAll(unusual)) {
    if (number !== undefined) return true;
    if (isDue()) yield;
  }
  return false;
};

const written = (_: string, value: unknown, context?: { readonly source?: string }) => (typeof value === "number" && context?.source !== undefined && context.source !== String(value) ? new NumberText(context.source) : value);

const read = (text: string, reviver?: typeof written): Node | undefined => {
  try {
    return JSON.parse(text, reviver);
  } catch {
    return undefined;
  }
};

const lengthy = 65_536;

const readExactly = function* (text: string): Steps<Node | undefined> {
  const node = read(text);
  if (node === undefined || typeof node === "string") return node;
  if (text.length > lengthy) yield;
  return (yield* hasUnusual(text)) ? read(text, written) : node;
};

type Open = { readonly sign: string; readonly key: string };

type Piece = { readonly start: number; readonly open: ReadonlyArray<Open> };

const structure = /"[^"\\]*(?:\\[\s\S][^"\\]*)*(?:"|\\?$)|[[\]{}]/gu;

const pieceLength = 262_144;

const deepest = 64;

const piecesOf = function* (text: string): Steps<ReadonlyArray<Piece>> {
  const isDue = makeBeat(4096);
  const pieces: Array<Piece> = [{ start: 0, open: [] }];
  const open: Array<Open> = [];
  let [comma, end, key, due] = [-1, 0, "", pieceLength];
  const divide = (until: number) => {
    while (due < until && open.length > 0 && open.length <= deepest) {
      const from = Math.max(due, end);
      if (comma < from) comma = text.indexOf(",", from);
      if (comma < 0) comma = text.length;
      if (comma >= until) return;
      pieces.push({ start: comma + 1, open: [...open] });
      due = comma + pieceLength;
    }
  };
  for (const { 0: sign, index } of text.matchAll(structure)) {
    divide(index);
    if (sign === "[" || sign === "{") open.push({ sign, key });
    else if (sign === "]" || sign === "}") open.pop();
    else key = sign;
    end = index + sign.length;
    if (isDue()) yield;
  }
  yield;
  divide(text.length);
  return pieces;
};

type Container = ReadonlyArray<Node> | { readonly [key: string]: Node };

const isContainer = (node: Node | undefined): node is Container => typeof node === "object" && node !== null && !(node instanceof NumberText);

const put = (into: object, key: string, value: Node) => void Object.defineProperty(into, key, { value, enumerable: true, configurable: true, writable: true });

const grow = (target: Container, source: Container, held: string | undefined) => {
  if (isList(target) && isList(source)) {
    const grown = target as Array<Node>;
    for (const [at, item] of source.entries()) if (held === undefined || at > 0) grown.push(item);
  } else for (const [key, value] of Object.entries(source)) if (key !== held) put(target, key, value);
};

const childOf = (container: Container, key: string): Node | undefined => (isList(container) ? container.at(-1) : container[key]);

const append = (root: Node, piece: Node, open: ReadonlyArray<Open>, held: string) => {
  let [into, from]: [Node | undefined, Node | undefined] = [root, piece];
  for (const inner of open.slice(1)) {
    if (!isContainer(into) || !isContainer(from)) return;
    const next: readonly [Node | undefined, Node | undefined] = [childOf(into, String(read(inner.key))), isList(from) ? from[0] : from[held]];
    grow(into, from, held);
    [into, from] = next;
  }
  if (isContainer(into) && isContainer(from)) grow(into, from, undefined);
};

const startsEmpty = /^\s*(?:$|[\]}])/u;

const endsEmpty = (own: string) => /[[{]$/u.test(own.trimEnd().slice(-1));

const readInPieces = function* (text: string): Steps<Node | undefined> {
  const pieces = yield* piecesOf(text);
  const held = crypto.randomUUID();
  let root: Node | undefined;
  for (const [index, { start, open }] of pieces.entries()) {
    const next = pieces[index + 1];
    const own = text.slice(start, next === undefined ? text.length : next.start - 1);
    if ((index > 0 && startsEmpty.test(own)) || (next !== undefined && endsEmpty(own))) return undefined;
    const before = open.map(({ sign }, at) => (sign === "{" && at < open.length - 1 ? `{"${held}":` : sign)).join("");
    const after = (next?.open ?? []).map(({ sign }) => (sign === "{" ? "}" : "]")).toReversed().join("");
    const node = yield* readExactly(`${before}${own}${after}`);
    if (node === undefined) return undefined;
    if (root === undefined) root = node;
    else append(root, node, open, held);
    yield;
  }
  return root;
};

export const parsing = function* (text: string): Steps<Node | undefined> {
  if (!/^\s*[[{"]/u.test(text)) return undefined;
  return yield* text.length > 2 * pieceLength ? readInPieces(text) : readExactly(text);
};

export const parsed = (text: string): Node | undefined => atOnce(parsing(text));

export const isList = (node: Node): node is ReadonlyArray<Node> => Array.isArray(node);

export const numberIn = (node: Node | undefined): string | undefined => (typeof node === "number" ? String(node) : node instanceof NumberText ? node.source : undefined);

export const textOf = (node: Node): string => JSON.stringify(node);
