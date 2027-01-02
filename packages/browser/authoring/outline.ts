import { isList, type Node, NumberText, parsed, textOf } from "@ownmcp.dev/core/json-text";
import type { CustodianUnavailable } from "@ownmcp.dev/core/redact";
import { Effect } from "effect";
import { kindOf } from "./body.ts";
import { type Part, partsIn } from "./parts.ts";

export interface Outlining {
  readonly nameOf: (name: string) => Effect.Effect<string, CustodianUnavailable>;
  readonly markOf: (value: string) => string;
}

type Fields = { readonly [key: string]: Node };

const mostNames = 4096;

const fieldName = /^[$@*]?[A-Za-z_][\w$.[\]-]*$/u;

const interleaved = /\d[A-Za-z]+\d/u;

const longestName = 64;

const entriesOfMap = 3;

const deepest = 3;

const isFields = (node: Node | undefined): node is Fields => typeof node === "object" && node !== null && !(node instanceof NumberText) && !isList(node);

const shapeOf = (entry: Node): string | undefined => {
  const [fields, list] = isList(entry) ? [entry[0], "list"] : [entry, "one"];
  return isFields(fields) ? JSON.stringify([list, ...Object.keys(fields).toSorted()]) : undefined;
};

const isMap = (fields: Fields) => {
  const shapes = new Map<string, number>();
  for (const entry of Object.values(fields)) {
    const shape = shapeOf(entry);
    if (shape === undefined) continue;
    const count = (shapes.get(shape) ?? 0) + 1;
    if (count >= entriesOfMap) return true;
    shapes.set(shape, count);
  }
  return false;
};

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
    const isNamed = part.includes("=") && !/^=+$/u.test(value) && (value !== "" || written.length > 1);
    return isNamed ? [name, value] : [undefined, name + value];
  });
};

const placesIn = (address: string): ReadonlyArray<string> => {
  if (!URL.canParse(address)) return [];
  const { pathname, search, hash, username, password } = new URL(address);
  return [...pathname.split("/"), ...fieldsIn(search).map(([, value]) => value), hash.slice(1), username, password];
};

export const outlining = ({ nameOf, markOf }: Outlining) => {
  const names = new Map<string, string>();
  const values = new Set<string>();

  const learn = (value: string) => {
    if (value !== "") values.add(value).add(decoded(value));
  };

  const learnText = (text: string) => {
    learn(text);
    if (/^[a-z][a-z\d+.-]*:\/\//iu.test(text)) placesIn(text).forEach(learn);
  };

  const learnNode = (node: Node, depth = 0): void => {
    if (typeof node === "string") {
      learnText(node);
      const inner = depth < deepest ? parsed(node) : undefined;
      if (inner !== undefined) learnNode(inner, depth + 1);
    } else if (node instanceof NumberText) learn(node.source);
    else if (isList(node)) for (const entry of node) learnNode(entry, depth);
    else if (isFields(node)) for (const entry of Object.values(node)) learnNode(entry, depth);
  };

  const learnFields = (form: string) => {
    for (const [, value] of fieldsIn(form)) learnNode(value);
  };

  const learnBody = (text: string, type: string | undefined) => {
    const kind = kindOf(type);
    const node = parsed(text);
    if (kind === undefined) return;
    if (node !== undefined) learnNode(node);
    else if (kind === "form") learnFields(text);
    else for (const { start, end, node: part } of partsIn(text, type) ?? []) learnNode(part ?? text.slice(start, end));
    if (node === undefined && kind !== "form") learn(text.trim());
  };

  const valued = (value: string) => (value === "" ? "" : markOf(value));

  const named = (name: string) =>
    Effect.suspend(() => {
      const before = names.get(name);
      if (before !== undefined) return Effect.succeed(before);
      if (names.size >= mostNames || name.length > longestName || !fieldName.test(name) || interleaved.test(name) || values.has(name)) return Effect.succeed(valued(name));
      return Effect.tap(nameOf(name), (read) => Effect.sync(() => void names.set(name, read)));
    });

  const ofNode = (node: Node): Effect.Effect<Node, CustodianUnavailable> =>
    Effect.suspend((): Effect.Effect<Node, CustodianUnavailable> => {
      if (node === null) return Effect.succeed(node);
      if (typeof node === "string") return Effect.succeed(valued(node));
      if (node instanceof NumberText) return Effect.succeed(valued(node.source));
      if (typeof node === "boolean") return Effect.succeed(valued(String(node)));
      if (isList(node)) return Effect.forEach(node, ofNode);
      return Effect.gen(function* () {
        const isOfValues = isFields(node) && isMap(node);
        const taken = new Set<string>();
        const fields: Array<readonly [string, Node]> = [];
        for (const [index, [name, value]] of Object.entries(node).entries()) {
          const copy = isOfValues ? valued(name) : yield* named(name);
          const unique = taken.has(copy) ? `${copy}:${index}` : copy;
          taken.add(unique);
          fields.push([unique, yield* ofNode(value)]);
        }
        return Object.fromEntries(fields);
      });
    });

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
      if (kind === "form") return ofFields(text);
      const parts = partsIn(text, type) ?? [];
      return parts.length === 0 ? Effect.succeed(valued(text)) : ofParts(text, parts);
    });

  const ofPath = (path: string) => path.split("/").map(valued).join("/");

  const ofAddress = (address: string): Effect.Effect<string | undefined, CustodianUnavailable> =>
    Effect.gen(function* () {
      if (!URL.canParse(address)) return undefined;
      const { protocol, host, pathname, search, hash } = new URL(address);
      if (!/^(?:https?|wss?):$/u.test(protocol)) return undefined;
      const query = search === "" ? "" : `?${yield* ofFields(search)}`;
      return `${protocol}//${yield* nameOf(host)}${ofPath(pathname)}${query}${hash === "" ? "" : `#${valued(hash.slice(1))}`}`;
    });

  const ofHeaders = (headers: Readonly<Record<string, string>>) => Effect.map(Effect.forEach(Object.entries(headers), ([name, value]) => Effect.map(named(name), (copy) => [copy, valued(value)] as const)), Object.fromEntries);

  return { learn, learnAddress: (address: string) => placesIn(address).forEach(learn), learnBody, named, ofAddress, ofPath, ofBody, ofHeaders };
};
