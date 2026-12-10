import { Effect, Ref, Result } from "effect";
import type { ErrorClass, RecordedReply, ReplayCase } from "./cases.ts";
import { type CompiledRecipe, type Paging, type RoleName, rolesOf } from "./document.ts";
import { isObject, type JsonObject, toolInputOf } from "./input.ts";
import { buildRequest, type ConcreteRequest, matches, sameJson } from "./request.ts";
import { compileSelector, evaluate, readBody, select } from "./selector.ts";
import type { Json } from "./source.ts";

type ErrorTag = typeof ErrorClass.Type;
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

const own = <V>(record: { readonly [name: string]: V } | undefined, name: string): V | undefined => (record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined);
const refused = (error: ErrorTag) => Effect.fail<Halt>({ _tag: "Refused", error });
const unquote = (value: string) => (value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value);

const cursorIn = (text: string, fragment: string): Result.Result<string | undefined, "UpstreamChanged"> => {
  const selector = compileSelector(fragment);
  const body = readBody(text);
  if (Result.isFailure(selector) || body === undefined) return Result.fail("UpstreamChanged");
  const selected = select(body, selector.success);
  if (Result.isFailure(selected)) return Result.fail("UpstreamChanged");
  const value = selected.success;
  if (value === undefined || value === null) return Result.succeed(undefined);
  if (typeof value === "string") return value.isWellFormed() ? Result.succeed(value) : Result.fail("UpstreamChanged");
  return typeof value === "number" ? Result.succeed(String(value)) : Result.fail("UpstreamChanged");
};

const linked = (base: string, link: string, elsewhere: ErrorTag): Result.Result<string, ErrorTag> => {
  if (!URL.canParse(link)) return Result.fail(elsewhere);
  const [from, to] = [new URL(base), new URL(link)];
  if (to.origin !== from.origin) return Result.fail("OriginDenied");
  return to.pathname === from.pathname && to.hash === "" ? Result.succeed(to.href) : Result.fail(elsewhere);
};

const nextOf = (paging: Paging | undefined, text: string, base: string): Result.Result<string | undefined, ErrorTag> => {
  if (paging?.kind !== "cursor" && paging?.kind !== "nextLink") return Result.succeed(undefined);
  const found = cursorIn(text, paging.next);
  if (paging.kind === "cursor" || Result.isFailure(found) || found.success === undefined) return found;
  return linked(base, found.success, "UpstreamChanged");
};

export const continuationOf = (operation: string, cursor: string) => `${operation}:${encodeURIComponent(cursor)}`;

const cursorOf = (operation: string, continuation: string | undefined) => {
  if (continuation === undefined) return Result.succeed(undefined);
  if (!continuation.startsWith(`${operation}:`)) return Result.fail("InputInvalid" as const);
  try {
    return Result.succeed(decodeURIComponent(continuation.slice(operation.length + 1)));
  } catch {
    return Result.fail("InputInvalid" as const);
  }
};

export const runCase = (recipe: CompiledRecipe, replayCase: ReplayCase): Effect.Effect<CaseVerdict> =>
  Effect.gen(function* () {
    const ledger = yield* Ref.make<Ledger>({ next: 0, attempts: 0 });
    const { exchanges } = replayCase;
    const document = recipe.document;
    const tool = own(document.tools, replayCase.tool);
    const validated = tool === undefined ? Result.fail("InputInvalid" as const) : toolInputOf(recipe, tool.task, replayCase.input);
    const input = Result.getOrElse(validated, (): JsonObject => ({}));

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

    const call = (id: string, roles: ReadonlyMap<RoleName, Json>, resumed?: string): Effect.Effect<Called, Halt> =>
      Effect.gen(function* () {
        const operation = recipe.operations.get(id);
        if (operation === undefined) return yield* refused("UpstreamChanged");
        const { declaration } = operation;
        const declared = isObject(declaration.input) && isObject(declaration.input["properties"]) ? Object.keys(declaration.input["properties"]) : [];
        const given = Object.fromEntries(declared.flatMap((name) => (Object.hasOwn(input, name) ? [[name, input[name] ?? null] as const] : [])));
        const slots = declaration.request?.slots ?? {};
        const missingCookies: string[] = [];
        const valueOf = (name: string): Json | undefined => {
          const slot = own(slots, name);
          if (slot === undefined) return declaration.paging?.kind === "cursor" && declaration.paging.slot === name ? resumed : undefined;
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
        if (Result.isFailure(built)) return yield* refused(built.failure._tag === "RouteRefused" && built.failure.reason === "foreignOrigin" ? "OriginDenied" : "InputInvalid");
        const target = declaration.paging?.kind === "nextLink" && resumed !== undefined ? linked(built.success.url, resumed, "InputInvalid") : Result.succeed(built.success.url);
        if (Result.isFailure(target)) return yield* refused(target.failure);
        const reply = yield* send({ ...built.success, url: target.success });
        if (reply.status >= 300 && reply.status < 400) return yield* refused("Redirected");
        const mapped = (document.auth.errors ?? []).find(({ status }) => status === reply.status);
        if (mapped !== undefined) return yield* refused(mapped.error);
        if (reply.status < 200 || reply.status >= 300) return yield* refused("UpstreamChanged");
        const text = "text" in reply ? reply.text : JSON.stringify("json" in reply ? reply.json : null);
        const projected = evaluate(operation.projection, text, operation.output.codec);
        if (Result.isFailure(projected)) return yield* refused("UpstreamChanged");
        const next = nextOf(declaration.paging, text, built.success.url);
        if (Result.isFailure(next)) return yield* refused(next.failure);
        return { value: projected.success, next: next.success };
      });

    const invoke = Effect.gen(function* () {
      if (tool === undefined || Result.isFailure(validated)) return yield* refused("InputInvalid");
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
          if (paging !== undefined && paging.kind !== "cursor" && paging.kind !== "nextLink") {
            return yield* Effect.fail<Halt>({ _tag: "Unsupported", reason: `the replay executor builds the cursor and nextLink paging kinds alone; ${paging.kind} is built with the first recipe that binds it` });
          }
          const resumed = cursorOf(task.list, replayCase.continuation);
          if (Result.isFailure(resumed)) return yield* refused(resumed.failure);
          const page = yield* call(task.list, roles, resumed.success);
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
