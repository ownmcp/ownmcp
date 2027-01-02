import { catalog, pointerOf } from "@ownmcp.dev/contracts/errors";
import { Record, Result, Schema, SchemaIssue } from "effect";
import { PressRead, pressStates } from "./change.ts";
import { changes, type CompiledRecipe, HttpStatus, type Refusals, taskFor, tasksOf, translateInput } from "./document.ts";
import { isObject, toolInputOf } from "./input.ts";
import { PageRead } from "./page.ts";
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

const Visit = Schema.Struct({ url: Schema.String, number: Schema.optionalKey(Schema.Int) });

const pageExchanges = [
  Schema.Struct({ page: Visit, read: PageRead }),
  Schema.Struct({ page: Visit, absent: Schema.Literal(true) }),
  Schema.Struct({ page: Visit, failed: ErrorClass }),
] as const;
export type PageExchange = (typeof pageExchanges)[number]["Type"];

const pressExchanges = [Schema.Struct({ press: Visit, did: Schema.optionalKey(PressRead.annotate({ description: "What the page showed after the press. Without it, the answer was lost after the press." })) }), Schema.Struct({ press: Visit, failed: ErrorClass })] as const;
export type PressExchange = (typeof pressExchanges)[number]["Type"];

const exchangeForms = [Exchange, ...pageExchanges, ...pressExchanges] as const;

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
  unique: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  exchanges: Schema.Array(Schema.Union(exchangeForms)),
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
  const refusalsOf = (issue: SchemaIssue.Issue, above: ReadonlyArray<string | number> = []) => located(issue).issues.map(({ path = [], message }) => refusalAt([...above, ...path.map((key) => String(typeof key === "object" ? key.key : key))], message));
  return { refusalAt, refusalsOf, failed };
};

export const decodedFile = <S extends Schema.ConstraintDecoder<unknown>>(name: string, schema: S, onExcessProperty: "error" | "ignore" = "error") => {
  const decode = Schema.decodeUnknownResult(schema);
  const { refusalsOf, failed } = fileRefusals(name);
  return (bytes: Uint8Array): Result.Result<S["Type"], Refusals> => {
    const source = checkSource(bytes);
    if (Result.isFailure(source)) return failed(source.failure.map(({ kind, place }) => ({ declaration: name, field: "", pointer: place.pointer, reason: `${kind} at line ${place.line}, column ${place.column}` })));
    const decoded = decode(source.success, { errors: "all", onExcessProperty });
    if (Result.isSuccess(decoded)) return Result.succeed(decoded.success);
    return failed(refusalsOf(decoded.failure.issue));
  };
};

const decode = decodedFile("cases", ReplayCases);
const { refusalAt, refusalsOf, failed } = fileRefusals("cases");

const closestForms = (exchange: Json) => {
  const shared = exchangeForms.map((form) => ({ form, count: isObject(exchange) ? Object.keys(exchange).filter((key) => Object.hasOwn(form.fields, key)).length : 0 }));
  const most = Math.max(...shared.map(({ count }) => count));
  return shared.filter(({ count }) => count === most).map(({ form }) => form);
};

const exchangeAt = /^(\/cases\/(\d+)\/exchanges\/(\d+))(?:\/|$)/u;

const ofClosestForm = (bytes: Uint8Array, refusals: Refusals): ReadonlyArray<Refusal> => {
  const source = Result.getOrUndefined(checkSource(bytes));
  const seen = new Set<string>();
  return refusals.flatMap((refusal) => {
    const [, above, at, position] = exchangeAt.exec(refusal.pointer) ?? [];
    const exchange = ["cases", at, "exchanges", position].reduce<Json | undefined>((value, key) => (key === undefined ? undefined : isObject(value) ? value[key] : Array.isArray(value) ? value[Number(key)] : undefined), source);
    if (above === undefined || exchange === undefined) return [refusal];
    if (seen.has(above)) return [];
    seen.add(above);
    return closestForms(exchange).flatMap((form) => Result.match(Schema.decodeUnknownResult(form)(exchange, { errors: "all", onExcessProperty: "error" }), { onSuccess: () => [], onFailure: ({ issue }) => refusalsOf(issue, ["cases", Number(at), "exchanges", Number(position)]) }));
  });
};

