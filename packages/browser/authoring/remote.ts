import { isList, type Node, NumberText, parsed } from "@ownmcp.dev/core/json-text";

export interface Argument {
  readonly text: string;
  readonly node: Node;
  readonly written: string;
  readonly value: string;
  readonly inAddress: RegExp;
  readonly inAnswer: RegExp;
}

const place = /^[^?#]*\/_app\/remote\/([\da-z]{1,32}\/[\w$]{1,128})\?(?:[^#]*?&)?payload=([\w+/%=-]{2,4096})(?=&|#|$)/u;

const inAddresses = [/^([^?#]*\/_app\/remote\/[\da-z]{1,32}\/[\w$]{1,128}\/)([^?#]+)/gu, /([?&]payload=)([^&#]+)/gu];

const inBodies = [/("payload\\*"\s*:\s*\\*")([\w+/%=-]+)/gu, /("[\da-z]{1,32}\/[\w$]{1,128}\/)([\w+/%=-]+)/gu];

const lists = /"payloads\\*"\s*:\s*\[(?:\s*\\*"[^"\\]*\\*"\s*,?)*/gu;

const listed = [/(")([\w+/%=-]+)(?=\\*"\s*(?:,|$))/gu];

export const isRemote = (address: string) => /^[^?#]*\/_app\/remote\//u.test(address);

const unescaped = (written: string) => {
  try {
    return decodeURIComponent(written);
  } catch {
    return undefined;
  }
};

const without = (places: ReadonlyArray<RegExp>) => (text: string, kept: Argument | undefined, mark: (value: string) => string) =>
  places.reduce((copy, place) => copy.replace(place, (whole: string, before: string, written: string) => (written === kept?.written || written === kept?.value ? whole : `${before}${mark(unescaped(written) ?? written)}`)), text);

export const withoutArgumentsInAddress = without(inAddresses);

export const withoutArgumentsInBody: ReturnType<typeof without> = (text, kept, mark) => without(inBodies)(text, kept, mark).replace(lists, (list) => without(listed)(list, undefined, mark));

const literal = (text: string) => text.replace(/[$+]/gu, "\\$&");

const decoded = (value: string): string | undefined => {
  const bytes = Buffer.from(value, "base64");
  const [standard, forAddress] = [bytes.toString("base64"), bytes.toString("base64url")];
  if (![standard, standard.replace(/=+$/u, ""), forAddress].includes(value)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

export const argumentIn = (address: string): Argument | undefined => {
  const [, key, written] = place.exec(address) ?? [];
  const value = written === undefined ? undefined : unescaped(written);
  const text = value === undefined ? undefined : decoded(value);
  const node = text === undefined ? undefined : parsed(text);
  if (key === undefined || written === undefined || value === undefined || text === undefined || node === undefined || typeof node !== "object" || node === null || node instanceof NumberText) return undefined;
  return {
    text,
    node,
    written,
    value,
    inAddress: new RegExp(`[?&]payload=(${literal(written)})(?=&|#|$)`, "gdu"),
    inAnswer: new RegExp(`"${literal(key)}/(${literal(value)})"\\s*:`, "gdu"),
  };
};

const parseDepth = 3;

export const namesIn = (node: Node, depth = 0): ReadonlyArray<string> => {
  if (typeof node === "string") {
    const inner = depth < parseDepth ? parsed(node) : undefined;
    return inner === undefined || typeof inner === "string" ? [] : namesIn(inner, depth + 1);
  }
  if (node === null || typeof node === "boolean" || node instanceof NumberText) return [];
  if (isList(node)) return node.flatMap((item) => namesIn(item, depth));
  return Object.entries(node).flatMap(([name, value]) => [name, ...namesIn(value, depth)]);
};
