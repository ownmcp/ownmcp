import { Result } from "effect";
import type { RecordedBody, RecordedRequest } from "./cases.ts";
import type { Operation } from "./document.ts";
import type { Json } from "./source.ts";

export interface ConcreteRequest {
  readonly method: Operation["method"];
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: RecordedBody | undefined;
}

export type BuildFailure = { readonly _tag: "MissingSlot"; readonly slot: string } | { readonly _tag: "OriginLeft"; readonly url: string };

const whole = /^\{([^{}]*)\}$/u;
const embedded = /\{([^{}]*)\}/gu;

class Missing {
  constructor(readonly slot: string) {}
}

const textOf = (value: Json) => (typeof value === "string" ? value : JSON.stringify(value));

export const buildRequest = (operation: Operation, origin: string, valueOf: (slot: string) => Json | undefined): Result.Result<ConcreteRequest, BuildFailure> => {
  const fill = (template: string, encode: (text: string) => string = (text) => text) =>
    template.replaceAll(embedded, (_, slot: string) => {
      const value = valueOf(slot);
      if (value === undefined) throw new Missing(slot);
      return encode(textOf(value));
    });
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
  try {
    const url = new URL(fill(operation.path, encodeURIComponent), origin);
    if (url.origin !== new URL(origin).origin) return Result.fail({ _tag: "OriginLeft", url: url.href });
    for (const { name, value } of operation.request?.query ?? []) {
      const filled = optional(value);
      if (filled !== undefined) url.searchParams.append(name, filled);
    }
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

const canonicalJson = (value: Json): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  return `{${Object.entries(value)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, item]) => `${JSON.stringify(name)}:${canonicalJson(item)}`)
    .join(",")}}`;
};

export const sameJson = (left: Json, right: Json) => canonicalJson(left) === canonicalJson(right);

const sameUrl = (expected: string, observed: string) => {
  if (!URL.canParse(expected)) return false;
  const left = new URL(expected);
  const right = new URL(observed);
  return left.origin === right.origin && left.pathname === right.pathname && sameJson([...left.searchParams], [...right.searchParams]);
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
