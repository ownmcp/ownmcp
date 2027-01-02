import { isList, type Node, NumberText, numberIn, parsing } from "@ownmcp.dev/core/json-text";
import { asked, makeBeat, type Paced, paced, type Steps } from "@ownmcp.dev/core/paced";
import { clip, type CustodianUnavailable, type RedactedText } from "@ownmcp.dev/core/redact";
import { Effect } from "effect";
import { bodyLimits, kindOf } from "./body.ts";
import { isUnmarked, makeMarks } from "./marks.ts";
import { partsIn } from "./parts.ts";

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

const often = 64;

const fieldsIn = function* (form: string): Steps<ReadonlyArray<readonly [name: string | undefined, value: string]>> {
  const isDue = makeBeat(often);
  const written = form.replace(/^\?/u, "").split("&").filter((part) => part !== "");
  const fields: Array<readonly [name: string | undefined, value: string]> = [];
  for (const part of written) {
    if (isDue()) yield;
    const [[name = "", value = ""] = []] = new URLSearchParams(part);
    const isNamed = part.includes("=") && !/^=+$/u.test(value) && (value !== "" || (written.length > 1 && isUnmarked(`${name}=`)));
    fields.push(isNamed ? [name, value] : [undefined, name + value]);
  }
  return fields;
};

export const cutMark = "[cut]";

const withinLimit = (text: string) => (Buffer.byteLength(text) > bodyLimits.retained ? `${clip(text as RedactedText, bodyLimits.retained - cutMark.length)}${cutMark}` : text);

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

  const nameIn = function* (name: string): Paced<string, CustodianUnavailable> {
    return names.get(name) ?? (yield* asked(named(name)));
  };

  const inNode = function* (node: Node): Paced<string, CustodianUnavailable> {
    const isDue = makeBeat(often);
    const written: Array<string> = [];
    let left: number = bodyLimits.retained;
    const write = (text: string) => {
      if (left >= 0) written.push(text);
      left -= text.length;
    };
    const walk = function* (at: Node): Paced<void, CustodianUnavailable> {
      if (isDue()) yield;
      if (isList(at)) {
        for (const [index, item] of at.entries()) {
          if (left < 0) return;
          write(index === 0 ? "[" : ",");
          yield* walk(item);
        }
        return write(at.length === 0 ? "[]" : "]");
      }
      if (!isFields(at)) return write(at === null ? "null" : JSON.stringify(valued(typeof at === "string" ? at : (numberIn(at) ?? String(at)))));
      const taken = new Map<string, Node>();
      for (const [index, [name, value]] of Object.entries(at).entries()) {
        const copy = yield* nameIn(name);
        taken.set(taken.has(copy) ? `${copy}:${index}` : copy, value);
      }
      for (const [index, [name, value]] of Object.entries(Object.fromEntries(taken)).entries()) {
        if (left < 0) return;
        write(`${index === 0 ? "{" : ","}${JSON.stringify(name)}:`);
        yield* walk(value);
      }
      write(taken.size === 0 ? "{}" : "}");
    };
    yield* walk(node);
    return written.join("");
  };

  const ofNode = (node: Node) => paced(() => inNode(node));

  const upToLimit = function* <A>(given: ReadonlyArray<A>, between: string, write: (one: A) => Paced<string, CustodianUnavailable>): Paced<string, CustodianUnavailable> {
    const isDue = makeBeat(often);
    const written: Array<string> = [];
    let left: number = bodyLimits.retained;
    for (const one of given) {
      if (left < 0) break;
      if (isDue()) yield;
      const text = yield* write(one);
      written.push(text);
      left -= text.length + between.length;
    }
    return written.join(between);
  };

  const inFields = function* (form: string): Paced<string, CustodianUnavailable> {
    return yield* upToLimit(yield* fieldsIn(form), "&", function* ([name, value]) {
      return name === undefined ? valued(value) : `${yield* nameIn(name)}=${valued(value)}`;
    });
  };

  const inBody = function* (text: string, type: string | undefined): Paced<string | undefined, CustodianUnavailable> {
    const kind = kindOf(type);
    if (kind === undefined) return undefined;
    const node = yield* parsing(text);
    if (node !== undefined) return yield* inNode(node);
    if (kind === "form") return /\s/u.test(text.trim()) ? valued(text) : yield* inFields(text);
    const parts = (yield* partsIn(text, type)) ?? [];
    if (parts.length === 0) return valued(text);
    return yield* upToLimit(parts, "\n", function* ({ start, end, node: part }) {
      return part === undefined ? valued(text.slice(start, end)) : yield* inNode(part);
    });
  };

  const ofBody = (text: string, type: string | undefined): Effect.Effect<string | undefined, CustodianUnavailable> => Effect.map(paced(() => inBody(text, type)), (copy) => (copy === undefined ? undefined : withinLimit(copy)));

  const ofPath = (path: string) => path.split("/").map((part) => (part === "" ? "" : partOf(decoded(part)))).join("/");

  const ofAddress = (address: string): Effect.Effect<string | undefined, CustodianUnavailable> =>
    Effect.gen(function* () {
      if (!URL.canParse(address)) return undefined;
      const { protocol, host, pathname, search, hash } = new URL(address);
      if (!/^(?:https?|wss?):$/u.test(protocol)) return undefined;
      const query = search === "" ? "" : `?${yield* paced(() => inFields(search))}`;
      return `${protocol}//${yield* hostOf(host)}${ofPath(pathname)}${query}${hash === "" ? "" : `#${valued(decoded(hash.slice(1)))}`}`;
    });

  const ofHeaders = (headers: Readonly<Record<string, string>>) => Effect.map(Effect.forEach(Object.entries(headers), ([name, value]) => Effect.map(named(name), (copy) => [copy, valued(value)] as const)), Object.fromEntries);

  return { ofAddress, ofPath, ofBody, ofHeaders, ofNode };
};
