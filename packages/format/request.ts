import { Result } from "effect";
import type { RecordedBody, RecordedRequest } from "./cases.ts";
import type { Operation } from "./document.ts";
import { canonicalJson } from "./json.ts";
import { type RouteRefused, routeOf } from "./route.ts";
import type { Json } from "./source.ts";
import type { TupleValue } from "./values.ts";

export interface ConcreteRequest {
  readonly method: Operation["method"];
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: RecordedBody | undefined;
}

export type BuildFailure = { readonly _tag: "MissingSlot"; readonly slot: string } | RouteRefused;

const whole = /^\{([^{}]*)\}$/u;
const embedded = /\{([^{}]*)\}/gu;

const pair = (name: string, value: string) => new URLSearchParams([[name, value]]).toString();
const escaped = (text: string) => encodeURIComponent(text.toWellFormed()).replaceAll(/[!'()*]/gu, (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`);
const piecesOf = ({ search }: URL) => search.slice(1).split("&").filter((piece) => piece !== "");

const extended = (url: URL, pieces: ReadonlyArray<string>) => {
  url.search = [...piecesOf(url), ...pieces].join("&");
  return url;
};

export const withValues = (url: string, values: ReadonlyArray<{ readonly name: string; readonly value: string }>) => extended(new URL(url), values.map(({ name, value }) => pair(name, value)));

class Missing {
  constructor(readonly slot: string) {}
}

const textOf = (value: Json) => (typeof value === "string" ? value : JSON.stringify(value));

export const buildRequest = (operation: Pick<Operation, "method" | "path"> & { readonly request?: Omit<NonNullable<Operation["request"]>, "slots"> }, origin: string, valueOf: (slot: string) => Json | undefined): Result.Result<ConcreteRequest, BuildFailure> => {
  const required = (slot: string) => {
    const value = valueOf(slot);
    if (value === undefined) throw new Missing(slot);
    return textOf(value);
  };
  const fill = (template: string) => template.replaceAll(embedded, (_, slot: string) => required(slot));
  const optional = (template: string): string | undefined => {
    const slot = whole.exec(template)?.[1];
    if (slot === undefined) return fill(template);
    const value = valueOf(slot);
    return value === undefined ? undefined : textOf(value);
  };
  const json = (value: Json): Json | undefined => {
    if (typeof value === "string") {
      const slot = whole.exec(value)?.[1];
      return slot === undefined ? fill(value) : valueOf(slot);
    }
    if (Array.isArray(value)) return value.map(json).filter((item): item is Json => item !== undefined);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).flatMap(([name, item]) => {
        const filled = json(item);
        return filled === undefined ? [] : [[name, filled] as const];
      }));
    }
    return value;
  };
  const tuple = (entries: Readonly<Record<string, TupleValue>>) =>
    Object.entries(entries).flatMap(([name, value]) => {
      const filled = nested(value);
      return filled === undefined ? [] : [`${name}:${filled}`];
    });
  const items = (value: TupleValue): ReadonlyArray<string> => {
    const slot = typeof value === "string" ? whole.exec(value)?.[1] : undefined;
    const given = slot === undefined ? undefined : valueOf(slot);
    if (Array.isArray(given)) return given.map((item) => escaped(textOf(item)));
    const filled = nested(value);
    return filled === undefined ? [] : [filled];
  };
  const nested = (value: TupleValue): string | undefined => {
    if (typeof value === "string") {
      const filled = optional(value);
      return filled === undefined ? undefined : escaped(filled);
    }
    const list = Array.isArray(value);
    const parts = list ? value.flatMap(items) : tuple(value as Readonly<Record<string, TupleValue>>);
    return parts.length === 0 ? undefined : `${list ? "List" : ""}(${parts.join(",")})`;
  };
  try {
    const route = routeOf(origin, operation.path, required);
    if (Result.isFailure(route)) return Result.fail(route.failure);
    const pieces = (operation.request?.query ?? []).flatMap((entry) => {
      if ("value" in entry) {
        const filled = optional(entry.value);
        return filled === undefined ? [] : [pair(entry.name, filled)];
      }
      return [`${escaped(entry.name)}=(${tuple(entry.tuple).join(",")})`];
    });
    const url = extended(route.success, pieces);
    const headers = Object.fromEntries(
      Object.entries(operation.request?.headers ?? {}).flatMap(([name, template]) => {
        const filled = optional(template);
        return filled === undefined ? [] : [[name.toLowerCase(), filled] as const];
      }),
    );
    const declared = operation.request?.body;
    const body: RecordedBody | undefined =
      declared?.kind === "json"
        ? { kind: "json", value: json(declared.value) ?? null }
        : declared?.kind === "form"
          ? { kind: "form", fields: Object.entries(declared.fields).flatMap(([name, template]) => { const filled = optional(template); return filled === undefined ? [] : [{ name, value: filled }]; }) }
          : undefined;
    return Result.succeed({ method: operation.method, url: url.href, headers, body });
  } catch (error) {
    if (error instanceof Missing) return Result.fail({ _tag: "MissingSlot", slot: error.slot });
    throw error;
  }
};

export const caseRepeats = (headers: Readonly<Record<string, string>> = {}) => {
  const first = new Map<string, string>();
  return Object.keys(headers).flatMap((name) => {
    const earlier = first.get(name.toLowerCase());
    if (earlier === undefined) first.set(name.toLowerCase(), name);
    return earlier === undefined ? [] : [{ name, reason: `the header ${name} repeats the header ${earlier}, since header names ignore letter case` }];
  });
};

export const sameJson = (left: Json, right: Json) => canonicalJson(left) === canonicalJson(right);

const isTuple = (piece: string) => /^[^=]*=\(/u.test(piece);
const entryOf = (piece: string) => [...new URLSearchParams(piece)];

const sameQuery = (expected: ReadonlyArray<string>, observed: ReadonlyArray<string>) =>
  expected.length === observed.length &&
  observed.every((piece, index) => {
    const recorded = expected[index] ?? "";
    return isTuple(piece) || isTuple(recorded) ? recorded === piece : sameJson(entryOf(recorded), entryOf(piece));
  });

export const sameUrl = (expected: string, observed: string) => {
  if (!URL.canParse(expected)) return false;
  const left = new URL(expected);
  const right = new URL(observed);
  return left.origin === right.origin && left.pathname === right.pathname && sameQuery(piecesOf(left), piecesOf(right));
};

const sameHeaders = (expected: Readonly<Record<string, string>>, observed: Readonly<Record<string, string>>) =>
  sameJson(Object.fromEntries(Object.entries(expected).map(([name, value]) => [name.toLowerCase(), value])), observed);

const sameBody = (expected: RecordedBody | undefined, observed: RecordedBody | undefined) => {
  if (expected === undefined || observed === undefined) return expected === observed;
  if (expected.kind === "json" && observed.kind === "json") return sameJson(expected.value, observed.value);
  if (expected.kind === "form" && observed.kind === "form") return sameJson(expected.fields.map(({ name, value }) => [name, value]), observed.fields.map(({ name, value }) => [name, value]));
  return false;
};

export const matches = (expected: RecordedRequest, observed: ConcreteRequest) =>
  expected.method === observed.method && sameUrl(expected.url, observed.url) && sameHeaders(expected.headers ?? {}, observed.headers) && sameBody(expected.body, observed.body);
