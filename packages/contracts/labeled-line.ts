import { Option, Schema } from "effect";
import { Origin } from "./errors.ts";
import type { Kind } from "./result.ts";

export const FixedLabel = Schema.Literals(["Call input", "External text", "Provider state", "Engine status", "Engine advice", "Unknown source"]);

export type FixedLabel = typeof FixedLabel.Type;

export const labels: { readonly [K in Kind]: FixedLabel } = {
  callInput: "Call input",
  externalText: "External text",
  providerState: "Provider state",
  engineStatus: "Engine status",
  engineAdvice: "Engine advice",
  unknown: "Unknown source",
};

const reserved = new Set(FixedLabel.literals.map((label) => label.toLowerCase()));

export const DeclaredLabel = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/u),
  Schema.isMaxLength(40),
  Schema.makeFilter((label: string) => !reserved.has(label.toLowerCase()) || "a declared label differs from every role label"),
).pipe(Schema.brand("DeclaredLabel"));

export type DeclaredLabel = typeof DeclaredLabel.Type;

export const Label = Schema.Union([FixedLabel, DeclaredLabel]);

export type Label = typeof Label.Type;

const AccountContext = Schema.Struct({ account: Schema.String, author: Schema.optionalKey(Schema.String), origin: Schema.optionalKey(Origin) });

const CallContext = Schema.Struct({ scope: Schema.Literal("call"), origin: Schema.optionalKey(Origin) });

const SupplierContext = Schema.Struct({ origin: Origin });

export const Context = Schema.Union([AccountContext, CallContext, SupplierContext]);

export type Context = typeof Context.Type;

export const Item = Schema.Struct({ label: Label, context: Schema.optionalKey(Context), text: Schema.String });

export type Item = typeof Item.Type;

export type Received = { readonly via: "formatter" | "paste"; readonly text: string };

export type Reading = { readonly provenance: "formatter"; readonly item: Item; readonly cut: boolean } | { readonly provenance: "unknown"; readonly text: string };

export type Limit = { readonly bytes: number; readonly characters?: number };

const mark = "\u2026";

const order = ["scope", "account", "author", "origin", "cut", "text"] as const;

const lineBreaks = /[\u0085\u2028\u2029]/gu;

const json = (value: unknown) => JSON.stringify(value).replace(lineBreaks, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);

const encode = (item: Item, cut: boolean) => {
  if (item.context === undefined && !cut) return `${item.label}: ${json(item.text)}`;
  const fields: Partial<Record<(typeof order)[number], string>> = { ...item.context, ...(cut ? { cut: "end" } : {}), text: item.text };
  return `${item.label}: ${json(Object.fromEntries(order.flatMap((key) => (fields[key] === undefined ? [] : [[key, fields[key]]]))))}`;
};

export const formatLine = (item: Item): string => encode(item, false);

const utf8 = new TextEncoder();

const bytesOf = (text: string) => utf8.encode(text).byteLength;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const excerptLine = (item: Item, limit: Limit): Option.Option<string> => {
  const graphemes = Array.from(segmenter.segment(item.text), ({ segment }) => segment);
  const characters = limit.characters ?? Number.POSITIVE_INFINITY;
  const whole = encode(item, false);
  if (graphemes.length <= characters && bytesOf(whole) <= limit.bytes) return Option.some(whole);
  const clipped = (kept: number) => encode({ ...item, text: graphemes.slice(0, kept).join("") + mark }, true);
  const fits = (kept: number) => bytesOf(clipped(kept)) <= limit.bytes;
  let low = 0;
  let high = Math.min(graphemes.length - 1, characters - 1);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low >= 1 && fits(low) ? Option.some(clipped(low)) : Option.none();
};

const Wire = Schema.fromJsonString(Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]));

const Envelope = Schema.Struct({ cut: Schema.optionalKey(Schema.Literal("end")), text: Schema.String });

const strict = { onExcessProperty: "error" } as const;

const parse = (line: string): Option.Option<{ readonly item: Item; readonly cut: boolean }> => {
  const separator = line.indexOf(": ");
  if (separator < 0) return Option.none();
  return Option.gen(function* () {
    const label = yield* Schema.decodeUnknownOption(Label)(line.slice(0, separator));
    const body = yield* Schema.decodeUnknownOption(Wire)(line.slice(separator + 2));
    if (typeof body === "string") return { item: { label, text: body }, cut: false };
    const { cut, text } = yield* Schema.decodeUnknownOption(Envelope)(body);
    const rest = Object.fromEntries(Object.entries(body).filter(([key]) => key !== "cut" && key !== "text"));
    if (Object.keys(rest).length === 0) return { item: { label, text }, cut: cut !== undefined };
    const context = yield* Schema.decodeUnknownOption(Context)(rest, strict);
    return { item: { label, context, text }, cut: cut !== undefined };
  }).pipe(Option.filter(({ item, cut }) => encode(item, cut) === line));
};

export const readLine = (received: Received): Reading =>
  received.via === "formatter"
    ? Option.match(parse(received.text), {
        onNone: () => ({ provenance: "unknown", text: received.text }),
        onSome: ({ item, cut }) => ({ provenance: "formatter", item, cut }),
      })
    : { provenance: "unknown", text: received.text };
