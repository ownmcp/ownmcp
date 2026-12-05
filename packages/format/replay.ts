import { Effect, Ref, Result, Schema } from "effect";
import type { ErrorClass, RecordedReply, ReplayCase } from "./cases.ts";
import { type CompiledRecipe, type RoleName, rolesOf } from "./document.ts";
import { buildRequest, type ConcreteRequest, matches, sameJson } from "./request.ts";
import { compileSelector, evaluate, readBody, select } from "./selector.ts";
import type { Json } from "./source.ts";

type ErrorTag = typeof ErrorClass.Type;
type JsonObject = { readonly [name: string]: Json };

export type Outcome = { readonly _tag: "result"; readonly value: Json } | { readonly _tag: "error"; readonly error: ErrorTag };

export type CaseFailure =
  | { readonly kind: "mismatch"; readonly occurrence: number; readonly expected: string; readonly observed: string }
  | { readonly kind: "extraAttempt"; readonly occurrence: number; readonly observed: string }
  | { readonly kind: "unusedExchange"; readonly occurrence: number; readonly expected: string }
  | { readonly kind: "outcome"; readonly expected: string; readonly observed: string }
  | { readonly kind: "unsupported"; readonly reason: string };

export interface CaseVerdict {
  readonly tool: string;
  readonly id: string;
  readonly passed: boolean;
  readonly attempts: number;
  readonly claims: number;
  readonly outcome: Outcome | undefined;
  readonly failures: ReadonlyArray<CaseFailure>;
}

interface Ledger {
  readonly next: number;
  readonly attempts: number;
}

type Claim = { readonly _tag: "Claimed"; readonly reply: RecordedReply } | { readonly _tag: "Missed"; readonly failure: CaseFailure };

type Halt = { readonly _tag: "Refused"; readonly error: ErrorTag } | { readonly _tag: "Unsupported"; readonly reason: string } | Extract<Claim, { readonly _tag: "Missed" }>;

interface Called {
  readonly value: Json;
  readonly next: string | undefined;
}

export const boundLength = 512;

const bounded = (value: unknown) => {
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > boundLength ? `${text.slice(0, boundLength - 3)}...` : text;
};

const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const own = <V>(record: { readonly [name: string]: V } | undefined, name: string): V | undefined => (record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined);
const refused = (error: ErrorTag) => Effect.fail<Halt>({ _tag: "Refused", error });
const unquote = (value: string) => (value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value);

const cursorIn = (text: string, fragment: string) => {
  const selector = compileSelector(fragment);
  const body = readBody(text);
  if (Result.isFailure(selector) || body === undefined) return undefined;
  const value = Result.getOrUndefined(select(body, selector.success));
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
};

export const continuationOf = (operation: string, cursor: string) => `${operation}:${encodeURIComponent(cursor)}`;

const cursorOf = (operation: string, continuation: string | undefined) => {
  if (continuation === undefined) return Result.succeed(undefined);
  return continuation.startsWith(`${operation}:`) ? Result.succeed(decodeURIComponent(continuation.slice(operation.length + 1))) : Result.fail("InputInvalid" as const);
};

