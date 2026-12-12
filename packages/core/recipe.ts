import { pointerOf, type ToolResultError } from "@ownmcp/contracts/errors";
import { type CompiledOperation, type CompiledRecipe, type Operand, type RoleName, rolesOf, type Tool, translateInput } from "@ownmcp/format/document";
import { buildRequest, sameJson } from "@ownmcp/format/request";
import { type Body, compileSelector, evaluate, readBody, select } from "@ownmcp/format/selector";
import type { Json } from "@ownmcp/format/source";
import { type SummaryFailure, summarizeTool, type ToolSummary } from "@ownmcp/format/summary";
import { Clock, Effect, Result, Schema } from "effect";
import { type Binding, type Limits, type ReadBinding, retryFallback, type WriteBinding } from "./dispatcher.ts";
import { CommittedUnreadable, type DecodeFailure, OriginDenied, Redirected, Rejected, type Role, SessionChanged, type SessionReply, type SessionRequest, Throttled, UpstreamChanged } from "./executor.ts";

export interface RecipeContext {
  readonly account: string;
  readonly device: string;
  readonly generation: number;
  readonly subject: string | undefined;
}

export type CompileFailure =
  | SummaryFailure
  | { readonly _tag: "OriginsMixed"; readonly tool: string; readonly origins: ReadonlyArray<string> }
  | { readonly _tag: "RoleUnthreaded"; readonly tool: string; readonly role: RoleName; readonly from: RoleName }
  | { readonly _tag: "ConditionMissing"; readonly pointers: readonly [string, ...Array<string>] };

export interface CompiledTools {
  readonly bindings: { readonly [tool: string]: Binding };
  readonly limits: Limits;
}

type JsonObject = { readonly [name: string]: Json };
type Token = { readonly value: Json; readonly request: SessionRequest };
type Refused = "InputInvalid" | "OriginDenied" | "SignedOut";

const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const own = <V>(record: { readonly [name: string]: V } | undefined, name: string): V | undefined => (record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined);
const textOf = (value: Json) => (typeof value === "string" ? value : JSON.stringify(value));
const whole = /^\{([^{}]*)\}$/u;
const declaredOf = (schema: Json) => (isObject(schema) && isObject(schema["properties"]) ? Object.keys(schema["properties"]) : []);

const selected = (body: Body | undefined, fragment: string): Json | undefined => {
  const selector = compileSelector(fragment);
  if (body === undefined || Result.isFailure(selector)) return undefined;
  return Result.getOrUndefined(select(body, selector.success));
};

const refusalOf = (refused: Refused): ToolResultError =>
  refused === "InputInvalid" ? { _tag: "InputInvalid", details: [{ origin: "core", text: "The input does not fit the recipe's request for this tool." }] } : { _tag: refused };

const decoded = (text: string): Result.Result<string, ToolResultError> => {
  try {
    return Result.succeed(decodeURIComponent(text));
  } catch {
    return Result.fail(refusalOf("InputInvalid"));
  }
};

const LinkState = Schema.Struct({ account: Schema.String, device: Schema.String, generation: Schema.Int, input: Schema.Json, cursor: Schema.String });
const decodeLinkState = Schema.decodeUnknownResult(Schema.fromJsonString(LinkState));

export const continuationOf = (operation: string, state: typeof LinkState.Type) => `${operation}:${encodeURIComponent(JSON.stringify(state))}`;

