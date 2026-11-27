import { JsonSchema, Record, Schema, Struct, Tuple } from "effect";
import { catalog } from "./errors.ts";

type ErrorClass = keyof typeof catalog;

type CodeOf<C extends ErrorClass> = (typeof catalog)[C]["code"];

const Name = Schema.String.check(Schema.isBetweenCodePoints(1, 128)).annotate({ identifier: "Name" });

const Count = Schema.Finite.check(Schema.isMultipleOf(1, { toJsonSchema: () => ({ type: "integer" }) }), Schema.isGreaterThanOrEqualTo(0)).annotate({
  identifier: "Count",
});

const call = {
  integration: Schema.optionalKey(Name),
  integration_version: Schema.optionalKey(Name),
  tool: Name,
  client_family: Name,
  client_version_line: Name,
  protocol_era: Schema.Literals(["session", "2026-07-28"]).annotate({ identifier: "ProtocolEra" }),
  duration_ms: Count,
  request_bytes: Count,
  response_bytes: Count,
  time: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u)).annotate({ identifier: "Time" }),
  diagnostic_id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)).annotate({ identifier: "DiagnosticId" }),
};

const failureOf = <C extends ErrorClass>(errorClass: C) =>
  Schema.Struct({
    ...call,
    status: Schema.Literal("error"),
    error_class: Schema.Literal(errorClass),
    error_code: Schema.Literal<CodeOf<C>>(catalog[errorClass].code),
    failed_step: Schema.optionalKey(Name),
  });

type FailureOf<C> = C extends ErrorClass ? ReturnType<typeof failureOf<C>> : never;

interface Failure extends Struct.Lambda {
  <C extends ErrorClass>(errorClass: C): ReturnType<typeof failureOf<C>>;
  readonly "~lambda.out": FailureOf<this["~lambda.in"]>;
}

const UsageEvent = Schema.Union([
  Schema.Struct({ ...call, status: Schema.Literal("ok") }),
  ...Tuple.map(Record.keys(catalog), Struct.lambda<Failure>(failureOf)),
]).annotate({ title: "Usage event" });

export type UsageEvent = typeof UsageEvent.Type;

const strict = { onExcessProperty: "error" } as const;

export const decodeUsageEvent = Schema.decodeUnknownExit(UsageEvent, strict);

export const usageEventJsonSchema = () => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(UsageEvent, strict);
  return { $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12, ...schema, $defs: definitions };
};
