import { JsonSchema, Record, Schema } from "effect";
import { catalog } from "./errors.ts";

const Name = Schema.String.check(Schema.isBetweenCodePoints(1, 128)).annotate({ identifier: "Name" });

const Count = Schema.Finite.check(Schema.isMultipleOf(1, { toJsonSchema: () => ({ type: "integer" }) }), Schema.isGreaterThanOrEqualTo(0)).annotate({
  identifier: "Count",
});

const Calls = Count.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ identifier: "Calls" });

const Day = Schema.String.check(Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u)).annotate({ identifier: "Day" });

const Outcome = Schema.Literals(["ok", ...Record.keys(catalog)]).annotate({ identifier: "Outcome" });

const VoluntaryCount = Schema.Struct({
  tool: Name,
  integration: Schema.optionalKey(Name),
  client: Name,
  duration: Schema.Struct({ day: Day, total_ms: Count }),
  bytes: Schema.Struct({ request: Count, response: Count }),
  status: Schema.Struct({ outcome: Outcome, calls: Calls }),
}).annotate({ title: "Voluntary count" });

export type VoluntaryCount = typeof VoluntaryCount.Type;

const strict = { onExcessProperty: "error" } as const;

export const decodeVoluntaryCount = Schema.decodeUnknownExit(VoluntaryCount, strict);

export const voluntaryCountJsonSchema = () => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(VoluntaryCount, strict);
  return { $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12, ...schema, $defs: definitions };
};
