import { isList, type Node, NumberText, numberIn, parsing, textOf } from "@ownmcp.dev/core/json-text";
import { atOnce, makeBeat, type Steps } from "@ownmcp.dev/core/paced";
import { isPasswordName } from "@ownmcp.dev/core/redact";
import { partsIn } from "./parts.ts";

export const protectedMark = "[protected]";

const plain = (name: string) => name.toLowerCase().replace(/[_-]/gu, "");

const names = (...listed: ReadonlyArray<string>): ReadonlySet<string> => new Set(listed.map(plain));

const saying = names(
  "viewOnce",
  "isViewOnce",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "ephemeral",
  "isEphemeral",
  "ephemeralMessage",
  "ephemeralDuration",
  "ephemeralExpiration",
  "ephemeralTimer",
  "disappearing",
  "isDisappearing",
  "disappearingMessage",
  "disappearAfter",
  "disappearsAt",
  "selfDestruct",
  "selfDestructTimer",
  "selfDestructTime",
  "vanishMode",
  "isVanishMode",
);

const naming: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [plain("contentState"), names("expiring", "view_once", "withheld")],
  [plain("viewMode"), names("once", "replayable")],
]);

const expiring = names("expiresAt", "expiresOn", "expiresIn", "expires", "expireAt", "expiry", "expiryDate", "expiration", "expirationDate", "expirationTime", "expirationTimestamp", "ttl", "ttlSeconds", "ttlPeriod");

const contents = names("text", "body", "message", "content", "caption", "media");

const denied = names("", "false", "0", "none", "normal", "off", "no", "never", "permanent", "null", "undefined");

type Sign = "message" | "expiry" | "content";

const signOf = (name: string, word: string | undefined): Sign | undefined => {
  const key = plain(name).replace(/^data(?=view|ephemeral|content|expir|self|vanish|disappear)/u, "");
  const words = naming.get(key);
  if (words !== undefined) return word !== undefined && words.has(plain(word)) ? "message" : undefined;
  if (word !== undefined && denied.has(plain(word.trim()))) return undefined;
  if (saying.has(key)) return "message";
  if (expiring.has(key)) return "expiry";
  return contents.has(key) ? "content" : undefined;
};

const wordOf = (node: Node): string | undefined => {
  if (typeof node === "string") return node;
  const number = numberIn(node);
  if (number !== undefined) return Number(number) === 0 ? "0" : number;
  if (node === null || typeof node !== "object") return String(node);
  return Object.keys(node).length === 0 ? "" : undefined;
};

const entity = /&(?:quot|#34|#x22);/giu;

const hexEscape = /\\(?:x|u00)([\da-f]{2})/giu;

const unescaped = (text: string) => text.replace(hexEscape, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)));

