import { isList, type Node, NumberText, parsed, textOf } from "@ownmcp.dev/core/json-text";
import type { CustodianUnavailable } from "@ownmcp.dev/core/redact";
import { Effect } from "effect";
import { kindOf } from "./body.ts";
import { isUnmarked, makeMarks } from "./marks.ts";
import { type Part, partsIn } from "./parts.ts";

export interface Outlining {
  readonly nameOf: (name: string) => Effect.Effect<string, CustodianUnavailable>;
  readonly hostOf?: (host: string) => Effect.Effect<string, CustodianUnavailable>;
  readonly partOf?: (part: string) => string;
  readonly markOf: (value: string) => string;
}

type Fields = { readonly [key: string]: Node };

export const longestShown = 64;

const isFields = (node: Node | undefined): node is Fields => typeof node === "object" && node !== null && !(node instanceof NumberText) && !isList(node);

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

const fieldsIn = (form: string): ReadonlyArray<readonly [name: string | undefined, value: string]> => {
  const written = form.replace(/^\?/u, "").split("&").filter((part) => part !== "");
  return written.map((part) => {
    const [[name = "", value = ""] = []] = new URLSearchParams(part);
    const isNamed = part.includes("=") && !/^=+$/u.test(value) && (value !== "" || (written.length > 1 && isUnmarked(`${name}=`)));
    return isNamed ? [name, value] : [undefined, name + value];
  });
};

const namesIn = (node: Node, found = new Set<string>()): ReadonlySet<string> => {
  if (isList(node)) for (const entry of node) namesIn(entry, found);
  else if (isFields(node)) for (const [name, value] of Object.entries(node)) namesIn(value, found.add(name));
  return found;
};

const numbered = () => {
  const marks = makeMarks("path");
  return (part: string) => `[${marks.of(part)}]`;
};

export const outlining = ({ nameOf, hostOf = nameOf, partOf = numbered(), markOf }: Outlining) => {
  const names = new Map<string, string>();

  const valued = (value: string) => (value === "" ? "" : markOf(value));

  const named = (name: string) =>
    Effect.suspend(() => {
      const before = names.get(name);
      if (before !== undefined) return Effect.succeed(before);
      return Effect.tap(name.length > longestShown ? Effect.succeed(valued(name)) : nameOf(name), (read) => Effect.sync(() => void names.set(name, read)));
    });

  const shown = (node: Node): Node => {
    if (node === null) return node;
    if (typeof node === "string") return valued(node);
    if (node instanceof NumberText) return valued(node.source);
    if (typeof node === "boolean") return valued(String(node));
    if (isList(node)) return node.map(shown);
    const taken = new Map<string, Node>();
    for (const [index, [name, value]] of Object.entries(node).entries()) {
      const copy = names.get(name) ?? valued(name);
      taken.set(taken.has(copy) ? `${copy}:${index}` : copy, shown(value));
    }
    return Object.fromEntries(taken);
  };

  const ofNode = (node: Node) => Effect.map(Effect.forEach(namesIn(node), named, { discard: true }), () => shown(node));

  const ofFields = (form: string) =>
    Effect.map(
      Effect.forEach(fieldsIn(form), ([name, value]) => (name === undefined ? Effect.succeed(valued(value)) : Effect.map(named(name), (copy) => `${copy}=${valued(value)}`))),
      (fields) => fields.join("&"),
    );

  const ofParts = (text: string, parts: ReadonlyArray<Part>) =>
    Effect.map(
      Effect.forEach(parts, ({ start, end, node }) => (node === undefined ? Effect.succeed(valued(text.slice(start, end))) : Effect.map(ofNode(node), textOf))),
      (lines) => lines.join("\n"),
    );

  const ofBody = (text: string, type: string | undefined): Effect.Effect<string | undefined, CustodianUnavailable> =>
    Effect.suspend(() => {
      const kind = kindOf(type);
      if (kind === undefined) return Effect.succeed(undefined);
      const node = parsed(text);
      if (node !== undefined) return Effect.map(ofNode(node), textOf);
      if (kind === "form") return /\s/u.test(text.trim()) ? Effect.succeed(valued(text)) : ofFields(text);
      const parts = partsIn(text, type) ?? [];
      return parts.length === 0 ? Effect.succeed(valued(text)) : ofParts(text, parts);
    });

  const ofPath = (path: string) => path.split("/").map((part) => (part === "" ? "" : partOf(decoded(part)))).join("/");

  const ofAddress = (address: string): Effect.Effect<string | undefined, CustodianUnavailable> =>
    Effect.gen(function* () {
      if (!URL.canParse(address)) return undefined;
      const { protocol, host, pathname, search, hash } = new URL(address);
      if (!/^(?:https?|wss?):$/u.test(protocol)) return undefined;
      const query = search === "" ? "" : `?${yield* ofFields(search)}`;
      return `${protocol}//${yield* hostOf(host)}${ofPath(pathname)}${query}${hash === "" ? "" : `#${valued(decoded(hash.slice(1)))}`}`;
    });

  const ofHeaders = (headers: Readonly<Record<string, string>>) => Effect.map(Effect.forEach(Object.entries(headers), ([name, value]) => Effect.map(named(name), (copy) => [copy, valued(value)] as const)), Object.fromEntries);

  return { ofAddress, ofPath, ofBody, ofHeaders, ofNode };
};
