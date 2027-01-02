import { pointerOf, type ToolResultError } from "@ownmcp.dev/contracts/errors";
import type { Attribution, RowAttribution } from "@ownmcp.dev/contracts/result";
import { authorshipOf, changes, type CompiledOperation, type CompiledPage, type CompiledPress, type CompiledRecipe, type Entity, mayChange, type Operand, pagesOfTask, type Refusals, redirectErrorOf, type RoleName, rolesOf, signedOutMarkersOf, signInMayHaveChanged, statusErrorOf, type Tool, translateInput } from "@ownmcp.dev/format/document";
import { pageOf } from "@ownmcp.dev/format/evidence";
import { placeholders } from "@ownmcp.dev/format/address-check";
import type { Invalidates } from "@ownmcp.dev/format/page";
import { endOf, rowsOf as matchingRows, sentInput, targetOf, withOthers } from "@ownmcp.dev/format/change";
import { chosenTask, toolInputOf } from "@ownmcp.dev/format/input";
import type { AuthorSchema } from "@ownmcp.dev/format/profile";
import { answerDigest, pageDigest } from "@ownmcp.dev/format/registry";
import { pageCodec } from "@ownmcp.dev/format/replay";
import { buildRequest, sameJson } from "@ownmcp.dev/format/request";
import { type Body, bodyOf, compileSelector, evaluate, readBody, select } from "@ownmcp.dev/format/selector";
import type { Json } from "@ownmcp.dev/format/source";
import { matchedOutcomes } from "@ownmcp.dev/format/outcome";
import { type Part, partsOf } from "@ownmcp.dev/format/parts";
import { toolSchemasOf } from "@ownmcp.dev/format/tool-schema";
import { lookupValueOf, operandValueOf, slotValueOf } from "@ownmcp.dev/format/values";
import { askedPages, askedSections, hasNextPage, linkAddress, pageAnswer, pageOfSubject, sectionsAnswer, visitAddress, wantedEntries } from "@ownmcp.dev/format/visit";
import type { Visited } from "@ownmcp.dev/format/visits";
import { type SummaryFailure, summarizeTask, type ToolSummary } from "@ownmcp.dev/format/summary";
import { Effect, Option, Result, Schema } from "effect";
import { type Binding, cooldownUntil, isWrite, type Limits, type LiveWriteBinding, type PressBinding, type ReadBinding, type WriteBinding } from "./dispatcher.ts";
import type { Unique } from "./change-task.ts";
import { type PressSeen, type PressThenProve, type PressVisit, pressTimesOf } from "./page-press.ts";
import type { MirrorRule } from "./mirror-answers.ts";
import { mirrorScope, type Paged, type PageRule } from "./mirror-pages.ts";
import type { PagesRead } from "./page-read.ts";
import type { StoredPageRule } from "./page-store.ts";
import {
  CommittedUnreadable,
  type CookieHeader,
  Ended,
  OriginDenied,
  type PageRole,
  type PageVisit,
  type PageVisited,
  type ProbeRole,
  type Proof,
  Redirected,
  Rejected,
  type Role,
  SessionChanged,
  type SessionReply,
  type SessionRequest,
  ReplyLost,
  TargetMismatch,
  WrongLanguage,
  Throttled,
  UpstreamChanged,
  type WriteDecodeFailure,
  type WriteRole,
} from "./executor.ts";
import type { JsonObject as ToolObject, ToolDefinition } from "./tool.ts";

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
  | { readonly _tag: "ConditionMissing"; readonly pointers: readonly [string, ...Array<string>] }
  | { readonly _tag: "PartMissing"; readonly parts: readonly [Part, ...Array<Part>] }
  | { readonly _tag: "ProbeUnbuilt"; readonly origin: string; readonly operation: string }
  | { readonly _tag: "ShapeRefused"; readonly tool: string; readonly refusals: Refusals };

export interface CompiledTools {
  readonly bindings: { readonly [tool: string]: Binding };
  readonly definitions: ReadonlyArray<ToolDefinition>;
  readonly probes: { readonly [origin: string]: ProbeRole };
  readonly limits: Limits;
}

type JsonObject = { readonly [name: string]: Json };
type Token = { readonly value: Json; readonly request: SessionRequest };
type Refused = "InputInvalid" | "OriginDenied";
type Named = Pick<CompiledOperation, "id">;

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

const declaredText = (entity: Entity) => (row: Json) =>
  (entity.text ?? []).flatMap((fragment) => {
    const value = selected(bodyOf(row), fragment);
    return typeof value === "string" ? [value] : [];
  }).join("\n");

const attributionOf =
  (entity: Entity, subject: string | undefined) =>
  (row: Json): Attribution => {
    const { author, name } = authorshipOf(entity, row, subject);
    return { author: author === null ? null : { id: author, name } };
  };

const objectRooted = (schema: AuthorSchema): schema is AuthorSchema & { readonly codec: Schema.Codec<unknown, ToolObject> } => schema.document["type"] === "object";

const refusalOf = (refused: Refused): ToolResultError =>
  refused === "InputInvalid" ? { _tag: "InputInvalid", details: [{ origin: "core", text: "The input does not fit the recipe's request for this tool." }] } : { _tag: refused };

type AddressSlot = NonNullable<NonNullable<(CompiledOperation | CompiledPage)["declaration"]["request"]>["slots"]>[string];

const enteredAt = (slot: AddressSlot | undefined, input: JsonObject) => (slot?.from === "input" ? slotValueOf(slot, input) : undefined);

const slashRefusal = (field: string): ToolResultError => ({ _tag: "InputInvalid", details: [{ origin: "core", text: `The value of ${field} contains a slash, and this tool takes a value without one there.` }], paths: [pointerOf([field])] });

const unreadable = (error: "InputInvalid" | "CursorExpired"): ToolResultError => (error === "InputInvalid" ? refusalOf(error) : { _tag: error });

const builtParts: ReadonlySet<Part["name"]> = new Set(["page", "sections", "write", "press", "exclusive_session", "unique", "refused", "empty", "repeatable", "furtherClasses", "apartSeconds", "notFound"] as const);

const made = { uuid: () => crypto.randomUUID(), bytes: () => String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))) } as const;

const pagesInTurn = { kind: "cursor", next: "#", slot: "page" } as const;

const ordinal = /^[1-9]\d{0,5}$/u;

const withoutContinuation = (raw: Json) => {
  const continuation = isObject(raw) ? own(raw, "continuation") : undefined;
  const rest = isObject(raw) ? Object.fromEntries(Object.entries(raw).filter(([name]) => name !== "continuation")) : raw;
  return continuation === undefined || typeof continuation === "string" ? Result.succeed({ continuation, rest }) : Result.fail(refusalOf("InputInvalid"));
};