export const validateCases = (bytes: Uint8Array, recipe: CompiledRecipe): Result.Result<ReplayCases, Refusals> => {
  const decoded = decode(bytes);
  if (Result.isFailure(decoded)) return failed(ofClosestForm(bytes, decoded.failure));
  const refusals: Refusal[] = [];
  const seen = new Set<string>();
  const typedWrite = (tool: string) => {
    const task = Object.hasOwn(recipe.document.tools, tool) ? recipe.document.tools[tool]?.task : undefined;
    return task !== undefined && changes(recipe.document, task);
  };
  const pressed = (tools: ReadonlyArray<string>) =>
    tools.flatMap((tool) => (Object.hasOwn(recipe.document.tools, tool) ? [recipe.document.tools[tool]] : [])).flatMap((tool) => (tool === undefined ? [] : tasksOf(tool))).flatMap((task) => (task.kind === "press" ? (recipe.presses.get(task.press)?.declaration ?? []) : []));
  decoded.success.cases.forEach((replayCase, index) => {
    if (!Object.hasOwn(recipe.document.tools, replayCase.tool)) refusals.push(refusalAt(["cases", index, "tool"], `the recipe declares no tool ${replayCase.tool}`));
    if (typedWrite(replayCase.tool) && replayCase.expect.write === undefined) refusals.push(refusalAt(["cases", index, "expect", "write"], `a case of ${replayCase.tool} states its write outcome`));
    (replayCase.then ?? []).forEach((call, position) => {
      const tool = call.tool ?? replayCase.tool;
      if (!Object.hasOwn(recipe.document.tools, tool)) refusals.push(refusalAt(["cases", index, "then", position, "tool"], `the recipe declares no tool ${tool}`));
      if (call.follow === true && call.continuation !== undefined) refusals.push(refusalAt(["cases", index, "then", position, "follow"], "a call follows the previous continuation or names one, not both"));
      if (typedWrite(tool) && call.expect.write === undefined) refusals.push(refusalAt(["cases", index, "then", position, "expect", "write"], `a call of ${tool} states its write outcome`));
    });
    replayCase.exchanges.forEach((recorded, exchange) => {
      if ("press" in recorded && "did" in recorded && recorded.did !== undefined) {
        const { state, fields } = recorded.did;
        const presses = pressed([replayCase.tool, ...(replayCase.then ?? []).flatMap(({ tool }) => tool ?? [])]);
        const states = new Set(presses.flatMap(pressStates));
        if (!states.has(state)) refusals.push(refusalAt(["cases", index, "exchanges", exchange, "did", "state"], `the press ends with one of ${[...states].join(", ")}`));
        if (fields !== undefined && presses.every(({ form }) => form === undefined)) refusals.push(refusalAt(["cases", index, "exchanges", exchange, "did", "fields"], "the press opens no form"));
      }
      if (!("request" in recorded)) return;
      const { request, reply } = recorded;
      for (const { name, reason } of caseRepeats(request.headers)) refusals.push(refusalAt(["cases", index, "exchanges", exchange, "request", "headers", name], reason));
      for (const { name, reason } of caseRepeats(reply?.headers)) refusals.push(refusalAt(["cases", index, "exchanges", exchange, "reply", "headers", name], reason));
    });
    const key = `${replayCase.tool}/${replayCase.id}`;
    if (seen.has(key)) refusals.push(refusalAt(["cases", index, "id"], `the id ${replayCase.id} appears twice for the tool ${replayCase.tool}`));
    seen.add(key);
  });
  for (const [tool, declared] of Object.entries(recipe.document.tools)) {
    const { inputDependent = [] } = declared;
    const results = decoded.success.cases.flatMap((replayCase) => {
      const input = Result.flatMap(translateInput(declared, replayCase.input), (translated) => toolInputOf(recipe, taskFor(declared, translated), translated));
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
