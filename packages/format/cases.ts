import { catalog, pointerOf } from "@ownmcp.dev/contracts/errors";
import { Record, Result, Schema, SchemaIssue } from "effect";
import { type CompiledRecipe, HttpStatus, type Refusals, rolesOf, translateInput } from "./document.ts";
import { isObject, toolInputOf } from "./input.ts";
import type { Refusal } from "./profile.ts";
import { caseRepeats, sameJson } from "./request.ts";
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

const replyHead = {
  status: HttpStatus,
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  redirect: Schema.optionalKey(Schema.String),
};

export const RecordedReply = Schema.Union([Schema.Struct({ ...replyHead, json: Schema.Json }), Schema.Struct({ ...replyHead, text: Schema.String }), Schema.Struct(replyHead)]);
export type RecordedReply = typeof RecordedReply.Type;

const Exchange = Schema.Struct({
  request: RecordedRequest,
  reply: Schema.optionalKey(RecordedReply),
  repeat: Schema.optionalKey(RecordedReply.annotate({ description: "The reply of the site to the same write sent a second time after the site applied it. Chrome sends a write again when it loses the connection before the reply. A repeat that counts as committed must give the same result as the reply. Include the id that the site assigns, such as the id of a message, in the output of the operation: without it, the test cannot see a second message." })),
});
export type Exchange = typeof Exchange.Type;

export const ErrorClass = Schema.Literals(Record.keys(catalog));

export const WriteState = Schema.Literals(["committed", "rejected", "not_sent", "maybe_committed"]);
export type WriteState = typeof WriteState.Type;

export const Expectation = Schema.Union([
  Schema.Struct({ result: Schema.Json, write: Schema.optionalKey(WriteState) }),
  Schema.Struct({ error: ErrorClass, write: Schema.optionalKey(WriteState) }),
]);
export type Expectation = typeof Expectation.Type;

export const Generation = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

export const Binding = Schema.Struct({
  account: Schema.optionalKey(Schema.String),
  device: Schema.optionalKey(Schema.String),
  generation: Schema.optionalKey(Generation),
  subject: Schema.optionalKey(Schema.String),
});
export type Binding = typeof Binding.Type;

export const Coverage = Schema.Struct({
  operation: Schema.String,
  scope: Schema.Literals(["account", "thread"]),
  filter: Schema.Record(Schema.String, Schema.Json),
  order: Schema.String,
  account: Schema.String,
  generation: Schema.Int,
  identities: Schema.Array(Schema.Json),
});
export type Coverage = typeof Coverage.Type;

export const Call = Schema.Struct({
  tool: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.Json),
  continuation: Schema.optionalKey(Schema.String),
  follow: Schema.optionalKey(Schema.Literal(true)),
  binding: Schema.optionalKey(Binding),
  expect: Expectation,
});
export type Call = typeof Call.Type;

export const ReplayCase = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u)),
  tool: Schema.String,
  input: Schema.Json,
  continuation: Schema.optionalKey(Schema.String),
  cookies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  binding: Schema.optionalKey(Binding),
  expect: Expectation,
  then: Schema.optionalKey(Schema.Array(Call)),
  coverage: Schema.optionalKey(Schema.Array(Coverage)),
  exchanges: Schema.Array(Exchange),
});
export type ReplayCase = typeof ReplayCase.Type;

export const ReplayCases = Schema.Struct({
  format: Schema.Literal(casesFormat),
  version: Schema.Literal(casesVersion),
  cases: Schema.Array(ReplayCase),
}).annotate({ identifier: "ReplayCases" });
export type ReplayCases = typeof ReplayCases.Type;

const located = SchemaIssue.makeFormatterStandardSchemaV1();

export const fileRefusals = (name: string) => {
  const refusalAt = (path: ReadonlyArray<string | number>, reason: string): Refusal => ({
    declaration: path.length <= 1 ? name : path.slice(0, Math.min(path.length - 1, 2)).join("."),
    field: String(path.at(-1) ?? ""),
    pointer: pointerOf(path),
    reason,
  });
  const failed = (refusals: ReadonlyArray<Refusal>): Result.Result<never, Refusals> => {
    const [first, ...rest] = refusals;
    return Result.fail([first ?? refusalAt([], `the ${name} file does not match format version 1`), ...rest]);
  };
  return { refusalAt, failed };
};