export const compileTools = (recipe: CompiledRecipe, context: RecipeContext, policy: unknown = {}): Result.Result<CompiledTools, CompileFailure> => {
  const { document } = recipe;
  const [missing, ...furtherMissing] = partsOf(document).filter(({ name }) => !builtParts.has(name));
  if (missing !== undefined) return Result.fail({ _tag: "PartMissing", parts: [missing, ...furtherMissing] });

  const operationOf = (id: string): CompiledOperation => {
    const operation = recipe.operations.get(id);
    if (operation === undefined) throw new Error(`The compiled recipe holds no operation ${id}.`);
    return operation;
  };

  const declaredPage = (id: string): CompiledPage => {
    const page = recipe.pages.get(id);
    if (page === undefined) throw new Error(`The compiled recipe holds no page ${id}.`);
    return page;
  };

  const declaredPress = (id: string): CompiledPress => {
    const press = recipe.presses.get(id);
    if (press === undefined) throw new Error(`The compiled recipe holds no press ${id}.`);
    return press;
  };

  const slashedIn = (request: string, paths: ReadonlyArray<string>, valueOf: (slot: string) => Json | undefined): string | undefined =>
    recipe.takesNoSlash?.(request) === true ? paths.flatMap(placeholders).find((slot) => /[\\/]/u.test(textOf(valueOf(slot) ?? ""))) : undefined;

  const probes = new Set([...recipe.origins.values()].map(({ probe }) => probe));
  const none: ReadonlyMap<RoleName, Json> = new Map();

  const requestOf = (
    operation: CompiledOperation,
    input: JsonObject,
    roles: ReadonlyMap<RoleName, Json>,
    cursor?: string,
    subject: string | undefined = context.subject,
    unique: Unique = {},
  ): Result.Result<SessionRequest, "InputInvalid" | "OriginDenied"> => {
    const { declaration } = operation;
    const slots = declaration.request?.slots ?? {};
    const derived = recipe.origins.get(operation.origin)?.derived ?? {};
    const headers: Record<string, string> = {};
    const cookieHeaders: Record<string, CookieHeader> = {};
    for (const [name, template] of Object.entries(declaration.request?.headers ?? {})) {
      const slot = own(slots, whole.exec(template)?.[1] ?? "");
      const value = slot?.from === "auth" ? own(derived, slot.value) : undefined;
      if (value === undefined) headers[name] = template;
      else cookieHeaders[name.toLowerCase()] = { cookie: value.cookie, transform: value.transform };
    }
    const valueOf = (name: string): Json | undefined => {
      const slot = own(slots, name);
      if (slot === undefined) return declaration.paging?.kind === "cursor" && declaration.paging.slot === name ? cursor : undefined;
      switch (slot.from) {
        case "input":
          return slotValueOf(slot, input);
        case "binding":
          return subject;
        case "role": {
          const output = roles.get(slot.role);
          return isObject(output) ? own(output, slot.field) : undefined;
        }
        case "unique":
          return own(unique, name);
        case "auth":
          return undefined;
      }
    };
    if (slashedIn(`operations/${operation.id}`, [declaration.path], (name) => (own(slots, name)?.from === "input" ? undefined : valueOf(name))) !== undefined) return Result.fail("OriginDenied");
    const built = buildRequest({ ...declaration, request: { ...declaration.request, headers } }, operation.origin, valueOf);
    if (Result.isFailure(built)) return Result.fail(built.failure._tag === "RouteRefused" && built.failure.reason === "foreignOrigin" ? "OriginDenied" : "InputInvalid");
    const { method, url, body } = built.success;
    if (new URL(url).origin !== operation.origin) return Result.fail("OriginDenied");
    const sent = body === undefined ? undefined : body.kind === "json" ? JSON.stringify(body.value) : new URLSearchParams(body.fields.map(({ name, value }): [string, string] => [name, value])).toString();
    const replied = declaration.subject === undefined ? undefined : Result.getOrUndefined(compileSelector(declaration.subject));
    return Result.succeed({
      account: context.account,
      operation: operation.id,
      method,
      url,
      ...(sent === undefined ? {} : { body: sent }),
      ...(Object.keys(built.success.headers).length === 0 ? {} : { headers: built.success.headers }),
      ...(Object.keys(cookieHeaders).length === 0 ? {} : { cookieHeaders }),
      ...(declaration.condition === "exclusive_session" ? { subject: { exclusive: true } } : declaration.condition === undefined ? {} : { subject: { provider: declaration.condition.provider, mismatch: declaration.condition.mismatch } }),
      ...(replied === undefined ? {} : { subject: { reply: replied.path } }),
    });
  };

  const routed = (operation: CompiledOperation, input: JsonObject, roles: ReadonlyMap<RoleName, Json>): Effect.Effect<SessionRequest, OriginDenied> => {
    const built = requestOf(operation, input, roles);
    return Result.isSuccess(built) ? Effect.succeed(built.success) : Effect.fail(new OriginDenied({ operation: operation.id }));
  };

  const unchanged = (operation: Named) => new UpstreamChanged({ operation: operation.id });

  const throttled = (operation: Named, reply: SessionReply, zeroEffect: boolean) =>
    Effect.flatMap(cooldownUntil(reply), (cooldown) => Effect.fail(new Throttled({ operation: operation.id, ...cooldown, zeroEffect })));

  const mappedError = (operation: Named, reply: SessionReply, zeroEffect: boolean): Effect.Effect<never, WriteDecodeFailure> | undefined => {
    const mapped = statusErrorOf(document, reply.status);
    if (mapped === undefined) return undefined;
    if (mapped === "SignedOut") return Effect.fail(new Rejected({ operation: operation.id, error: "SignedOut", ...(reply.status === 401 && probes.has(operation.id) ? { sign: "unauthorized" } : {}) }));
    if (mapped === "RequestDenied" && reply.status === 999) return Effect.flatMap(cooldownUntil(reply), (cooldown) => Effect.fail(new Rejected({ operation: operation.id, error: "RequestDenied", cooldown })));
    if (mapped === "RequestDenied") return Effect.fail(new Rejected({ operation: operation.id, error: "RequestDenied" }));
    if (mapped === "UpstreamChanged") return Effect.fail(zeroEffect ? new Rejected({ operation: operation.id, error: "UpstreamChanged" }) : unchanged(operation));
    return throttled(operation, reply, zeroEffect);
  };

  const markers = document.auth.checkpoint ?? [];

  const namesPerson = (operation: CompiledOperation, reply: SessionReply) => {
    const { subject } = operation.declaration;
    const named = subject === undefined ? undefined : selected(readBody(reply.body), subject);
    return reply.status >= 200 && reply.status < 300 && typeof named === "string" && named !== "";
  };

  const probeErrorOf = (operation: CompiledOperation, reply: SessionReply): Pick<Rejected, "error" | "sign"> | undefined => {
    if (reply.status >= 300 && reply.status < 400) {
      const sent = Result.getOrUndefined(requestOf(operation, {}, none));
      const error = sent === undefined ? undefined : redirectErrorOf(document, sent.url, reply);
      return error === undefined ? undefined : { error, sign: error === "SignedOut" ? "signedOut" : "checkpoint" };
    }
    const body = readBody(reply.body);
    if (markers.some((marker) => "selector" in marker && selected(body, marker.selector) !== undefined)) return { error: "AccountCheckpoint", sign: "checkpoint" };
    if (!markers.some((marker) => "text" in marker && reply.body.includes(marker.text))) return undefined;
    return { error: "AccountCheckpoint", sign: namesPerson(operation, reply) ? "signedIn" : "checkpoint" };
  };

  const classified = (operation: CompiledOperation) => (reply: SessionReply) =>
    Effect.gen(function* () {
      const probeError = reply.status !== 429 && reply.status !== 999 && probes.has(operation.id) ? probeErrorOf(operation, reply) : undefined;
      if (probeError !== undefined) return yield* new Rejected({ operation: operation.id, ...probeError });
      if (reply.status >= 300 && reply.status < 400) return yield* new Redirected({ operation: operation.id });
      const mapped = mappedError(operation, reply, false);
      if (mapped !== undefined) return yield* mapped;
      if (reply.status < 200 || reply.status >= 300) return yield* unchanged(operation);
    });

  const projected = (operation: CompiledOperation, reply: SessionReply): Effect.Effect<Json, UpstreamChanged> => {
    const value = evaluate(operation.projection, reply.body, operation.output.codec);
    return Result.isSuccess(value) ? Effect.succeed(value.success) : Effect.fail(unchanged(operation));
  };

  const decodeRead = (operation: CompiledOperation) => (reply: SessionReply) =>
    Effect.gen(function* () {
      yield* classified(operation)(reply);
      const { subject } = operation.declaration;
      if (subject !== undefined && selected(readBody(reply.body), subject) !== context.subject) return yield* new SessionChanged({ account: context.account });
      return yield* projected(operation, reply);
    });

  const operandOf = (operand: Operand, input: JsonObject, roles: ReadonlyMap<RoleName, Json>, unique: Unique): Json | undefined => {
    switch (operand.from) {
      case "input":
        return operandValueOf(operand, input);
      case "role": {
        const output = roles.get(operand.role);
        return isObject(output) ? own(output, operand.field) : undefined;
      }
      case "binding":
        return context.subject;
      case "unique":
        return own(unique, operand.slot);
      case "const":
        return operand.value;
    }
  };

  const isMissing = (url: string, { status, redirect }: SessionReply) => {
    const landed = redirect === undefined ? null : URL.parse(redirect, url);
    return status === 404 || (landed !== null && (document.notFound ?? []).some(({ location }) => landed.pathname.startsWith(location)));
  };

  const pageRefused = (page: Named, { url }: Pick<PageVisit, "url">, reply: SessionReply): Effect.Effect<never, WriteDecodeFailure> => {
    const left = reply.redirect === undefined ? undefined : redirectErrorOf(document, url, reply);
    if (left !== undefined) return Effect.fail(new Rejected({ operation: page.id, error: left }));
    if (isMissing(url, reply)) return Effect.fail(new Rejected({ operation: page.id, error: "NotFound" }));
    if (reply.status >= 300 && reply.status < 400) return Effect.fail(new Redirected({ operation: page.id }));
    return mappedError(page, reply, false) ?? Effect.fail(unchanged(page));
  };

  const unreadAt = ({ url }: PageVisit, { redirect }: SessionReply, failure: WriteDecodeFailure) => {
    if (failure._tag === "UpstreamChanged") return "time";
    if (failure._tag === "Redirected") return redirect !== undefined && URL.parse(redirect, url)?.origin === new URL(url).origin ? "page_changed" : undefined;
    return failure._tag === "Rejected" && failure.error === "NotFound" ? "not_on_page" : undefined;
  };

  const pageSeen = (page: CompiledPage) => (seen: PageVisited, visit: PageVisit): Effect.Effect<Visited<WriteDecodeFailure>, WriteDecodeFailure> => {
    switch (seen.kind) {
      case "read":
        return Effect.succeed({ read: seen.page });
      case "absent":
        return Effect.succeed({ notRead: "not_on_page" });
      case "changed":
        return Effect.succeed({ notRead: "page_changed", failure: unchanged(page) });
      case "reply":
        return Effect.catch(pageRefused(page, visit, seen.reply), (failure) => {
          const notRead = unreadAt(visit, seen.reply, failure);
          return notRead === undefined ? Effect.fail(failure) : Effect.succeed({ notRead, failure });
        });
    }
  };

  const pageRuleOf = (page: CompiledPage, input: JsonObject): ReadonlyArray<StoredPageRule> => {
    const { cache } = page.declaration;
    const address = visitAddress(page.declaration, page.origin, input);
    return cache === undefined || Result.isFailure(address) ? [] : [{ page: page.id, entity: cache.entity, key: textOf(own(input, cache.key) ?? null), address: address.success, digest: pageDigest(page), maxAgeMs: cache.maxAge * 1_000 }];
  };

  const pressSeen = ({ id, declaration }: CompiledPress) => (seen: PressSeen, visit: PressVisit): ReturnType<PressThenProve<Json>["decode"]> => {
    switch (seen.kind) {
      case "did":
        return seen.did.state === "done" ? Effect.void : Effect.fail(new Ended({ value: { state: seen.did.state } }));
      case "reply":
        return pageRefused({ id }, visit, seen.reply);
      case "differs":
        return Effect.fail(new TargetMismatch({ operation: id, recipient: true }));
      case "language":
        return Effect.fail(new WrongLanguage({ operation: id, language: declaration.language }));
      case "absent":
        return Effect.fail(declaration.row === undefined ? unchanged({ id }) : new Rejected({ operation: id, error: "NotFound" }));
      case "changed":
        return Effect.fail(unchanged({ id }));
      case "late":
      case "unread":
        return Effect.fail(new ReplyLost({ operation: id }));
    }
  };

  const decodeWrite = (operation: CompiledOperation) => (reply: SessionReply, input: JsonObject, roles: ReadonlyMap<RoleName, Json>, unique: Unique = {}): Effect.Effect<Json, WriteDecodeFailure> =>
    Effect.gen(function* () {
      const matched = matchedOutcomes(operation.declaration.outcomes ?? [], { status: reply.status, text: reply.body }, (operand) => operandOf(operand, input, roles, unique));
      const outcomes = new Set(matched.map(({ outcome }) => outcome));
      const [only] = outcomes;
      if (signInMayHaveChanged(operation.declaration, reply.status) || outcomes.size !== 1 || only === undefined || only === "unknown") {
        return yield* reply.status === 999 || statusErrorOf(document, reply.status) === "Cooldown" ? throttled(operation, reply, false) : Effect.fail(unchanged(operation));
      }
      if (only === "zeroEffect" || only === "refused") return yield* mappedError(operation, reply, true) ?? Effect.fail(new Rejected({ operation: operation.id, error: "UpstreamChanged" }));
      if (matched.some(({ empty }) => empty === true)) return {};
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

  const mirrorOf = (operation: CompiledOperation, inputFor: (raw: Json) => Result.Result<JsonObject, "InputInvalid">): MirrorRule | undefined => {
    const { output, cache, request } = operation.declaration;
    const entity = output.entity === undefined ? undefined : own(document.entities, output.entity);
    const maxAge = cache?.maxAge ?? entity?.maxAge ?? 0;
    const field = Object.values(request?.slots ?? {}).find((slot) => slot.from === "input" && slot.field === entity?.key);
    if (output.entity === undefined || entity === undefined || maxAge === 0 || field?.from !== "input") return undefined;
    return {
      entity: output.entity,
      digest: answerDigest(recipe, operation),
      maxAgeMs: maxAge * 1000,
      key: (raw) => textOf(own(sure(inputFor(raw), "the input"), field.field) ?? null),
      owns: (value, key) => isObject(value) && textOf(own(value, entity.key) ?? null) === key,
      scope: output.entity,
      text: declaredText(entity),
      attribution: attributionOf(entity, context.subject),
    };
  };

  const pagesOf = (operation: CompiledOperation): PageRule | undefined => {
    const { evidence, output } = operation.declaration;
    const entity = output.entity === undefined ? undefined : own(document.entities, output.entity);
    if (evidence === undefined || output.entity === undefined || entity === undefined) return undefined;
    const name = output.entity;
    const text = declaredText(entity);
    const attribution = attributionOf(entity, context.subject);
    return {
      entity: name,
      digest: answerDigest(recipe, operation),
      class: entity.class,
      scope: (filter) => mirrorScope(name, evidence.scope === "account" ? undefined : filter),
      rows: (value) => {
        const items = isObject(value) ? value["items"] : undefined;
        if (entity.class !== "log" || !Array.isArray(items)) return [];
        return items.flatMap((row) => {
          const key = isObject(row) ? own(row, entity.key) : undefined;
          return key === undefined ? [] : [{ key: textOf(key), body: row, text: text(row), attribution: attribution(row) }];
        });
      },
    };
  };

  const attributed = (name: string, rowsAt: (output: Json) => Json | undefined) => {
    const entity = own(document.entities, name);
    if (entity === undefined) return [];
    const attribution = attributionOf(entity, context.subject);
    return [
      (output: Json): ReadonlyArray<RowAttribution> => {
        const rows = rowsAt(output);
        return Array.isArray(rows) ? rows.flatMap((row) => Option.match(Option.fromUndefinedOr(isObject(row) ? own(row, entity.key) : undefined), { onNone: () => [], onSome: (key) => [{ key: textOf(key), attribution: attribution(row) }] })) : [];
      },
    ];
  };

  const rowsOf = (operation: CompiledOperation, listed: boolean) => {
    const { output, rows = [] } = operation.declaration;
    const sources = [
      ...(listed && output.entity !== undefined ? attributed(output.entity, (items) => items) : []),
      ...rows.flatMap(({ pointer, entity }) => attributed(entity, (value) => selected(bodyOf(value), pointer))),
    ];
    return sources.length === 0 ? undefined : (output: Json) => sources.flatMap((source) => source(output));
  };

  const withRows = (rows: ((output: Json) => ReadonlyArray<RowAttribution>) | undefined, outputOf: (value: Json) => ReadonlyArray<Json>) =>
    rows === undefined ? {} : { rows: (value: Json) => outputOf(value).flatMap(rows) };

  const addressesOf = (task: Tool["task"]): ReadonlyArray<{ readonly request: string; readonly paths: ReadonlyArray<string>; readonly slots: { readonly [name: string]: AddressSlot } }> => [
    ...rolesOf(task).map(([, id]) => ({ request: `operations/${id}`, declaration: operationOf(id).declaration, further: [] })),
    ...pagesOfTask(task).map((id) => ({ request: `pages/${id}`, declaration: declaredPage(id).declaration, further: [] })),
    ...(task.kind === "press" ? [declaredPress(task.press)].map(({ id, declaration }) => ({ request: `presses/${id}`, declaration, further: declaration.proof === undefined ? [] : [declaration.proof.path] })) : []),
  ].map(({ request, declaration, further }) => ({ request, paths: [declaration.path, ...further], slots: declaration.request?.slots ?? {} }));

  const compileTask = (name: string, tool: Tool, whole: Tool): Result.Result<Binding, CompileFailure> => {
    const unslashed = (raw: Json): Result.Result<void, ToolResultError> => {
      const input = Result.getOrUndefined(translateInput(whole, raw));
      if (!isObject(input)) return Result.succeed(undefined);
      for (const { request, paths, slots } of addressesOf(tool.task)) {
        const slashed = own(slots, slashedIn(request, paths, (name) => enteredAt(own(slots, name), input)) ?? "");
        if (slashed?.from === "input") return Result.fail(slashRefusal(slashed.field));
      }
      return Result.succeed(undefined);
    };
    return Result.map(compiledTask(name, tool, whole), (binding): Binding => (recipe.takesNoSlash === undefined ? binding : { ...binding, screen: (raw) => Result.flatMap(unslashed(raw), () => binding.screen?.(raw) ?? Result.succeed(undefined)) }));
  };

  const compileTool = (name: string, { given, ...tool }: Tool): Result.Result<Binding, CompileFailure> => {
    const first = compileTask(name, tool, { ...tool, ...(given === undefined ? {} : { given }) });
    if (given === undefined) return first;
    return Result.flatMap(Result.all({ first, second: compileTask(name, { ...tool, task: given.task }, { ...tool, given }) }), ({ first: always, second }): Result.Result<Binding, CompileFailure> => {
      if (always.origin !== second.origin) return Result.fail({ _tag: "OriginsMixed", tool: name, origins: [always.origin, second.origin] });
      if (isWrite(always) || isWrite(second)) throw new Error(`The tool ${name} with two tasks holds a write.`);
      return Result.succeed({ ...always, given: { sets: (raw) => Result.match(translateInput(tool, raw), { onFailure: () => false, onSuccess: (input) => isObject(input) && Object.hasOwn(input, given.field) }), binding: second } });
    });
  };

  const compiledTask = (name: string, tool: Tool, whole: Tool): Result.Result<Binding, CompileFailure> => {
    const summarized = summarizeTask(recipe, name, tool, policy);
    if (Result.isFailure(summarized)) return Result.fail(summarized.failure);
    const summary: ToolSummary = summarized.success;
    const roles = rolesOf(tool.task).map(([role, id]) => [role, operationOf(id)] as const);
    const operations = roles.map(([, operation]) => operation);
    const origins = [...new Set([...operations, ...pagesOfTask(tool.task).map(declaredPage), ...(tool.task.kind === "press" ? [declaredPress(tool.task.press)] : [])].map(({ origin }) => origin))];
    const [origin] = origins;
    if (origin === undefined || origins.length > 1) return Result.fail({ _tag: "OriginsMixed", tool: name, origins });
    const defined = definitionOf(name, tool);
    if (Result.isFailure(defined)) return Result.fail(defined.failure);
    const threaded: ReadonlyMap<RoleName, ReadonlyArray<RoleName>> = new Map<RoleName, ReadonlyArray<RoleName>>([
      ["read", ["lookup"]],
      ["detail", ["list"]],
      ["write", tool.task.kind === "write" ? ["live"] : ["token"]],
    ]);
    for (const [role, operation] of roles) {
      const declaration = operation.declaration;
      const used = [...Object.values(declaration.request?.slots ?? {}), ...(declaration.outcomes ?? []).flatMap(({ equal = {} }) => Object.values(equal))].flatMap((value) => (value.from === "role" ? [value.role] : []));
      const stray = used.find((from) => !(threaded.get(role) ?? []).includes(from));
      if (stray !== undefined) return Result.fail({ _tag: "RoleUnthreaded", tool: name, role, from: stray });
    }
    const chosenFor = (raw: Json) => Result.flatMap(Result.filterOrFail(translateInput(whole, raw), isObject, () => "InputInvalid" as const), (input) => chosenTask(recipe, whole, input));
    const inputFor = (raw: Json) => (whole.given === undefined ? inputOf(tool, operations, raw) : Result.flatMap(chosenFor(raw), () => inputOf(tool, operations, raw)));
    const inputAt = (raw: Json) => Result.flatMap(Result.filterOrFail(translateInput(whole, raw), isObject, () => "InputInvalid" as const), (input) => Result.flatMap(chosenTask(recipe, whole, input), () => toolInputOf(recipe, tool.task, input)));
    const addressAt = ({ declaration, origin: wanted }: { readonly declaration: Parameters<typeof visitAddress>[0]; readonly origin: string }, input: JsonObject, ordinal?: number, found?: JsonObject): Result.Result<string, ToolResultError> =>
      Result.filterOrFail(
        Result.mapError(visitAddress(declaration, wanted, input, ordinal, found), () => refusalOf("InputInvalid")),
        (url) => new URL(url).origin === wanted,
        () => refusalOf("OriginDenied"),
      );
    const signedOut = document.auth.kind !== "anonymous" && context.subject === undefined;
    const screening = context.subject ?? "subject";
    const allowance = { invocation: summary.maxHandoffs, roles: Object.fromEntries(summary.roles.map(({ operation }) => [operation, summary.roles.filter((role) => role.operation === operation).reduce((total, role) => total + role.maxHandoffs, 0)])) };
    const keysOf = (operation: CompiledOperation | CompiledPage | CompiledPress) => ({ output: defined.success.output, operation: operation.id, origin, class: operation.declaration.class, route: operation.declaration.route, weight: operation.declaration.weight, allowance, summary, signedOut });
    const firstOf = (operation: CompiledOperation) => (raw: Json) => sure(Result.flatMap(inputFor(raw), (input) => requestOf(operation, input, none)), operation.id);
    const screenOf =
      (first: ReadonlyArray<CompiledOperation>) =>
      (raw: Json): Result.Result<void, ToolResultError> =>
        Result.mapError(
          Result.flatMap(inputFor(raw), (input) => Result.map(Result.all(first.map((operation) => requestOf(operation, input, none, undefined, screening))), () => undefined)),
          refusalOf,
        );
    const staleAfter = (entities: typeof Invalidates.Type) => entities.map(({ entity, key: field }) => ({ entity, key: (raw: Json) => textOf(own(sure(inputFor(raw), "the input"), field) ?? null) }));
    const ruledBy = ({ class: first, furtherClasses, repeatable }: Pick<CompiledPress["declaration"], "class" | "furtherClasses" | "repeatable">, keyed: PressBinding["keyed"]) => {
      const apart = Object.fromEntries([first, ...(furtherClasses ?? [])].flatMap((name) => {
        const seconds = own(document.limits.classes, name)?.apartSeconds;
        return seconds === undefined ? [] : [[name, seconds] as const];
      }));
      return { ...(repeatable === undefined ? {} : { repeatable }), ...(keyed === undefined ? {} : { keyed }), ...(Object.keys(apart).length === 0 ? {} : { apart }) };
    };
    const task = tool.task;
    switch (task.kind) {
      case "single": {
        const operation = operationOf(task.operation);
        const read: Role<Json, Json> = { request: firstOf(operation), decode: decodeRead(operation) };
        const mirror = mirrorOf(operation, inputFor);
        const binding: ReadBinding = { ...keysOf(operation), task: { kind: "single", read }, screen: screenOf([operation]), ...(mirror === undefined ? {} : { mirror }), ...withRows(rowsOf(operation, false), (value) => [value]) };
        return Result.succeed(binding);
      }
      case "lookupThenRead": {
        const [lookupOperation, readOperation] = [operationOf(task.lookup), operationOf(task.read)];
        const lookup: Role<Json, SessionRequest> = {
          request: firstOf(lookupOperation),
          decode: (reply, raw) => Effect.flatMap(decodeRead(lookupOperation)(reply), (value) => routed(readOperation, sure(inputFor(raw), "the input"), new Map<RoleName, Json>([["lookup", value]]))),
        };
        const read: Role<SessionRequest, Json> = { request: (prebuilt) => prebuilt, decode: decodeRead(readOperation) };
        const binding: ReadBinding = { ...keysOf(readOperation), task: { kind: "lookupThenRead", lookup, read }, screen: screenOf([lookupOperation]), ...withRows(rowsOf(readOperation, false), (value) => [value]) };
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
        const binding: ReadBinding = {
          ...keysOf(listOperation),
          task: { kind: "listThenDetail", list, detail, cap: task.cap },
          screen: screenOf([listOperation]),
          ...withRows(rowsOf(detailOperation, false), (value) => (isObject(value) && Array.isArray(value["items"]) ? value["items"] : [])),
        };
        return Result.succeed(binding);
      }
      case "listPaged": {
        const operation = operationOf(task.list);
        const { paging } = operation.declaration;
        const positionOf = (raw: Json) => {
          if (paging?.kind !== "cursor" && paging?.kind !== "nextLink") return Result.fail(refusalOf("InputInvalid"));
          return Result.flatMap(withoutContinuation(raw), ({ continuation, rest }) =>
            Result.flatMap(Result.mapError(inputFor(rest), refusalOf), (input) =>
              Result.map(Result.mapError(pageCodec.read(operation.id, continuation, paging, context, input), unreadable), (position) => ({ input, paging, position, consumed: continuation })),
            ),
          );
        };
        const pageAt = (raw: Json, subject = context.subject) =>
          Result.flatMap(positionOf(raw), ({ input, paging: declared, position, consumed }) =>
            Result.map(Result.mapError(requestOf(operation, input, none, position?.cursor, subject), refusalOf), (built) => ({
              input,
              consumed,
              paging: declared,
              request: position?.values === undefined ? built : { ...built, url: pageCodec.append(built, position).href },
            })),
          );
        const { evidence } = operation.declaration;
        const pages = pagesOf(operation);
        const list: Role<Json, Paged> = {
          request: (raw) => sure(pageAt(raw), "the current page").request,
          decode: (reply, raw) =>
            Effect.flatMap(decodeRead(operation)(reply), (items): Effect.Effect<Paged, UpstreamChanged | OriginDenied> => {
              const { input, consumed, paging: declared, request } = sure(pageAt(raw), "the current page");
              const body = readBody(reply.body);
              const next = pageCodec.select(body, declared.next);
              if (Result.isFailure(next)) return Effect.fail(unchanged(operation));
              const issued = pageCodec.issue(operation.id, declared, context, input, { request, next: next.success });
              if (Result.isFailure(issued)) return Effect.fail(issued.failure === "OriginDenied" ? new OriginDenied({ operation: operation.id }) : unchanged(operation));
              const value = issued.success === undefined ? { items } : { items, continuation: issued.success };
              return Effect.succeed(evidence === undefined ? { value } : { value, page: pageOf(operation.id, evidence, context, { input, body, value: items, consumed, issued: issued.success }) });
            }),
        };
        const binding: ReadBinding = {
          ...keysOf(operation),
          task: { kind: "listPaged", list, ...(pages === undefined ? {} : { pages }) },
          screen: (raw) => Result.map(pageAt(raw, screening), () => undefined),
          ...withRows(rowsOf(operation, true), (value) => [isObject(value) ? (value["items"] ?? []) : []]),
        };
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
        const write: WriteRole<{ readonly input: Json; readonly token: Token }, Json> = {
          request: ({ token: { request } }) => request,
          decode: (reply, { input, token: { value } }) => decodeWrite(writeOperation)(reply, sure(inputFor(input), "the input"), new Map<RoleName, Json>([["token", value]])),
        };
        const binding: WriteBinding = {
          ...keysOf(writeOperation),
          task: { kind: "tokenThenWrite", live, token, write, target: (raw) => (target === undefined ? "" : textOf(own(sure(inputFor(raw), "the input"), target.key) ?? null)) },
          screen: (raw) => (writeOperation.declaration.condition === undefined ? Result.fail<ToolResultError>({ _tag: "UpstreamChanged" }) : screenOf([liveOperation, tokenOperation])(raw)),
          canonical: (raw) => sure(Result.flatMap(translateInput(tool, raw), (input) => (isObject(input) ? Result.succeed(input) : Result.fail("InputInvalid"))), "the input"),
          ...ruledBy(writeOperation.declaration, undefined),
          ...(writeOperation.declaration.invalidates === undefined ? {} : { invalidates: staleAfter(writeOperation.declaration.invalidates) }),
        };
        return Result.succeed(binding);
      }
      case "write": {
        const operation = operationOf(task.write);
        const { declaration } = operation;
        const { live, message, undo } = task;
        const liveOperation = live === undefined ? undefined : operationOf(live.operation);
        const sentFor = (raw: Json) => Result.flatMap(inputFor(raw), (input) => Result.fromNullishOr(sentInput(task, input), () => "InputInvalid" as const));
        const unique = (): Unique => Object.fromEntries(Object.entries(declaration.request?.slots ?? {}).flatMap(([slot, value]) => (value.from === "unique" ? [[slot, made[value.as]()]] : [])));
        const rolesWith = (found: Json | undefined): ReadonlyMap<RoleName, Json> => (found === undefined ? none : new Map<RoleName, Json>([["live", found]]));
        const judged = (value: Json | undefined, raw: Json): Effect.Effect<Json | undefined, Ended | TargetMismatch | UpstreamChanged> => {
          if (live === undefined || liveOperation === undefined) return Effect.succeed(undefined);
          const input = sure(sentFor(raw), "the input");
          const [found, ...more] = matchingRows(live, (Array.isArray(value) ? value : [value ?? null]).filter(isObject), input);
          if (more.length === 0 && found === undefined && live.row !== undefined) return Effect.fail(new Ended({ value: { state: live.row.none } }));
          const row = found === undefined || more.length > 0 ? undefined : withOthers(live, found, context.subject);
          if (row === undefined) return Effect.fail(unchanged(liveOperation));
          if (targetOf(live, row, input) === undefined) return Effect.fail(new TargetMismatch({ operation: liveOperation.id, recipient: true }));
          const end = endOf(live, row);
          return end === undefined ? Effect.succeed(row) : Effect.fail(new Ended({ value: { state: end } }));
        };
        const contentOf = (raw: Json, found: Json | undefined): Json => {
          const input = sure(sentFor(raw), "the input");
          const to = live === undefined || !isObject(found) ? undefined : targetOf(live, found, input)?.to;
          return { to: to === undefined || !isObject(found) ? null : (own(found, to) ?? null), text: message === undefined ? null : (own(input, message.text) ?? null) };
        };
        const screened = screenOf([liveOperation ?? operation]);
        const binding: LiveWriteBinding = {
          ...keysOf(operation),
          task: {
            kind: "write",
            ...(liveOperation === undefined ? {} : { live: { request: firstOf(liveOperation), decode: decodeRead(liveOperation) } }),
            judge: judged,
            unique,
            request: (raw, found, values) => {
              const built = requestOf(operation, sure(sentFor(raw), "the input"), rolesWith(found), undefined, context.subject, values);
              return Result.isSuccess(built) ? Effect.succeed(built.success) : Effect.fail(new OriginDenied({ operation: operation.id }));
            },
            decode: (reply, { input: raw, live: found, unique: values, sentBefore }) =>
              Effect.map(decodeWrite(operation)(reply, sure(sentFor(raw), "the input"), rolesWith(found), values), (result) => ({
                state: "done",
                result,
                ...(undo === undefined ? {} : { undo }),
                ...(sentBefore === undefined || message === undefined ? {} : { sentBefore: new Date(sentBefore).toISOString() }),
              })),
            ...(message === undefined ? {} : { content: contentOf }),
          },
          screen: (raw) => (declaration.condition === undefined ? Result.fail<ToolResultError>({ _tag: "UpstreamChanged" }) : Result.flatMap(Result.mapError(sentFor(raw), refusalOf), () => screened(raw))),
          canonical: (raw) => sure(Result.flatMap(translateInput(tool, raw), (input) => Result.fromNullishOr(isObject(input) ? sentInput(task, input) : undefined, () => "InputInvalid" as const)), "the input"),
          ...ruledBy(declaration, message === undefined ? undefined : { look: message.read }),
          ...(declaration.invalidates === undefined ? {} : { invalidates: staleAfter(declaration.invalidates) }),
        };
        return Result.succeed(binding);
      }
      case "page": {
        const page = declaredPage(task.page);
        const { declaration } = page;
        const lookup = task.lookup === undefined ? undefined : { operation: operationOf(task.lookup.operation), when: task.lookup.when };
        const placeAt = (raw: Json) =>
          Result.flatMap(withoutContinuation(raw), ({ continuation, rest }) =>
            Result.flatMap(Result.mapError(inputAt(rest), refusalOf), (input) =>
              Result.flatMap(Result.mapError(pageCodec.read(page.id, continuation, pagesInTurn, context, input), unreadable), (position) => {
                const turned = position?.cursor ?? "1";
                return (continuation !== undefined && declaration.paging === undefined) || !ordinal.test(turned) ? Result.fail(refusalOf("InputInvalid")) : Result.succeed({ input, number: Number(turned) });
              }),
            ),
          );
        const visitAt = (raw: Json, found?: JsonObject): Result.Result<PageVisit, ToolResultError> =>
          Result.flatMap(placeAt(raw), ({ input, number }) =>
            Result.map(addressAt(page, input, number, found), (url) => ({
              account: context.account,
              operation: page.id,
              url,
              page: declaration.page,
              limit: wantedEntries(declaration, input),
              ...(declaration.paging?.kind === "pager" ? { pager: { within: declaration.paging.within, number } } : {}),
            })),
          );
        const lookupAt = (raw: Json, subject = context.subject) =>
          lookup === undefined ? Result.succeed(undefined) : Result.flatMap(placeAt(raw), ({ input }) => (Object.hasOwn(input, lookup.when) ? Result.mapError(requestOf(lookup.operation, input, none, undefined, subject), refusalOf) : Result.succeed(undefined)));
        const read: PageRole<Json, Json> = {
          lookup: (asked) => {
            const request = sure(lookupAt(asked), "the lookup");
            if (lookup === undefined || request === undefined) return undefined;
            return {
              request: () => request,
              decode: (reply, raw) =>
                Effect.flatMap(decodeRead(lookup.operation)(reply), (value): Effect.Effect<PageVisit, UpstreamChanged> => {
                  const found = isObject(value) ? value : undefined;
                  const misses = Object.values(declaration.request?.slots ?? {}).some((slot) => slot.from === "lookup" && lookupValueOf(slot, found) === undefined);
                  return misses ? Effect.fail(unchanged(lookup.operation)) : Effect.succeed(sure(visitAt(raw, found), "the page"));
                }),
            };
          },
          visit: (raw) => sure(visitAt(raw), "the page"),
          decode: (seen, visit, raw): Effect.Effect<Json, WriteDecodeFailure> => {
            if (seen.kind === "reply") return pageRefused(page, visit, seen.reply);
            if (seen.kind === "changed") return Effect.fail(unchanged(page));
            if (seen.kind === "absent") return Effect.succeed({ text: "", links: [], ageSeconds: 0 });
            const { input, number } = sure(placeAt(raw), "the page");
            const next = hasNextPage(declaration, seen.page) ? String(number + 1) : undefined;
            const issued = pageCodec.issue(page.id, pagesInTurn, context, input, { request: visit, next });
            const answer = Result.isFailure(issued) ? undefined : pageAnswer(page, task, { read: seen.page, ageSeconds: 0 }, visit.url, issued.success);
            return answer === undefined ? Effect.fail(unchanged(page)) : Effect.succeed(answer);
          },
        };
        if (declaration.cache !== undefined) {
          const pages: PagesRead = {
            asked: () => ({ pages: [page.id], subject: null }),
            rules: (raw) => pageRuleOf(page, sure(inputAt(raw), "the input")),
            visit: (_page, raw) => sure(visitAt(raw), "the page"),
            decode: pageSeen(page),
            answer: (raw, _subject, seen) => {
              const found = seen.get(page.id);
              if (found === undefined || ("notRead" in found && found.notRead === "time")) return Result.fail({ _tag: "NetworkUnavailable" });
              if ("notRead" in found) return found.notRead === "not_on_page" ? Result.succeed({ text: "", links: [], ageSeconds: 0 }) : Result.fail({ _tag: "UpstreamChanged" });
              const answer = pageAnswer(page, task, found, sure(visitAt(raw), "the page").url, undefined);
              return answer === undefined ? Result.fail({ _tag: "UpstreamChanged" }) : Result.succeed(answer);
            },
          };
          return Result.succeed<Binding>({ ...keysOf(page), task: { kind: "pages", read: pages }, screen: (raw) => Result.map(visitAt(raw), () => undefined) });
        }
        const binding: ReadBinding = {
          ...keysOf(page),
          task: { kind: "page", page: read },
          screen: (raw) => Result.flatMap(lookupAt(raw, screening), () => Result.map(visitAt(raw), () => undefined)),
        };
        return Result.succeed(binding);
      }
      case "sections": {
        const { head } = task;
        const headOperation = "operation" in head ? operationOf(head.operation) : undefined;
        const pages = pagesOfTask(task).map(declaredPage);
        const [firstPage] = pages;
        const keyed = headOperation ?? firstPage;
        if (keyed === undefined) return Result.fail({ _tag: "OriginsMixed", tool: name, origins });
        const inputOn = (input: JsonObject, subject: Json) => ({ ...input, [head.input]: "operation" in head ? (isObject(subject) ? (own(subject, head.id) ?? null) : null) : subject });
        const pagesAt = (input: JsonObject) => askedPages(task, askedSections(task, input));
        const whole = pageOfSubject(recipe.pages, task);
        const isSlashed = (subject: Json | undefined) => pages.some(({ id, declaration }) => slashedIn(`pages/${id}`, [declaration.path], (slot) => enteredAt(own(declaration.request?.slots ?? {}, slot), subject === undefined ? {} : { [head.input]: subject })) !== undefined);
        const pageInput = (raw: Json, subject: Json) => inputOn(sure(inputAt(raw), "the input"), subject);
        const read: PagesRead = {
          asked: (raw) => {
            const input = sure(inputAt(raw), "the input");
            return { pages: pagesAt(input), subject: own(input, head.input) ?? null };
          },
          ...(whole === undefined ? {} : { whole }),
          ...(headOperation === undefined || !("operation" in head)
            ? {}
            : {
                head: {
                  request: firstOf(headOperation),
                  decode: (reply: SessionReply) => Effect.flatMap(decodeRead(headOperation)(reply), (value) => (isObject(value) && own(value, head.id) !== undefined && !isSlashed(own(value, head.id)) ? Effect.succeed(value) : Effect.fail(unchanged(headOperation)))),
                },
              }),
          rules: (raw, subject) => pages.flatMap((page) => pageRuleOf(page, pageInput(raw, subject))),
          visit: (id, raw, subject) => {
            const page = declaredPage(id);
            const input = pageInput(raw, subject);
            return { account: context.account, operation: id, url: sure(addressAt(page, input), "the page"), page: page.declaration.page, limit: wantedEntries(page.declaration, input) };
          },
          decode: (seen, visit) => pageSeen(declaredPage(visit.operation))(seen, visit),
          answer: (raw, subject, seen) => Result.succeed(sectionsAnswer(recipe.pages, task, subject, askedSections(task, sure(inputAt(raw), "the input")), seen)),
        };
        return Result.succeed<Binding>({
          ...keysOf(keyed),
          task: { kind: "pages", read },
          screen: (raw) =>
            Result.flatMap(Result.mapError(inputAt(raw), refusalOf), (input) =>
              headOperation === undefined
                ? Result.map(Result.all(pagesAt(input).map((id) => addressAt(declaredPage(id), input))), () => undefined)
                : Result.map(Result.mapError(requestOf(headOperation, input, none, undefined, screening), refusalOf), () => undefined),
            ),
        });
      }
      case "press": {
        const press = declaredPress(task.press);
        const { declaration } = press;
        const { compare = [], invalidates, proof, repeatable, request, row } = declaration;
        if (declaration.effect === "read" || proof === undefined) return Result.fail({ _tag: "PartMissing", parts: [{ name: "form", pointer: pointerOf(["presses", press.id, "form"]) }] });
        const rowAt = ({ select, link }: NonNullable<typeof row>, input: JsonObject) =>
          Result.mapBoth(linkAddress(link, press.origin, input), { onFailure: () => refusalOf("InputInvalid"), onSuccess: (url) => ({ select, path: new URL(url).pathname }) });
        const placed = (raw: Json) =>
          Result.flatMap(Result.mapError(inputAt(raw), refusalOf), (input) =>
            Result.all({
              input: Result.succeed(input),
              url: addressAt(press, input),
              row: row === undefined ? Result.succeed(undefined) : rowAt(row, input),
              proof: Result.all({
                url: addressAt({ declaration: { path: proof.path, request: { ...(proof.query === undefined ? {} : { query: proof.query }), ...(request?.slots === undefined ? {} : { slots: request.slots }) } }, origin: press.origin }, input),
                shows: "row" in proof.shows ? Result.map(rowAt(proof.shows.row, input), (found) => ({ row: found })) : Result.succeed(proof.shows),
              }),
            }),
          );
        const binding: PressBinding = {
          ...keysOf(press),
          task: {
            kind: "press",
            visit: (raw, begun) => {
              const { input, url, row: found, proof: proven } = sure(placed(raw), "the press");
              return {
                account: context.account,
                operation: press.id,
                url,
                press: declaration,
                ...pressTimesOf(begun),
                compare: compare.map(({ select, input: field }) => ({ select, value: textOf(own(input, field) ?? "") })),
                proof: proven,
                ...(found === undefined ? {} : { row: found }),
              };
            },
            decode: pressSeen(press),
            done: { state: "done", ...(task.undo === undefined ? {} : { undo: task.undo }) },
            ...(repeatable === true ? {} : { content: ({ operation, url, row: at }) => ({ press: operation, page: url, ...(at === undefined ? {} : { row: at.path }) }) }),
          },
          screen: (raw) => Result.map(placed(raw), () => undefined),
          canonical: (raw) => sure(inputAt(raw), "the input"),
          ...ruledBy(declaration, repeatable === true ? undefined : task.read === undefined ? {} : { look: task.read }),
          ...(invalidates === undefined ? {} : { invalidates: invalidates.map(({ entity, key: field }) => ({ entity, key: (raw: Json) => textOf(own(sure(inputAt(raw), "the input"), field) ?? null) })) }),
        };
        return Result.succeed(binding);
      }
    }
  };

  const definitionOf = (name: string, tool: Tool): Result.Result<ToolDefinition, CompileFailure> => {
    if (tool.task.kind === "single" && recipe.document.operations[tool.task.operation]?.effect === "write") {
      return Result.fail({ _tag: "ShapeRefused", tool: name, refusals: [{ declaration: `tools.${name}.task`, field: "operation", pointer: pointerOf(["tools", name, "task", "operation"]), reason: "a single tool binds a read, because the dispatcher has no write binding for a single task" }] });
    }
    const schemas = toolSchemasOf(recipe, name, tool);
    if (Result.isFailure(schemas)) return Result.fail({ _tag: "ShapeRefused", tool: name, refusals: schemas.failure });
    const { input, output } = schemas.success;
    if (!objectRooted(input) || !objectRooted(output)) {
      return Result.fail({ _tag: "ShapeRefused", tool: name, refusals: [{ declaration: `tools.${name}`, field: "task", pointer: pointerOf(["tools", name, "task"]), reason: "the input and the result of a tool are objects" }] });
    }
    const described = { name, description: tool.description, input: input.codec, output: output.codec };
    return Result.succeed(
      mayChange(recipe, tool)
        ? { ...described, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, ...(changes(recipe.document, tool.task) ? { journaled: true as const } : {}) }
        : { ...described, annotations: { readOnlyHint: true } },
    );
  };

  const probeOf = (origin: string, operation: CompiledOperation): Result.Result<ProbeRole, CompileFailure> =>
    Result.match(requestOf(operation, {}, none), {
      onFailure: () => Result.fail({ _tag: "ProbeUnbuilt", origin, operation: operation.id }),
      onSuccess: (request) =>
        Result.succeed({
          observesRedirect: [...markers, ...signedOutMarkersOf(document)].some((marker) => "location" in marker),
          request: () => request,
          decode: (reply) =>
            Effect.map(classified(operation)(reply), (): Proof => {
              if (document.auth.kind === "anonymous") return { _tag: "Anonymous" };
              const { subject } = operation.declaration;
              const value = subject === undefined ? undefined : selected(readBody(reply.body), subject);
              return { _tag: "Subject", subject: typeof value === "string" ? value : undefined };
            }),
        }),
    });

  const compiled = Result.all(Object.fromEntries(Object.entries(document.tools).map(([name, tool]) => [name, compileTool(name, tool)] as const)));
  const defined = Result.all(Object.entries(document.tools).map(([name, tool]) => definitionOf(name, tool)));
  const probed = Result.all(Object.fromEntries([...recipe.origins].map(([origin, { probe }]) => [origin, probeOf(origin, operationOf(probe))] as const)));
  return Result.map(Result.all({ bindings: compiled, definitions: defined, probes: probed }), ({ bindings, definitions, probes: roles }) => ({
    bindings,
    definitions,
    probes: roles,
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
