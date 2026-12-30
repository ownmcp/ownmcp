import { isList, type Node, NumberText, parsed, textOf } from "@ownmcp.dev/core/json-text";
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
  if (node === null || typeof node === "boolean") return String(node);
  if (node instanceof NumberText) return Number(node.source) === 0 ? "0" : node.source;
  return Object.keys(node).length === 0 ? "" : undefined;
};

const entity = /&(?:quot|#34|#x22);/giu;

const hexEscape = /\\(?:x|u00)([\da-f]{2})/giu;

const unescaped = (text: string) => text.replace(hexEscape, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)));

const jsonAttribute = /=\s*["'](?=\s*[{[])/gu;

const token = /(?<!\w)([A-Za-z][\w-]{1,40})(?:\\*["'])?\s*[:=]\s*(?:\\*["']([^"'\\]{0,64})|(true|false|null|![01]|\d[\d.]{0,24})|([{[]))|[{}]/gu;

const bareWords: Readonly<Record<string, string>> = { "!0": "true", "!1": "false" };

const element = /<(?:[\w-]+:)?([A-Za-z][\w-]{1,40})(?:\s[^<>]{0,1024})?>\s*([^<>]{0,64})/gu;

export const isProtectedText = (text: string): boolean => {
  for (const [, name = "", word = ""] of text.matchAll(element)) if (signOf(name, word) === "message") return true;
  const frames: Array<Set<Sign>> = [new Set()];
  for (const [whole, name, quoted, bare, opened] of unescaped(text).replace(entity, '"').replace(jsonAttribute, "= ").matchAll(token)) {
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

const keptIn = (node: Node, depth: number): Kept => {
  if (typeof node === "string") {
    const inner = depth < parseDepth ? parsed(node) : undefined;
    if (inner === undefined || typeof inner === "string") return { node: isProtectedText(node) ? protectedMark : node, reach: "none" };
    const kept = keptIn(inner, depth + 1);
    return { node: kept.node === inner ? node : textOf(kept.node), reach: kept.reach };
  }
  if (node === null || typeof node === "boolean" || node instanceof NumberText) return { node, reach: "none" };
  if (isList(node)) {
    const items = node.map((item) => keptIn(item, depth));
    return { node: items.every(({ node: item }, index) => item === node[index]) ? node : items.map(({ node: item }) => item), reach: further(items.map(({ reach }) => (reach === "list" ? reach : "none"))) };
  }
  const entries = Object.entries(node);
  const signs = signsOf(entries);
  if (isProtected(signs)) return { node: protectedMark, reach: signs.has("content") ? "object" : "list" };
  const inner = entries.map(([name, value]) => [name, keptIn(value, depth)] as const);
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
  if (type instanceof NumberText && type.source === "2" && value instanceof NumberText) return serovalWords[Number(value.source)] ?? null;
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
  const at = (part: Node | undefined) => (part instanceof NumberText ? (list[Number(part.source)] ?? null) : null);
  return parts.flatMap((part, index) => {
    const label = index % 2 === 1 ? undefined : kind === "Map" ? at(part) : part;
    return typeof label === "string" ? [[label, at(parts[index + 1])] as const] : [];
  });
};

const resolved = (list: ReadonlyArray<Node>, object: { readonly [name: string]: Node }) => {
  const entries: Array<readonly [string, Node]> = [];
  for (const [name, index] of Object.entries(object)) {
    if (!(index instanceof NumberText) || !/^-?\d+$/u.test(index.source)) return [];
    const label = /^_\d+$/u.test(name) ? list[Number(name.slice(1))] : name;
    if (typeof label === "string") entries.push([label, list[Number(index.source)] ?? null]);
  }
  return entries;
};

const isSecret = ([name, value]: readonly [string, Node]) => isPasswordName(name) && typeof value === "string" && value !== "";

const isKept = (entries: ReadonlyArray<readonly [string, Node]>) => isProtected(signsOf(entries)) || entries.some(isSecret);

export const isApart = (node: Node, depth = 0): boolean => {
  if (typeof node === "string") {
    const inner = depth < parseDepth && /^\s*[[{]/u.test(node) ? parsed(node) : undefined;
    return inner !== undefined && isApart(inner, depth + 1);
  }
  if (node === null || typeof node === "boolean" || node instanceof NumberText) return false;
  if (!isList(node)) return isKept(besideNames(node)) || Object.values(node).some((inner) => isApart(inner, depth));
  const holdsValues = node.some((item) => typeof item !== "object" || item === null);
  return node.some((item) => {
    if (holdsValues && typeof item === "object" && item !== null && !(item instanceof NumberText) && isKept(isList(item) ? inTurn(node, item) : resolved(node, item))) return true;
    return isApart(item, depth);
  });
};

const numberedNames = /\{\\*"_\d+\\*"\s*:\s*-?\d/u;

const enqueued = /\.enqueue\(\s*("[^"\\]*(?:\\[\s\S][^"\\]*)*")/gu;

const closing = /<\/script/giu;

const listScript = /<script\b[^<>]*>\s*(?=\[)/giu;

const listsOf = (lines: string) => lines.split("\n").map((line) => parsed(line.replace(/^[PE]\d+:/u, ""))).filter((node) => node !== undefined);

export const isApartIn = (nodes: ReadonlyArray<Node>): boolean => nodes.some((node) => isApart(node)) || (nodes.length > 1 && isApart(nodes.flatMap((node) => (isList(node) ? node : []))));

const isApartScript = (text: string) => {
  let closed = 0;
  for (const { 0: opening, index } of text.matchAll(listScript)) {
    const start = index + opening.length;
    if (start < closed) continue;
    closing.lastIndex = start;
    const end = closing.exec(text)?.index;
    if (end === undefined) return false;
    closed = end;
    const node = parsed(text.slice(start, end));
    if (node !== undefined && isApart(node)) return true;
  }
  return false;
};

export const isApartText = (text: string): boolean => {
  if (isApartScript(text)) return true;
  if (!numberedNames.test(text)) return false;
  for (const [, name = ""] of text.matchAll(/"([A-Za-z][\w-]{0,40})\\*"/gu)) if (saying.has(plain(name)) || naming.has(plain(name)) || isPasswordName(name)) return true;
  const written = [...text.matchAll(enqueued)].map(([, literal = ""]) => parsed(literal)).filter((part) => typeof part === "string");
  return isApartIn(listsOf(written.join("")));
};

export const withoutProtected = (node: Node): Node => keptIn(node, 0).node;

export const isProtectedFields = (fields: ReadonlyArray<readonly [string, string]>): boolean =>
  isProtected(signsOf(fields)) || fields.some(([, value]) => {
    if (isApartIn((partsIn(value, undefined) ?? []).flatMap(({ node }) => (node === undefined ? [] : [node])))) return true;
    const inner = parsed(value);
    return inner === undefined || typeof inner === "string" ? isProtectedText(value) : withoutProtected(inner) !== inner;
  });
