import { JsonSchema, Record, Schema } from "effect";
import { catalog } from "./errors.ts";

const Name = Schema.String.check(Schema.isBetweenCodePoints(1, 128)).annotate({ identifier: "Name" });

const Count = Schema.Finite.check(Schema.isMultipleOf(1, { toJsonSchema: () => ({ type: "integer" }) }), Schema.isGreaterThanOrEqualTo(0)).annotate({
  identifier: "Count",
});

const Calls = Count.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ identifier: "Calls" });

const Day = Schema.String.check(
  Schema.isPattern(
    /^(\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\d|3[01])|(0[469]|11)-(0[1-9]|[12]\d|30)|02-(0[1-9]|1\d|2[0-8]))|(\d{2}(0[48]|[2468][048]|[13579][26])|([02468][048]|[13579][26])00)-02-29)$/u,
  ),
).annotate({ identifier: "Day" });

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