export const decodedFile = <S extends Schema.ConstraintDecoder<unknown>>(name: string, schema: S, onExcessProperty: "error" | "ignore" = "error") => {
  const decode = Schema.decodeUnknownResult(schema);
  const { refusalAt, failed } = fileRefusals(name);
  return (bytes: Uint8Array): Result.Result<S["Type"], Refusals> => {
    const source = checkSource(bytes);
    if (Result.isFailure(source)) return failed(source.failure.map(({ kind, place }) => ({ declaration: name, field: "", pointer: place.pointer, reason: `${kind} at line ${place.line}, column ${place.column}` })));
    const decoded = decode(source.success, { errors: "all", onExcessProperty });
    if (Result.isSuccess(decoded)) return Result.succeed(decoded.success);
    return failed(located(decoded.failure.issue).issues.map(({ path = [], message }) => refusalAt(path.map((key) => String(typeof key === "object" ? key.key : key)), message)));
  };
};

const decode = decodedFile("cases", ReplayCases);
const { refusalAt, failed } = fileRefusals("cases");

export const validateCases = (bytes: Uint8Array, recipe: CompiledRecipe): Result.Result<ReplayCases, Refusals> => {
  const decoded = decode(bytes);
  if (Result.isFailure(decoded)) return decoded;
  const refusals: Refusal[] = [];
  const seen = new Set<string>();
  const typedWrite = (tool: string) => {
    const task = Object.hasOwn(recipe.document.tools, tool) ? recipe.document.tools[tool]?.task : undefined;
    return task !== undefined && rolesOf(task).some(([, id]) => recipe.operations.get(id)?.declaration.effect === "write");
  };
  decoded.success.cases.forEach((replayCase, index) => {
    if (!Object.hasOwn(recipe.document.tools, replayCase.tool)) refusals.push(refusalAt(["cases", index, "tool"], `the recipe declares no tool ${replayCase.tool}`));
    if (typedWrite(replayCase.tool) && replayCase.expect.write === undefined) refusals.push(refusalAt(["cases", index, "expect", "write"], `a case of ${replayCase.tool} states its write outcome`));
    (replayCase.then ?? []).forEach((call, position) => {
      const tool = call.tool ?? replayCase.tool;
      if (!Object.hasOwn(recipe.document.tools, tool)) refusals.push(refusalAt(["cases", index, "then", position, "tool"], `the recipe declares no tool ${tool}`));
      if (call.follow === true && call.continuation !== undefined) refusals.push(refusalAt(["cases", index, "then", position, "follow"], "a call follows the previous continuation or names one, not both"));
      if (typedWrite(tool) && call.expect.write === undefined) refusals.push(refusalAt(["cases", index, "then", position, "expect", "write"], `a call of ${tool} states its write outcome`));
    });
    replayCase.exchanges.forEach(({ request, reply }, exchange) => {
      for (const { name, reason } of caseRepeats(request.headers)) refusals.push(refusalAt(["cases", index, "exchanges", exchange, "request", "headers", name], reason));
      for (const { name, reason } of caseRepeats(reply?.headers)) refusals.push(refusalAt(["cases", index, "exchanges", exchange, "reply", "headers", name], reason));
    });
    const key = `${replayCase.tool}/${replayCase.id}`;
    if (seen.has(key)) refusals.push(refusalAt(["cases", index, "id"], `the id ${replayCase.id} appears twice for the tool ${replayCase.tool}`));
    seen.add(key);
  });
  for (const [tool, declared] of Object.entries(recipe.document.tools)) {
    const { task, inputDependent = [] } = declared;
    const results = decoded.success.cases.flatMap((replayCase) => {
      const input = Result.flatMap(translateInput(declared, replayCase.input), (translated) => toolInputOf(recipe, task, translated));
      return replayCase.tool === tool && "result" in replayCase.expect && Result.isSuccess(input) ? [{ input: input.success, result: replayCase.expect.result }] : [];
    });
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