const jsonAttribute = /=\s*["'](?=\s*[{[])/gu;

const token = /(?<!\w)([A-Za-z][\w-]{1,40})(?:\\*["'])?\s*[:=]\s*(?:\\*["']([^"'\\]{0,64})|(true|false|null|![01]|\d[\d.]{0,24})|([{[]))|[{}]/gu;

const bareWords: Readonly<Record<string, string>> = { "!0": "true", "!1": "false" };

const element = /<(?:[\w-]+:)?([A-Za-z][\w-]{1,40})(?:\s[^<>]{0,1024})?>\s*([^<>]{0,64})/gu;

const often = 256;

const speaks = /[<:=\\]/u;

export const isProtectedText = function* (text: string): Steps<boolean> {
  if (!speaks.test(text)) return false;
  const isDue = makeBeat(often);
  for (const [, name = "", word = ""] of text.matchAll(element)) {
    if (isDue()) yield;
    if (signOf(name, word) === "message") return true;
  }
  const quotes = unescaped(text);
  yield;
  const attributes = quotes.replace(entity, '"');
  yield;
  const frames: Array<Set<Sign>> = [new Set()];
  for (const [whole, name, quoted, bare, opened] of attributes.replace(jsonAttribute, "= ").matchAll(token)) {
    if (isDue()) yield;
    if (name !== undefined) {
      const sign = signOf(name, quoted ?? (bare !== undefined && Number(bare) === 0 ? "0" : (bareWords[bare ?? ""] ?? bare)));
      if (sign === "message") return true;
      const frame = frames.at(-1);
      if (sign !== undefined && frame !== undefined && frames.length > 1) frame.add(sign);
      if (frame?.has("expiry") === true && frame.has("content")) return true;
    }
    if (whole === "{" || opened === "{") frames.push(new Set());
    if (whole === "}" && frames.length > 1) frames.pop();
  }
  return false;
};

type Reach = "none" | "object" | "list";

type Kept = { readonly node: Node; readonly reach: Reach };

const parseDepth = 3;

const further = (reaches: ReadonlyArray<Reach>): Reach => (reaches.includes("list") ? "list" : reaches.includes("object") ? "object" : "none");

const signsOf = (entries: ReadonlyArray<readonly [string, Node]>) => new Set(entries.map(([name, value]) => signOf(name, wordOf(value))));

const isProtected = (signs: ReadonlySet<Sign | undefined>) => signs.has("message") || (signs.has("expiry") && signs.has("content"));

const keptIn = function* (node: Node, depth: number, isDue: () => boolean): Steps<Kept> {
  if (isDue()) yield;
  if (typeof node === "string") {
    const inner = depth < parseDepth ? yield* parsing(node) : undefined;
    if (inner === undefined || typeof inner === "string") return { node: (yield* isProtectedText(node)) ? protectedMark : node, reach: "none" };
    const kept = yield* keptIn(inner, depth + 1, isDue);
    return { node: kept.node === inner ? node : textOf(kept.node), reach: kept.reach };
  }
  if (node === null || typeof node !== "object" || node instanceof NumberText) return { node, reach: "none" };
  if (isList(node)) {
    const items: Array<Node> = [];
    let [isSame, isReached] = [true, false];
    for (const item of node) {
      const kept = yield* keptIn(item, depth, isDue);
      isSame &&= kept.node === item;
      isReached ||= kept.reach === "list";
      items.push(kept.node);
    }
    return { node: isSame ? node : items, reach: isReached ? "list" : "none" };
  }
  const entries = Object.entries(node);
  const signs = signsOf(entries);
  if (isProtected(signs)) return { node: protectedMark, reach: signs.has("content") ? "object" : "list" };
  const inner: Array<readonly [string, Kept]> = [];
  for (const [name, value] of entries) inner.push([name, yield* keptIn(value, depth, isDue)]);
  const reach = further(inner.map(([, kept]) => kept.reach));
  const holdsText = inner.some(([name, kept]) => signOf(name, wordOf(kept.node)) === "content" && kept.node !== protectedMark);
  if (reach !== "none" && holdsText) return { node: protectedMark, reach: "none" };
  if (inner.every(([, kept], index) => kept.node === entries[index]?.[1])) return { node, reach };
  return { node: Object.fromEntries(inner.map(([name, kept]) => [name, kept.node])), reach };
};

const serovalWords = ["null", "undefined", "true", "false"];

const serovalValue = (node: Node | undefined): Node => {
  if (typeof node !== "object" || node === null || isList(node) || node instanceof NumberText) return null;
  const { t: type, s: value = null } = node;
  const word = numberIn(type) === "2" ? numberIn(value) : undefined;
  if (word !== undefined) return serovalWords[Number(word)] ?? null;
  return value;
};

const besideNames = ({ k, v, a: pair }: { readonly [name: string]: Node }) => {
  const [labels, values] = pair !== undefined && isList(pair) && pair.length === 2 ? [pair.slice(0, 1), pair.slice(1)] : [k, v];
  if (labels === undefined || values === undefined || !isList(labels) || !isList(values)) return [];
  return labels.flatMap((written, index) => {
    const label = typeof written === "string" ? written : serovalValue(written);
    return typeof label === "string" ? [[label, serovalValue(values[index])] as const] : [];
  });
};

const inTurn = (list: ReadonlyArray<Node>, [kind, ...parts]: ReadonlyArray<Node>) => {
  if (kind !== "Map" && kind !== "null") return [];
  const at = (part: Node | undefined) => (list[Number(numberIn(part))] ?? null);
  return parts.flatMap((part, index) => {
    const label = index % 2 === 1 ? undefined : kind === "Map" ? at(part) : part;
    return typeof label === "string" ? [[label, at(parts[index + 1])] as const] : [];
  });
};

const resolved = (list: ReadonlyArray<Node>, object: { readonly [name: string]: Node }) => {
  const entries: Array<readonly [string, Node]> = [];
  for (const [name, index] of Object.entries(object)) {
    const number = numberIn(index);
    if (number === undefined || !/^-?\d+$/u.test(number)) return [];
    const label = /^_\d+$/u.test(name) ? list[Number(name.slice(1))] : name;
    if (typeof label === "string") entries.push([label, list[Number(number)] ?? null]);
  }
  return entries;
};

const isSecret = ([name, value]: readonly [string, Node]) => isPasswordName(name) && typeof value === "string" && value !== "";

const isKept = (entries: ReadonlyArray<readonly [string, Node]>) => isProtected(signsOf(entries)) || entries.some(isSecret);

const apart = function* (node: Node, depth: number, isDue: () => boolean): Steps<boolean> {
  if (typeof node === "string") {
    const inner = depth < parseDepth && /^\s*[[{]/u.test(node) ? yield* parsing(node) : undefined;
    return inner !== undefined && (yield* apart(inner, depth + 1, isDue));
  }
  if (node === null || typeof node !== "object" || node instanceof NumberText) return false;
  if (!isList(node) && isKept(besideNames(node))) return true;
  const holdsValues = isList(node) && node.some((item) => typeof item !== "object" || item === null);
  for (const item of isList(node) ? node : Object.values(node)) {
    if (isDue()) yield;
    if (isList(node) && holdsValues && typeof item === "object" && item !== null && !(item instanceof NumberText) && isKept(isList(item) ? inTurn(node, item) : resolved(node, item))) return true;
    if ((typeof item === "string" || typeof item === "object") && (yield* apart(item, depth, isDue))) return true;
  }
  return false;
};

export const isApart = (node: Node): Steps<boolean> => apart(node, 0, makeBeat(often));

const numberedNames = /\{\\*"_\d+\\*"\s*:\s*-?\d/u;

const enqueued = /\.enqueue\(\s*("[^"\\]*(?:\\[\s\S][^"\\]*)*")/gu;

const closing = /<\/script/giu;

const listScript = /<script\b[^<>]*>\s*(?=\[)/giu;

const listsOf = function* (lines: string): Steps<ReadonlyArray<Node>> {
  const isDue = makeBeat(often);
  const lists: Array<Node> = [];
  for (const line of lines.split("\n")) {
    if (isDue()) yield;
    const node = yield* parsing(line.replace(/^[PE]\d+:/u, ""));
    if (node !== undefined) lists.push(node);
  }
  return lists;
};

export const isApartIn = function* (nodes: ReadonlyArray<Node>): Steps<boolean> {
  const isDue = makeBeat(often);
  for (const node of nodes) if (yield* apart(node, 0, isDue)) return true;
  return nodes.length > 1 && (yield* isApart(nodes.flatMap((node) => (isList(node) ? node : []))));
};

const isApartScript = function* (text: string): Steps<boolean> {
  let closed = 0;
  for (const { 0: opening, index } of text.matchAll(listScript)) {
    const start = index + opening.length;
    if (start < closed) continue;
    closing.lastIndex = start;
    const end = closing.exec(text)?.index;
    if (end === undefined) return false;
    closed = end;
    const node = yield* parsing(text.slice(start, end));
    if (node !== undefined && (yield* isApart(node))) return true;
    yield;
  }
  return false;
};

export const isApartText = function* (text: string): Steps<boolean> {
  if (yield* isApartScript(text)) return true;
  yield;
  if (!numberedNames.test(text)) return false;
  const isDue = makeBeat(often);
  for (const [, name = ""] of text.matchAll(/"([A-Za-z][\w-]{0,40})\\*"/gu)) {
    if (isDue()) yield;
    if (saying.has(plain(name)) || naming.has(plain(name)) || isPasswordName(name)) return true;
  }
  const written: Array<string> = [];
  for (const [, literal = ""] of text.matchAll(enqueued)) {
    if (isDue()) yield;
    const part = yield* parsing(literal);
    if (typeof part === "string") written.push(part);
  }
  return yield* isApartIn(yield* listsOf(written.join("")));
};

export const withoutProtected = function* (node: Node, isDue = makeBeat(often)): Steps<Node> {
  return (yield* keptIn(node, 0, isDue)).node;
};

const isProtectedValue = function* (value: string): Steps<boolean> {
  if (yield* isApartIn(((yield* partsIn(value, undefined)) ?? []).flatMap(({ node }) => (node === undefined ? [] : [node])))) return true;
  const inner = yield* parsing(value);
  return inner === undefined || typeof inner === "string" ? yield* isProtectedText(value) : (yield* withoutProtected(inner)) !== inner;
};

export const areProtected = function* (fields: ReadonlyArray<readonly [string, string]>): Steps<boolean> {
  const isDue = makeBeat(often);
  const signs = new Set<Sign | undefined>();
  for (const [name, value] of fields) {
    if (isDue()) yield;
    signs.add(signOf(name, value));
  }
  if (isProtected(signs)) return true;
  for (const [, value] of fields) {
    yield;
    if (yield* isProtectedValue(value)) return true;
  }
  return false;
};

export const isProtectedFields = (fields: ReadonlyArray<readonly [string, string]>): boolean => atOnce(areProtected(fields));
