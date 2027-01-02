import { Schema } from "effect";
import type { Json } from "./source.ts";

export const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u));
export const ToolName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u));
export const StateName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u));
export const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const InputSlot = Schema.Struct({
  from: Schema.Literal("input"),
  field: Schema.String,
  map: Schema.optionalKey(Schema.Record(Schema.String, Schema.String).annotate({ description: "The text that the site expects for each value of the input. An enum has an entry for every value. A value without an entry is left out." })),
  as: Schema.optionalKey(Schema.Literals(["list", "commas"]).annotate({ description: "list writes one value or an array as a JSON array, commas joins the values with commas." })),
  otherwise: Schema.optionalKey(Schema.String.annotate({ description: "The text that is sent when the input is left out. Without it, the query entry is left out." })),
});
export type InputSlot = typeof InputSlot.Type;

export const LookupSlot = Schema.Struct({
  from: Schema.Literal("lookup"),
  field: Schema.String,
  without: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: "The start of the value that is cut off, such as urn:li:person:." })),
  as: InputSlot.fields.as,
});
export type LookupSlot = typeof LookupSlot.Type;

export const InputOperand = Schema.Struct({ from: Schema.Literal("input"), field: Schema.String, map: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)), otherwise: Schema.optionalKey(Schema.Json.annotate({ description: "The value that is compared when the input is left out." })) });
export type InputOperand = typeof InputOperand.Type;

export type TupleValue = string | { readonly [name: string]: TupleValue } | ReadonlyArray<TupleValue>;
export const TupleValue: Schema.Codec<TupleValue> = Schema.Union([Schema.String, Schema.Record(Name, Schema.suspend((): Schema.Codec<TupleValue> => TupleValue)), Schema.Array(Schema.suspend((): Schema.Codec<TupleValue> => TupleValue))]).annotate({
  identifier: "TupleValue",
  description: "A template, a nested tuple written as (name:value), or an array written as List(value).",
});

export const QueryEntry = Schema.Union([Schema.Struct({ name: Schema.NonEmptyString, value: Schema.String }), Schema.Struct({ name: Schema.NonEmptyString, tuple: Schema.Record(Name, TupleValue) })]);
export type QueryEntry = typeof QueryEntry.Type;

export type JsonObject = { readonly [name: string]: Json };

export const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

export const declaredOf = (schema: Json) => (isObject(schema) && isObject(schema["properties"]) ? Object.keys(schema["properties"]) : []);

export const requiredOf = (schema: Json) => (isObject(schema) && Array.isArray(schema["required"]) ? schema["required"].filter((name): name is string => typeof name === "string") : []);

const own = <V>(record: { readonly [name: string]: V }, name: string): V | undefined => (Object.hasOwn(record, name) ? record[name] : undefined);

export const mapKeyOf = (value: Json) => (typeof value === "string" ? value : JSON.stringify(value));

export const operandValueOf = ({ field, map, otherwise }: InputOperand, input: JsonObject): Json | undefined => {
  const value = own(input, field);
  if (value === undefined) return otherwise;
  return map === undefined ? value : own(map, mapKeyOf(value));
};

export const slotValueOf = (slot: InputSlot, input: JsonObject): Json | undefined => {
  const value = own(input, slot.field);
  const { map, as } = slot;
  const coded = (item: Json): ReadonlyArray<Json> => {
    const code = map === undefined ? item : own(map, mapKeyOf(item));
    return code === undefined ? [] : [code];
  };
  if (value === undefined) return slot.otherwise;
  if (map === undefined && as === undefined) return value;
  const values = (Array.isArray(value) ? (value as ReadonlyArray<Json>) : [value]).flatMap(coded);
  if (values.length === 0) return slot.otherwise;
  return as === undefined ? (Array.isArray(value) ? values : values[0]) : listed(values, as);
};

const listed = (values: ReadonlyArray<Json>, as: "list" | "commas"): Json => (as === "list" ? values.map(mapKeyOf) : values.map(mapKeyOf).join(","));

export const lookupValueOf = ({ field, without = "", as }: LookupSlot, found: JsonObject | undefined): Json | undefined => {
  const value = found === undefined ? undefined : own(found, field);
  if (typeof value !== "string" || !value.startsWith(without) || value === without) return undefined;
  const cut = value.slice(without.length);
  return as === undefined ? cut : listed([cut], as);
};
