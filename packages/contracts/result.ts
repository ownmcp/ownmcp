import { Schema } from "effect";
import { Origin } from "./errors.ts";

const pair = <const O extends string, const R extends readonly [string, ...Array<string>]>(outcome: O, retry: R) =>
  Schema.Struct({ outcome: Schema.Literal(outcome), retry: Schema.Literals(retry) });

export const WriteResult = Schema.Union([
  pair("not_sent", ["as_is", "never"]),
  pair("maybe_committed", ["check_first"]),
  pair("committed", ["never"]),
  pair("rejected", ["as_is", "never"]),
]);

export type WriteResult = typeof WriteResult.Type;

export const Kind = Schema.Literals(["callInput", "externalText", "providerState", "engineStatus", "engineAdvice", "unknown"]);

export type Kind = typeof Kind.Type;

export const Attributed = <S extends Schema.Top>(value: S) => Schema.Struct({ kind: Kind, origin: Origin, value });
