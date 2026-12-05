import { catalog, pointerOf } from "@ownmcp/contracts/errors";
import { Record, Result, Schema, SchemaIssue } from "effect";
import type { CompiledRecipe, Refusals } from "./document.ts";
import type { Refusal } from "./profile.ts";
import { sameJson } from "./request.ts";
import { checkSource, type Json } from "./source.ts";

export const casesFormat = "ownmcp.cases";
export const casesVersion = 1;

const Fields = Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }));

export const RecordedBody = Schema.Union([Schema.Struct({ kind: Schema.Literal("json"), value: Schema.Json }), Schema.Struct({ kind: Schema.Literal("form"), fields: Fields })]).pipe(
  Schema.toTaggedUnion("kind"),
);
export type RecordedBody = typeof RecordedBody.Type;

export const RecordedRequest = Schema.Struct({
  method: Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  url: Schema.String,
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  body: Schema.optionalKey(RecordedBody),
});
export type RecordedRequest = typeof RecordedRequest.Type;

export const RecordedReply = Schema.Struct({
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  json: Schema.optionalKey(Schema.Json),
  text: Schema.optionalKey(Schema.String),
});
export type RecordedReply = typeof RecordedReply.Type;

export const ErrorClass = Schema.Literals(Record.keys(catalog));

export const Expectation = Schema.Union([Schema.Struct({ result: Schema.Json }), Schema.Struct({ error: ErrorClass })]);
export type Expectation = typeof Expectation.Type;

export const ReplayCase = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u)),
  tool: Schema.String,
  input: Schema.Json,
  continuation: Schema.optionalKey(Schema.String),
  cookies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  expect: Expectation,
  exchanges: Schema.Array(Schema.Struct({ request: RecordedRequest, reply: RecordedReply })),
});
export type ReplayCase = typeof ReplayCase.Type;

export const ReplayCases = Schema.Struct({
  format: Schema.Literal(casesFormat),
  version: Schema.Literal(casesVersion),
  cases: Schema.Array(ReplayCase),
}).annotate({ identifier: "ReplayCases" });
export type ReplayCases = typeof ReplayCases.Type;

const located = SchemaIssue.makeFormatterStandardSchemaV1();
const isObject = (value: Json): value is { readonly [name: string]: Json } => typeof value === "object" && value !== null && !Array.isArray(value);
const decode = Schema.decodeUnknownResult(ReplayCases);

const refusalAt = (path: ReadonlyArray<string | number>, reason: string): Refusal => ({
  declaration: path.length <= 1 ? "cases" : path.slice(0, Math.min(path.length - 1, 2)).join("."),
  field: String(path.at(-1) ?? ""),
  pointer: pointerOf(path),
  reason,
});

const failed = (refusals: ReadonlyArray<Refusal>): Result.Result<never, Refusals> => {
  const [first, ...rest] = refusals;
  return Result.fail([first ?? refusalAt([], "the cases file does not match format version 1"), ...rest]);
};

export const validateCases = (bytes: Uint8Array, recipe: CompiledRecipe): Result.Result<ReplayCases, Refusals> => {
  const source = checkSource(bytes);
  if (Result.isFailure(source)) return failed(source.failure.map(({ kind, place }) => ({ declaration: "cases", field: "", pointer: place.pointer, reason: `${kind} at line ${place.line}, column ${place.column}` })));
  const decoded = decode(source.success, { errors: "all", onExcessProperty: "error" });
  if (Result.isFailure(decoded)) return failed(located(decoded.failure.issue).issues.map(({ path = [], message }) => refusalAt(path.map((key) => String(typeof key === "object" ? key.key : key)), message)));
  const refusals: Refusal[] = [];
  const seen = new Set<string>();
  decoded.success.cases.forEach((replayCase, index) => {
    if (!Object.hasOwn(recipe.document.tools, replayCase.tool)) refusals.push(refusalAt(["cases", index, "tool"], `the recipe declares no tool ${replayCase.tool}`));
    const key = `${replayCase.tool}/${replayCase.id}`;
    if (seen.has(key)) refusals.push(refusalAt(["cases", index, "id"], `the id ${replayCase.id} appears twice for the tool ${replayCase.tool}`));
    seen.add(key);
    replayCase.exchanges.forEach(({ reply }, exchange) => {
      if (reply.json !== undefined && reply.text !== undefined) refusals.push(refusalAt(["cases", index, "exchanges", exchange, "reply"], "a reply holds json or text, not both"));
    });
  });
  for (const [tool, { inputDependent = [] }] of Object.entries(recipe.document.tools)) {
    const results = decoded.success.cases.flatMap((replayCase) => (replayCase.tool === tool && "result" in replayCase.expect ? [{ input: replayCase.input, result: replayCase.expect.result }] : []));
    for (const field of inputDependent) {
      const fieldOf = (result: Json) => (isObject(result) && Object.hasOwn(result, field) ? result[field] : undefined);
      const evidenced = results.some((left, index) =>
        results.slice(index + 1).some((right) => {
          const [one, other] = [fieldOf(left.result), fieldOf(right.result)];
          return one !== undefined && other !== undefined && !sameJson(left.input, right.input) && !sameJson(one, other);
        }),
      );
      if (!evidenced) refusals.push({ declaration: `tools.${tool}`, field, pointer: "/cases", reason: `${field} of ${tool} depends on the input, so two cases with distinct inputs expect different values of it` });
    }
  }
  return refusals.length === 0 ? Result.succeed(decoded.success) : failed(refusals);
};
