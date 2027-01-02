import { type Node, parsed } from "@ownmcp.dev/core/json-text";
import type { CustodianUnavailable } from "@ownmcp.dev/core/redact";
import { Effect, Option, Schema } from "effect";
import type { ObservedBody } from "./body.ts";
import { keptAnswers, keptHeaders } from "./headers.ts";
import { isMark, type Marks } from "./marks.ts";
import { cutMark, outlining } from "./outline.ts";
import type { StoredEntry } from "./taught.ts";

export interface Keeping {
  readonly marks: Marks;
  readonly isUsed: (name: string) => boolean;
}

const Fields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));
const Headers = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)));
const Names = Schema.decodeUnknownOption(Schema.Array(Schema.String));

const floor = 8;

const fieldsIn = (detail: unknown) => Option.getOrElse(Fields(detail), (): Readonly<Record<string, unknown>> => ({}));

const only = (detail: unknown, names: ReadonlyArray<string>) => Object.fromEntries(Object.entries(fieldsIn(detail)).filter(([name, value]) => names.includes(name) && value !== undefined));

const ofRequest = ["reference", "evidence", "positions", "until", "kind", "size", "redirectedFrom", "failed", "method", "status"];

const ofCookie = ["by", "change", "request", "expires", "httpOnly", "reasons"];

export const namesOnly = ({ marks, isUsed }: Keeping) => {
  const markOf = (value: string) => (isMark(value) ? value : value.length < floor ? "[value:short]" : `[value:${marks.of(value)}]`);
  const named = (name: string) => (isMark(name) || isUsed(name) ? name : markOf(name));
  const partOf = (part: string) => (isMark(part) ? part : `[${marks.of(`path\0${part}`).replace(/^[^:]+/u, "path")}]`);
  const outline = outlining({ nameOf: (name) => Effect.succeed(named(name)), hostOf: (host) => Effect.succeed(host), partOf, markOf });

  const bodyOf = (body: ObservedBody): Effect.Effect<ObservedBody, CustodianUnavailable> => {
    if (!("text" in body)) return Effect.succeed(body);
    const isCut = body.state === "cut" || body.text.endsWith(cutMark);
    const held = body.text.endsWith(cutMark) ? body.text.slice(0, -cutMark.length) : body.text;
    const type = parsed(held) === undefined && /^[^\s=&]+=[^\s]*$/u.test(held) ? "application/x-www-form-urlencoded" : undefined;
    return Effect.map(outline.ofBody(held, type), (text): ObservedBody => {
      if (text === undefined) return { state: "unsupported" };
      return { state: "outline", text: (isCut && !text.endsWith(cutMark) ? `${text}${cutMark}` : text) as typeof body.text };
    });
  };

  const addressOf = (address: unknown) => (typeof address === "string" ? Effect.map(outline.ofAddress(address), (copy) => copy ?? null) : Effect.succeed(null));

  const headersOf = (written: unknown) =>
    Option.match(Headers(written), {
      onNone: () => null,
      onSome: (sides) => Object.fromEntries(Object.entries(sides).map(([side, headers]) => [side, Object.fromEntries(Object.entries(headers).map(([name, value]) => [keptHeaders.has(name.toLowerCase()) || keptAnswers.has(name.toLowerCase()) ? name : named(name), markOf(value)]))])),
    });

  const detailOf = (kind: string, detail: unknown): Effect.Effect<unknown, CustodianUnavailable> =>
    Effect.gen(function* () {
      const fields = fieldsIn(detail);
      switch (kind) {
        case "source":
        case "observed":
        case "outcome":
          return detail;
        case "request":
          return { ...only(detail, ofRequest), address: yield* addressOf(fields["address"]), headers: headersOf(fields["headers"]), ...Option.match(Names(fields["cookies"]), { onNone: () => ({}), onSome: (cookies) => ({ cookies: cookies.map(named) }) }) };
        case "cookie":
          return { ...only(detail, ofCookie), ...Object.fromEntries(["name", "value", "domain", "path"].flatMap((name) => (typeof fields[name] === "string" ? [[name, name === "name" ? named(fields[name]) : markOf(fields[name])]] : []))) };
        case "navigate":
          return { address: yield* addressOf(fields["address"]) };
        default: {
          const role = fields["role"];
          const { role: _role, ...others } = fields;
          const shape: Node | undefined = parsed(JSON.stringify(others));
          const copy = shape === undefined ? undefined : parsed(yield* outline.ofNode(shape));
          return { ...(typeof role === "string" && /^[a-z]{1,32}$/u.test(role) ? { role } : {}), ...fieldsIn(copy) };
        }
      }
    });

  return ({ kind, detail, sent, received }: StoredEntry): Effect.Effect<StoredEntry, CustodianUnavailable> =>
    Effect.gen(function* () {
      return { kind, detail: yield* detailOf(kind, detail), ...(sent === undefined ? {} : { sent: yield* bodyOf(sent) }), ...(received === undefined ? {} : { received: yield* bodyOf(received) }) };
    });
};