export const compileTools = (recipe: CompiledRecipe, context: RecipeContext, policy: unknown = {}): Result.Result<CompiledTools, CompileFailure> => {
  const { document } = recipe;

  const operationOf = (id: string): CompiledOperation => {
    const operation = recipe.operations.get(id);
    if (operation === undefined) throw new Error(`The compiled recipe holds no operation ${id}.`);
    return operation;
  };

  const qualified = (operation: CompiledOperation) => operation.declaration.subject !== undefined || Object.values(operation.declaration.request?.slots ?? {}).some((slot) => slot.from === "binding");

  const requestOf = (operation: CompiledOperation, input: JsonObject, roles: ReadonlyMap<RoleName, Json>, cursor?: string): Result.Result<SessionRequest, "InputInvalid" | "OriginDenied"> => {
    const { declaration } = operation;
    const slots = declaration.request?.slots ?? {};
    const derived = recipe.origins.get(operation.origin)?.derived ?? {};
    const headers: Record<string, string> = {};
    const cookieHeaders: Record<string, string> = {};
    for (const [name, template] of Object.entries(declaration.request?.headers ?? {})) {
      const slot = own(slots, whole.exec(template)?.[1] ?? "");
      const cookie = slot?.from === "auth" ? own(derived, slot.value)?.cookie : undefined;
      if (cookie === undefined) headers[name] = template;
      else cookieHeaders[name.toLowerCase()] = cookie;
    }
    const valueOf = (name: string): Json | undefined => {
      const slot = own(slots, name);
      if (slot === undefined) return declaration.paging?.kind === "cursor" && declaration.paging.slot === name ? cursor : undefined;
      switch (slot.from) {
        case "input":
          return own(input, slot.field);
        case "binding":
          return context.subject;
        case "role": {
          const output = roles.get(slot.role);
          return isObject(output) ? own(output, slot.field) : undefined;
        }
        case "auth":
          return undefined;
      }
    };
    const built = buildRequest({ ...declaration, request: { ...declaration.request, headers } }, operation.origin, valueOf);
    if (Result.isFailure(built)) return Result.fail(built.failure._tag === "RouteRefused" && built.failure.reason === "foreignOrigin" ? "OriginDenied" : "InputInvalid");
    const { method, url, body } = built.success;
    if (new URL(url).origin !== operation.origin) return Result.fail("OriginDenied");
    const sent = body === undefined ? undefined : body.kind === "json" ? JSON.stringify(body.value) : new URLSearchParams(body.fields.map(({ name, value }): [string, string] => [name, value])).toString();
    const subject = declaration.subject === undefined ? undefined : Result.getOrUndefined(compileSelector(declaration.subject));
    return Result.succeed({
      account: context.account,
      operation: operation.id,
      method,
      url,
      ...(sent === undefined ? {} : { body: sent }),
      ...(Object.keys(built.success.headers).length === 0 ? {} : { headers: built.success.headers }),
      ...(Object.keys(cookieHeaders).length === 0 ? {} : { cookieHeaders }),
      ...(declaration.condition === undefined ? {} : { subject: { provider: declaration.condition.provider, mismatch: declaration.condition.mismatch } }),
      ...(subject === undefined ? {} : { subject: { reply: subject.path } }),
    });
  };

  const routed = (operation: CompiledOperation, input: JsonObject, roles: ReadonlyMap<RoleName, Json>): Effect.Effect<SessionRequest, OriginDenied> => {
    const built = requestOf(operation, input, roles);
    return Result.isSuccess(built) ? Effect.succeed(built.success) : Effect.fail(new OriginDenied({ operation: operation.id }));
  };

  const unchanged = (operation: CompiledOperation) => new UpstreamChanged({ operation: operation.id });

  const mappedError = (operation: CompiledOperation, status: number, zeroEffect: boolean): Effect.Effect<never, DecodeFailure | Throttled> | undefined => {
    const mapped = (document.auth.errors ?? []).find((entry) => entry.status === status)?.error;
    if (mapped === undefined) return undefined;
    if (mapped === "SignedOut") return Effect.fail(new Rejected({ operation: operation.id, error: "SignedOut" }));
    if (mapped === "RequestDenied") return Effect.fail(new Rejected({ operation: operation.id, error: "RequestDenied" }));
    if (mapped === "UpstreamChanged") return Effect.fail(zeroEffect ? new Rejected({ operation: operation.id, error: "UpstreamChanged" }) : unchanged(operation));
    return Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.fail(new Throttled({ operation: operation.id, until: now + retryFallback, zeroEffect })));
  };

  const projected = (operation: CompiledOperation, reply: SessionReply): Effect.Effect<Json, UpstreamChanged> => {
    const value = evaluate(operation.projection, reply.body, operation.output.codec);
    return Result.isSuccess(value) ? Effect.succeed(value.success) : Effect.fail(unchanged(operation));
  };

  const decodeRead = (operation: CompiledOperation) => (reply: SessionReply) =>
    Effect.gen(function* () {
      if (reply.status >= 300 && reply.status < 400) return yield* new Redirected({ operation: operation.id });
      const mapped = mappedError(operation, reply.status, false);
      if (mapped !== undefined) return yield* mapped;
      if (reply.status < 200 || reply.status >= 300) return yield* unchanged(operation);
      const { subject } = operation.declaration;
      if (subject !== undefined && selected(readBody(reply.body), subject) !== context.subject) return yield* new SessionChanged({ account: context.account });
      return yield* projected(operation, reply);
    });

  const operandOf = (operand: Operand, input: JsonObject, roles: ReadonlyMap<RoleName, Json>): Json | undefined => {
    switch (operand.from) {
      case "input":
        return own(input, operand.field);
      case "role": {
        const output = roles.get(operand.role);
        return isObject(output) ? own(output, operand.field) : undefined;
      }
      case "binding":
        return context.subject;
      case "const":
        return operand.value;
    }
  };

  const decodeWrite = (operation: CompiledOperation) => (reply: SessionReply, input: JsonObject, roles: ReadonlyMap<RoleName, Json>) =>
    Effect.gen(function* () {
      if (reply.status === operation.declaration.condition?.mismatch) return yield* new SessionChanged({ account: context.account });
      const body = readBody(reply.body);
      const matched = (operation.declaration.outcomes ?? []).filter(({ status, equal = {} }) => {
        const statuses = typeof status === "number" ? [status] : status;
        return (
          statuses.includes(reply.status) &&
          Object.entries(equal).every(([pointer, operand]) => {
            const [observed, expected] = [selected(body, pointer), operandOf(operand, input, roles)];
            return observed !== undefined && expected !== undefined && sameJson(observed, expected);
          })
        );
      });
      const outcomes = new Set(matched.map(({ outcome }) => outcome));
      const [only] = outcomes;
      if (outcomes.size !== 1 || only === undefined || only === "unknown") return yield* unchanged(operation);
      if (only === "zeroEffect") return yield* mappedError(operation, reply.status, true) ?? Effect.fail(new Rejected({ operation: operation.id, error: "UpstreamChanged" }));
      return yield* Effect.mapError(projected(operation, reply), () => new CommittedUnreadable({ operation: operation.id }));
    });

  const inputOf = (tool: Tool, operations: ReadonlyArray<CompiledOperation>, raw: Json): Result.Result<JsonObject, "InputInvalid"> =>
    Result.flatMap(translateInput(tool, raw), (input) => {
      if (!isObject(input)) return Result.fail("InputInvalid");
      const declared = new Set(operations.flatMap(({ declaration }) => declaredOf(declaration.input)));
      const picked = Object.fromEntries(Object.entries(input).filter(([name]) => declared.has(name)));
      const valid = operations.every(({ declaration, input: { codec } }) =>
        Result.isSuccess(Schema.decodeUnknownResult(codec)(Object.fromEntries(declaredOf(declaration.input).flatMap((name) => (Object.hasOwn(picked, name) ? [[name, picked[name] ?? null]] : []))))),
      );
      return valid ? Result.succeed(picked) : Result.fail("InputInvalid");
    });

  const sure = <A>(result: Result.Result<A, unknown>, what: string): A => {
    if (Result.isFailure(result)) throw new Error(`The screened input no longer builds ${what}.`);
    return result.success;
  };

  const compileTool = (name: string, tool: Tool): Result.Result<Binding, CompileFailure> => {
    const summarized = summarizeTool(recipe, name, policy);
    if (Result.isFailure(summarized)) return Result.fail(summarized.failure);
    const summary: ToolSummary = summarized.success;
    const roles = rolesOf(tool.task).map(([role, id]) => [role, operationOf(id)] as const);
    const operations = roles.map(([, operation]) => operation);
    const origins = [...new Set(operations.map(({ origin }) => origin))];
    const [origin] = origins;
    if (origin === undefined || origins.length > 1) return Result.fail({ _tag: "OriginsMixed", tool: name, origins });
    const threaded: ReadonlyMap<RoleName, ReadonlyArray<RoleName>> = new Map<RoleName, ReadonlyArray<RoleName>>([
      ["read", ["lookup"]],
      ["detail", ["list"]],
      ["write", ["token"]],
    ]);
    for (const [role, operation] of roles) {
      const declaration = operation.declaration;
      const used = [...Object.values(declaration.request?.slots ?? {}), ...(declaration.outcomes ?? []).flatMap(({ equal = {} }) => Object.values(equal))].flatMap((value) => (value.from === "role" ? [value.role] : []));
      const stray = used.find((from) => !(threaded.get(role) ?? []).includes(from));
      if (stray !== undefined) return Result.fail({ _tag: "RoleUnthreaded", tool: name, role, from: stray });
    }
    const inputFor = (raw: Json) => inputOf(tool, operations, raw);
    const signedIn = operations.some(qualified) && context.subject === undefined ? Result.fail<Refused>("SignedOut") : Result.succeed(undefined);
    const allowance = { invocation: summary.maxHandoffs, roles: Object.fromEntries(summary.roles.map(({ operation }) => [operation, summary.roles.filter((role) => role.operation === operation).reduce((total, role) => total + role.maxHandoffs, 0)])) };
    const keysOf = (operation: CompiledOperation) => ({ operation: operation.id, origin, class: operation.declaration.class, route: operation.declaration.route, weight: operation.declaration.weight, allowance, summary });
    const none = new Map<RoleName, Json>();
    const firstOf = (operation: CompiledOperation) => (raw: Json) => sure(Result.flatMap(inputFor(raw), (input) => requestOf(operation, input, none)), operation.id);
    const screenOf =
      (first: ReadonlyArray<CompiledOperation>) =>
      (raw: Json): Result.Result<void, ToolResultError> =>
        Result.mapError(
          Result.flatMap(signedIn, () => Result.flatMap(inputFor(raw), (input) => Result.map(Result.all(first.map((operation) => requestOf(operation, input, none))), () => undefined))),
          refusalOf,
        );
    const task = tool.task;
    switch (task.kind) {
      case "single": {
        const operation = operationOf(task.operation);
        const read: Role<Json, Json> = { request: firstOf(operation), decode: decodeRead(operation) };
        const binding: ReadBinding = { ...keysOf(operation), task: { kind: "single", read }, screen: screenOf([operation]) };
        return Result.succeed(binding);
      }
      case "lookupThenRead": {
        const [lookupOperation, readOperation] = [operationOf(task.lookup), operationOf(task.read)];
        const lookup: Role<Json, SessionRequest> = {
          request: firstOf(lookupOperation),
          decode: (reply, raw) => Effect.flatMap(decodeRead(lookupOperation)(reply), (value) => routed(readOperation, sure(inputFor(raw), "the input"), new Map<RoleName, Json>([["lookup", value]]))),
        };
        const read: Role<SessionRequest, Json> = { request: (prebuilt) => prebuilt, decode: decodeRead(readOperation) };
        const binding: ReadBinding = { ...keysOf(readOperation), task: { kind: "lookupThenRead", lookup, read }, screen: screenOf([lookupOperation]) };
        return Result.succeed(binding);
      }
      case "listThenDetail": {
        const [listOperation, detailOperation] = [operationOf(task.list), operationOf(task.detail)];
        const list: Role<Json, ReadonlyArray<SessionRequest>> = {
          request: firstOf(listOperation),
          decode: (reply, raw) =>
            Effect.flatMap(decodeRead(listOperation)(reply), (value): Effect.Effect<ReadonlyArray<SessionRequest>, OriginDenied | UpstreamChanged> =>
              Array.isArray(value) ? Effect.forEach(value, (item: Json) => routed(detailOperation, sure(inputFor(raw), "the input"), new Map<RoleName, Json>([["list", item]]))) : Effect.fail(unchanged(listOperation)),
            ),
        };
        const detail: Role<SessionRequest, Json> = { request: (prebuilt) => prebuilt, decode: decodeRead(detailOperation) };
        const binding: ReadBinding = { ...keysOf(listOperation), task: { kind: "listThenDetail", list, detail, cap: task.cap }, screen: screenOf([listOperation]) };
        return Result.succeed(binding);
      }
      case "listPaged": {
        const operation = operationOf(task.list);
        const paging = operation.declaration.paging;
        const issue = (input: JsonObject, cursor: string) => continuationOf(operation.id, { account: context.account, device: context.device, generation: context.generation, input, cursor });
        const cursorOf = (raw: Json): Result.Result<{ readonly input: JsonObject; readonly cursor: string | undefined }, ToolResultError> => {
          const continuation = isObject(raw) ? own(raw, "continuation") : undefined;
          const rest = isObject(raw) ? Object.fromEntries(Object.entries(raw).filter(([name]) => name !== "continuation")) : raw;
          const input = Result.mapError(inputFor(rest), refusalOf);
          if (continuation === undefined) return Result.map(input, (value) => ({ input: value, cursor: undefined }));
          if (typeof continuation !== "string" || !continuation.startsWith(`${operation.id}:`) || paging?.kind !== "cursor") return Result.fail(refusalOf("InputInvalid"));
          const text = decoded(continuation.slice(operation.id.length + 1));
          return Result.flatMap(text, (encoded) =>
            Result.flatMap(Result.mapError(decodeLinkState(encoded, { onExcessProperty: "error" }), () => refusalOf("InputInvalid")), (state) => {
              if (state.account !== context.account || state.device !== context.device || state.generation !== context.generation) return Result.fail<ToolResultError>({ _tag: "CursorExpired" });
              return Result.flatMap(input, (value) => (sameJson(state.input, value) ? Result.succeed({ input: value, cursor: state.cursor }) : Result.fail(refusalOf("InputInvalid"))));
            }),
          );
        };
        const list: Role<Json, Json> = {
          request: (raw) => {
            const { input, cursor } = sure(cursorOf(raw), "the continuation");
            return sure(requestOf(operation, input, none, cursor), operation.id);
          },
          decode: (reply, raw) =>
            Effect.flatMap(decodeRead(operation)(reply), (items): Effect.Effect<Json, UpstreamChanged> => {
              const { input } = sure(cursorOf(raw), "the continuation");
              if (paging?.kind !== "cursor") return Effect.succeed({ items });
              const next = selected(readBody(reply.body), paging.next);
              if (next === undefined || next === null) return Effect.succeed({ items });
              if (typeof next === "number" || (typeof next === "string" && next.isWellFormed())) return Effect.succeed({ items, continuation: issue(input, String(next)) });
              return Effect.fail(unchanged(operation));
            }),
        };
        const screen = (raw: Json) =>
          Result.flatMap(Result.mapError(signedIn, refusalOf), () => Result.flatMap(cursorOf(raw), ({ input, cursor }) => Result.mapError(Result.map(requestOf(operation, input, none, cursor), () => undefined), refusalOf)));
        const binding: ReadBinding = { ...keysOf(operation), task: { kind: "listPaged", list }, screen };
        return Result.succeed(binding);
      }
      case "tokenThenWrite": {
        const [liveOperation, tokenOperation, writeOperation] = [operationOf(task.live), operationOf(task.token), operationOf(task.write)];
        const target = writeOperation.declaration.invalidates?.find(({ entity }) => entity === liveOperation.declaration.output.entity);
        const key = target === undefined ? undefined : own(document.entities, target.entity)?.key;
        const live: Role<Json, string> = {
          request: firstOf(liveOperation),
          decode: (reply) =>
            Effect.flatMap(decodeRead(liveOperation)(reply), (value): Effect.Effect<string, UpstreamChanged> => {
              const returned = key !== undefined && isObject(value) ? own(value, key) : undefined;
              return returned === undefined ? Effect.fail(unchanged(liveOperation)) : Effect.succeed(textOf(returned));
            }),
        };
        const token: Role<Json, Token> = {
          request: firstOf(tokenOperation),
          decode: (reply, raw) =>
            Effect.flatMap(decodeRead(tokenOperation)(reply), (value) => Effect.map(routed(writeOperation, sure(inputFor(raw), "the input"), new Map<RoleName, Json>([["token", value]])), (request) => ({ value, request }))),
        };
        const write: Role<{ readonly input: Json; readonly token: Token }, Json> = {
          request: ({ token: { request } }) => request,
          decode: (reply, { input, token: { value } }) => decodeWrite(writeOperation)(reply, sure(inputFor(input), "the input"), new Map<RoleName, Json>([["token", value]])),
        };
        const binding: WriteBinding = {
          ...keysOf(writeOperation),
          task: { kind: "tokenThenWrite", live, token, write, target: (raw) => (target === undefined ? "" : textOf(own(sure(inputFor(raw), "the input"), target.key) ?? null)) },
          screen: (raw) => (writeOperation.declaration.condition === undefined ? Result.fail<ToolResultError>({ _tag: "UpstreamChanged" }) : screenOf([liveOperation, tokenOperation])(raw)),
          ...(writeOperation.declaration.invalidates === undefined
            ? {}
            : { invalidates: writeOperation.declaration.invalidates.map(({ entity, key: field }) => ({ entity, key: (raw: Json) => textOf(own(sure(inputFor(raw), "the input"), field) ?? null) })) }),
        };
        return Result.succeed(binding);
      }
    }
  };

  const compiled = Result.all(Object.fromEntries(Object.entries(document.tools).map(([name, tool]) => [name, compileTool(name, tool)] as const)));
  return Result.map(compiled, (bindings) => ({
    bindings,
    limits: {
      classes: Object.fromEntries(Object.entries(document.limits.classes).map(([name, limit]) => [name, { window: limit.window, limit: limit.recommended }])),
      routes: Object.fromEntries(Object.entries(document.limits.routes).map(([name, route]) => [name, { perMinute: route.perMinute }])),
      accountPerDay: document.limits.accountPerDay,
    },
  }));
};

export const compileRecipe = (recipe: CompiledRecipe, context: RecipeContext, policy: unknown = {}): Result.Result<CompiledTools, CompileFailure> => {
  const [first, ...rest] = Object.entries(recipe.document.operations).flatMap(([id, operation]) =>
    operation.effect === "write" && operation.condition === undefined ? [pointerOf(["operations", id, "condition"])] : [],
  );
  return first === undefined ? compileTools(recipe, context, policy) : Result.fail({ _tag: "ConditionMissing", pointers: [first, ...rest] });
};