export const runCase = (recipe: CompiledRecipe, replayCase: ReplayCase): Effect.Effect<CaseVerdict> =>
  Effect.gen(function* () {
    const ledger = yield* Ref.make<Ledger>({ next: 0, attempts: 0 });
    const { exchanges } = replayCase;
    const document = recipe.document;
    const input = isObject(replayCase.input) ? replayCase.input : {};

    const send = (request: ConcreteRequest) =>
      Effect.flatMap(
        Ref.modify(ledger, (state): [Claim, Ledger] => {
          const expected = exchanges[state.next];
          const attempts = state.attempts + 1;
          if (expected === undefined) return [{ _tag: "Missed", failure: { kind: "extraAttempt", occurrence: state.next, observed: bounded(request) } }, { ...state, attempts }];
          if (!matches(expected.request, request)) return [{ _tag: "Missed", failure: { kind: "mismatch", occurrence: state.next, expected: bounded(expected.request), observed: bounded(request) } }, { ...state, attempts }];
          return [{ _tag: "Claimed", reply: expected.reply }, { next: state.next + 1, attempts }];
        }),
        (claim) => (claim._tag === "Claimed" ? Effect.succeed(claim.reply) : Effect.fail<Halt>(claim)),
      );

    const call = (id: string, roles: ReadonlyMap<RoleName, Json>, cursor?: string): Effect.Effect<Called, Halt> =>
      Effect.gen(function* () {
        const operation = recipe.operations.get(id);
        if (operation === undefined) return yield* refused("UpstreamChanged");
        const { declaration } = operation;
        const declared = isObject(declaration.input) && isObject(declaration.input["properties"]) ? Object.keys(declaration.input["properties"]) : [];
        const given = Object.fromEntries(declared.flatMap((name) => (Object.hasOwn(input, name) ? [[name, input[name] ?? null] as const] : [])));
        if (Result.isFailure(Schema.decodeUnknownResult(operation.input.codec)(given, { onExcessProperty: "error" }))) return yield* refused("InputInvalid");
        const slots = declaration.request?.slots ?? {};
        const missingCookies: string[] = [];
        const valueOf = (name: string): Json | undefined => {
          const slot = own(slots, name);
          if (slot === undefined) return declaration.paging?.kind === "cursor" && declaration.paging.slot === name ? cursor : undefined;
          if (slot.from === "input") return own(given, slot.field);
          if (slot.from === "role") {
            const output = roles.get(slot.role);
            return isObject(output) ? own(output, slot.field) : undefined;
          }
          const derived = own(document.auth.derived, slot.value);
          const cookie = derived === undefined ? undefined : own(replayCase.cookies, derived.cookie);
          if (derived === undefined || cookie === undefined) {
            missingCookies.push(slot.value);
            return undefined;
          }
          return derived.transform === "unquote" ? unquote(cookie) : cookie;
        };
        const built = buildRequest(declaration, operation.origin, valueOf);
        if (missingCookies.length > 0) return yield* refused("UpstreamChanged");
        if (Result.isFailure(built)) return yield* refused("InputInvalid");
        const reply = yield* send(built.success);
        if (reply.status >= 300 && reply.status < 400) return yield* refused("Redirected");
        const mapped = (document.auth.errors ?? []).find(({ status }) => status === reply.status);
        if (mapped !== undefined) return yield* refused(mapped.error);
        if (reply.status < 200 || reply.status >= 300) return yield* refused("UpstreamChanged");
        const text = reply.text ?? JSON.stringify(reply.json ?? null);
        const projected = evaluate(operation.projection, text, operation.output.codec);
        if (Result.isFailure(projected)) return yield* refused("UpstreamChanged");
        return { value: projected.success, next: declaration.paging?.kind === "cursor" ? cursorIn(text, declaration.paging.next) : undefined };
      });

    const tool = own(document.tools, replayCase.tool);
    const invoke = Effect.gen(function* () {
      if (tool === undefined) return yield* refused("InputInvalid");
      const { task } = tool;
      const roles = new Map<RoleName, Json>();
      if (replayCase.continuation !== undefined && task.kind !== "listPaged") return yield* refused("InputInvalid");
      switch (task.kind) {
        case "single":
          return (yield* call(task.operation, roles)).value;
        case "lookupThenRead": {
          roles.set("lookup", (yield* call(task.lookup, roles)).value);
          return (yield* call(task.read, roles)).value;
        }
        case "listPaged": {
          const paging = recipe.operations.get(task.list)?.declaration.paging;
          if (paging !== undefined && paging.kind !== "cursor") {
            return yield* Effect.fail<Halt>({ _tag: "Unsupported", reason: `the replay executor builds the cursor paging kind alone; ${paging.kind} is built with the first recipe that binds it` });
          }
          const cursor = cursorOf(task.list, replayCase.continuation);
          if (Result.isFailure(cursor)) return yield* refused(cursor.failure);
          const page = yield* call(task.list, roles, cursor.success);
          return page.next === undefined ? { items: page.value } : { items: page.value, continuation: continuationOf(task.list, page.next) };
        }
        case "listThenDetail": {
          const list = yield* call(task.list, roles);
          if (!Array.isArray(list.value) || list.value.length > task.cap) return yield* refused("UpstreamChanged");
          return yield* Effect.forEach(list.value, (item) => Effect.map(call(task.detail, new Map([["list", item]])), ({ value }) => value));
        }
        case "tokenThenWrite": {
          for (const [role, id] of rolesOf(task)) {
            const { value } = yield* call(id, roles);
            if (role === "write") return value;
            roles.set(role, value);
          }
          return yield* refused("UpstreamChanged");
        }
      }
    });

    const settled = yield* Effect.result(invoke);
    const state = yield* Ref.get(ledger);
    const failures: CaseFailure[] = [];
    const outcome: Outcome | undefined = Result.isSuccess(settled)
      ? { _tag: "result", value: settled.success }
      : settled.failure._tag === "Refused"
        ? { _tag: "error", error: settled.failure.error }
        : undefined;
    if (Result.isFailure(settled) && settled.failure._tag === "Missed") failures.push(settled.failure.failure);
    if (Result.isFailure(settled) && settled.failure._tag === "Unsupported") failures.push({ kind: "unsupported", reason: settled.failure.reason });
    if (outcome !== undefined) {
      const expected = replayCase.expect;
      const met = "result" in expected ? outcome._tag === "result" && sameJson(expected.result, outcome.value) : outcome._tag === "error" && outcome.error === expected.error;
      if (!met) failures.push({ kind: "outcome", expected: bounded(expected), observed: bounded(outcome._tag === "result" ? { result: outcome.value } : { error: outcome.error }) });
      exchanges.slice(state.next).forEach(({ request }, index) => failures.push({ kind: "unusedExchange", occurrence: state.next + index, expected: bounded(request) }));
    }
    return { tool: replayCase.tool, id: replayCase.id, passed: failures.length === 0, attempts: state.attempts, claims: state.next, outcome, failures };
  });

export const runCases = (recipe: CompiledRecipe, cases: ReadonlyArray<ReplayCase>) => Effect.forEach(cases, (replayCase) => runCase(recipe, replayCase));
