import { Clock, Effect, Ref, Result, Schema } from "effect";
import { type Binding, type Call, type Coverage, type ErrorClass, type Exchange, Generation, type PageExchange, type PressExchange, type RecordedReply, type ReplayCase, type WriteState } from "./cases.ts";
import { endOf, type PressTask, rowsOf, sentInput, targetOf, withOthers, type WriteTask } from "./change.ts";
import { changes, type CompiledOperation, type CompiledRecipe, type Operand, type Operation, type Paging, redirectErrorOf, type RoleName, rolesOf, signInMayHaveChanged, statusErrorOf, translateInput } from "./document.ts";
import { advance, type PageBinding, pageOf, type Sequence } from "./evidence.ts";
import { chosenTask, isObject, type JsonObject, toolInputOf, turnsPages } from "./input.ts";
import { matchedOutcomes } from "./outcome.ts";
import type { PageTask, SectionsTask } from "./page.ts";
import { lookupSlots } from "./page-check.ts";
import { buildRequest, type ConcreteRequest, matches, sameJson, sameUrl, withValues } from "./request.ts";
import { type Body, compileSelector, evaluate, readBody, select } from "./selector.ts";
import { checkSource, type Json } from "./source.ts";
import { lookupValueOf, operandValueOf, slotValueOf } from "./values.ts";
import { askedPages, askedSections, hasNextPage, pageOfSubject, pageAnswer, type ReadSeen, sectionsAnswer, type Seen, visitAddress } from "./visit.ts";
import { type Loss, pagesOfCall, seenIn, type Visited, visitPages } from "./visits.ts";

export type { PageBinding } from "./evidence.ts";

type ErrorTag = typeof ErrorClass.Type;
export type Outcome = { readonly _tag: "result"; readonly value: Json } | { readonly _tag: "error"; readonly error: ErrorTag };

export type CaseFailure =
  | { readonly kind: "mismatch"; readonly occurrence: number; readonly expected: string; readonly observed: string }
  | { readonly kind: "extraAttempt"; readonly occurrence: number; readonly observed: string }
  | { readonly kind: "unusedExchange"; readonly occurrence: number; readonly expected: string }
  | { readonly kind: "outcome"; readonly expected: string; readonly observed: string };

export interface CallVerdict {
  readonly outcome: Outcome;
  readonly write: WriteState | undefined;
}

export interface CaseVerdict {
  readonly tool: string;
  readonly id: string;
  readonly passed: boolean;
  readonly attempts: number;
  readonly claims: number;
  readonly outcome: Outcome | undefined;
  readonly calls: ReadonlyArray<CallVerdict>;
  readonly coverage: ReadonlyArray<Coverage>;
  readonly repeated: ReadonlyArray<string>;
  readonly failures: ReadonlyArray<CaseFailure>;
}

interface Ledger {
  readonly next: number;
  readonly attempts: number;
}

type Recorded = ReplayCase["exchanges"][number];
type Claim<E = Recorded> = { readonly _tag: "Claimed"; readonly exchange: E } | { readonly _tag: "Missed"; readonly failure: CaseFailure };

type Halt = { readonly _tag: "Refused"; readonly error: ErrorTag } | Extract<Claim, { readonly _tag: "Missed" }>;

interface Called {
  readonly value: Json;
  readonly body: Body | undefined;
  readonly next: string | undefined;
  readonly request: ConcreteRequest;
}

type PageSeen = (ReadSeen & { readonly address: string }) | Exclude<Visited<Halt>, { readonly read: unknown }>;

const lossOf = (halt: Halt): Loss => (halt._tag !== "Refused" ? undefined : halt.error === "NetworkUnavailable" ? "page" : halt.error === "SessionUnavailable" ? "call" : undefined);

type WriteDecision = { readonly write: "committed"; readonly empty?: true } | { readonly write: "rejected" | "maybe_committed"; readonly error: ErrorTag };

type Values = NonNullable<PagePosition["values"]>;

export const boundLength = 512;

const bounded = (value: unknown) => {
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > boundLength ? `${text.slice(0, boundLength - 3)}...` : text;
};

const hasNoBody = (reply: RecordedReply) => !("json" in reply) && (!("text" in reply) || reply.text.trim() === "");
const textOf = (reply: RecordedReply) => ("text" in reply ? reply.text : JSON.stringify("json" in reply ? reply.json : null));

const own = <V>(record: { readonly [name: string]: V } | undefined, name: string): V | undefined => (record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined);
const haltOf = (error: ErrorTag): Halt => ({ _tag: "Refused", error });
const refused = (error: ErrorTag) => Effect.fail(haltOf(error));
const reasonAt = { NotFound: "not_on_page", Redirected: "page_changed", UpstreamChanged: "page_changed" } as const;
const isReason = (error: ErrorTag): error is keyof typeof reasonAt => Object.hasOwn(reasonAt, error);
const unquote = (value: string) => (value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value);
const selected = (body: Body | undefined, fragment: string): Json | undefined => {
  const selector = compileSelector(fragment);
  if (body === undefined || Result.isFailure(selector)) return undefined;
  return Result.getOrUndefined(select(body, selector.success));
};

const cursorIn = (body: Body | undefined, fragment: string): Result.Result<string | undefined, "UpstreamChanged"> => {
  const selector = compileSelector(fragment);
  if (Result.isFailure(selector) || body === undefined) return Result.fail("UpstreamChanged");
  const value = select(body, selector.success);
  if (Result.isFailure(value)) return Result.fail("UpstreamChanged");
  const cursor = value.success;
  if (cursor === undefined || cursor === null) return Result.succeed(undefined);
  if (typeof cursor === "string") return cursor.isWellFormed() ? Result.succeed(cursor) : Result.fail("UpstreamChanged");
  return typeof cursor === "number" ? Result.succeed(String(cursor)) : Result.fail("UpstreamChanged");
};

const pageNumber = /^(?:0|[1-9]\d{0,14})$/u;

const startOf = (paging: NumberedPaging) => (paging.kind === "offsetCount" ? 0 : paging.first);

const stepOf = (paging: NumberedPaging, rows: number) => (paging.kind === "pageNumber" ? 1 : paging.advance === "rows" ? rows : paging.size);

const numberAt = (paging: NumberedPaging, position: PagePosition | undefined) => (position?.cursor === undefined ? (paging.omitFirst === true ? undefined : startOf(paging)) : Number(position.cursor));

const pagingValue = (paging: Paging | undefined, name: string, position: PagePosition | undefined): Json | undefined => {
  switch (paging?.kind) {
    case "cursor":
      return paging.slot === name ? position?.cursor : undefined;
    case "offsetCount":
      return paging.offset === name ? numberAt(paging, position) : paging.count === name ? paging.size : undefined;
    case "pageNumber":
      return paging.page === name ? numberAt(paging, position) : undefined;
    default:
      return undefined;
  }
};

const nextAfter = ({ paging, evidence }: Pick<Operation, "paging" | "evidence">, position: PagePosition | undefined, { body, value }: { readonly body: Body | undefined; readonly value: Json }): Result.Result<string | undefined, "UpstreamChanged"> => {
  if (paging === undefined) return Result.succeed(undefined);
  if (paging.kind === "cursor" || paging.kind === "nextLink") return cursorIn(body, paging.next);
  if (!Array.isArray(value)) return Result.fail("UpstreamChanged");
  if (value.length === 0 || (evidence !== undefined && selected(body, evidence.end) === true)) return Result.succeed(undefined);
  return Result.succeed(String(Number(position?.cursor ?? startOf(paging)) + stepOf(paging, value.length)));
};

export const continuationOf = (operation: string, envelope: string) => `${operation}:1:${encodeURIComponent(envelope)}`;

const cursorOf = (operation: string, continuation: string | undefined) => {
  if (continuation === undefined) return Result.succeed(undefined);
  const prefix = continuationOf(operation, "");
  const payload = continuation.startsWith(prefix) ? continuation.slice(prefix.length) : undefined;
  if (payload === undefined) return Result.fail("InputInvalid" as const);
  try {
    return Result.succeed(decodeURIComponent(payload));
  } catch {
    return Result.fail("InputInvalid" as const);
  }
};

const LinkState = Schema.Struct({
  account: Schema.String,
  device: Schema.String,
  generation: Generation,
  input: Schema.Json,
  cursor: Schema.optionalKey(Schema.String),
  values: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))),
});
type LinkState = typeof LinkState.Type;
const decodeLinkState = Schema.decodeUnknownResult(LinkState);

const linkStateOf = (cursor: string): Result.Result<LinkState, "InputInvalid"> =>
  cursor.isWellFormed()
    ? Result.mapError(
        Result.flatMap(checkSource(new TextEncoder().encode(cursor)), (json) => decodeLinkState(json, { onExcessProperty: "error" })),
        () => "InputInvalid" as const,
      )
    : Result.fail("InputInvalid");

const declaredValues = (declared: ReadonlyArray<string>, values: Values) => {
  const names = new Set(values.map(({ name }) => name));
  return names.size === values.length && new Set(declared).size === declared.length && names.size === declared.length && declared.every((name) => names.has(name));
};

const shapedFor = (paging: Paging, { cursor, values }: LinkState) =>
  paging.kind === "nextLink" ? cursor === undefined && values !== undefined && declaredValues(paging.values, values) : cursor !== undefined && values === undefined && (paging.kind === "cursor" || pageNumber.test(cursor));

const byEntry = (left: readonly [string, string], right: readonly [string, string]) => {
  const [first, second] = [left.join("\u0000"), right.join("\u0000")];
  return first < second ? -1 : first > second ? 1 : 0;
};

const linkValues = (paging: Extract<Paging, { readonly kind: "nextLink" }>, request: Pick<ConcreteRequest, "url">, link: string): Result.Result<Values, "UpstreamChanged" | "OriginDenied"> => {
  if (!URL.canParse(link, request.url)) return Result.fail("UpstreamChanged");
  const [sent, target] = [new URL(request.url), new URL(link, request.url)];
  if (target.origin !== sent.origin) return Result.fail("OriginDenied");
  if (target.pathname !== sent.pathname) return Result.fail("UpstreamChanged");
  const paged = (name: string) => paging.values.includes(name);
  const fixed = (url: URL) => [...url.searchParams].filter(([name]) => !paged(name)).toSorted(byEntry);
  const values = [...target.searchParams].filter(([name]) => paged(name));
  if (!sameJson(fixed(sent), fixed(target))) return Result.fail("UpstreamChanged");
  if (values.length !== paging.values.length || new Set(values.map(([name]) => name)).size !== values.length) return Result.fail("UpstreamChanged");
  return Result.succeed(values.map(([name, value]) => ({ name, value })));
};

type NumberedPaging = Extract<Paging, { readonly kind: "offsetCount" | "pageNumber" }>;

export interface PagePosition {
  readonly cursor?: string;
  readonly values?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

const appendPosition = (request: Pick<ConcreteRequest, "url">, position: PagePosition | undefined) => withValues(request.url, position?.values ?? []);

const readPosition = (operation: string, continuation: string | undefined, paging: Paging, binding: PageBinding, input: Json): Result.Result<PagePosition | undefined, "InputInvalid" | "CursorExpired"> => {
  const cursor = cursorOf(operation, continuation);
  if (Result.isFailure(cursor)) return Result.fail(cursor.failure);
  if (cursor.success === undefined) return Result.succeed(undefined);
  const state = linkStateOf(cursor.success);
  if (Result.isFailure(state)) return Result.fail(state.failure);
  const bound = state.success;
  if (!shapedFor(paging, bound)) return Result.fail("InputInvalid");
  if (bound.account !== binding.account || bound.device !== binding.device || bound.generation !== binding.generation) return Result.fail("CursorExpired");
  if (!sameJson(bound.input, input)) return Result.fail("InputInvalid");
  return Result.succeed({ ...(bound.cursor === undefined ? {} : { cursor: bound.cursor }), ...(bound.values === undefined ? {} : { values: bound.values }) });
};

const issuePosition = (
  operation: string,
  paging: Paging,
  binding: PageBinding,
  input: Json,
  called: { readonly next: string | undefined; readonly request: Pick<ConcreteRequest, "url"> },
): Result.Result<string | undefined, "UpstreamChanged" | "OriginDenied"> => {
  if (called.next === undefined) return Result.succeed(undefined);
  const position = paging.kind === "nextLink" ? Result.map(linkValues(paging, called.request, called.next), (values): PagePosition => ({ values })) : Result.succeed<PagePosition>({ cursor: called.next });
  if (Result.isFailure(position)) return Result.fail(position.failure);
  const envelope = JSON.stringify({ account: binding.account, device: binding.device, generation: binding.generation, input, ...position.success });
  return Result.isFailure(linkStateOf(envelope)) ? Result.fail("UpstreamChanged") : Result.succeed(continuationOf(operation, envelope));
};

export const pageCodec = { value: pagingValue, next: nextAfter, append: appendPosition, read: readPosition, issue: issuePosition } as const;

const bindingOf = (binding: Binding | undefined): PageBinding & { readonly subject: string | undefined } => ({
  account: binding?.account ?? "",
  device: binding?.device ?? "",
  generation: binding?.generation ?? 0,
  subject: binding?.subject,
});

const sentIn = (recorded: Recorded) => ("request" in recorded ? recorded.request : "page" in recorded ? { page: recorded.page } : { press: recorded.press });

export const runCase = (recipe: CompiledRecipe, replayCase: ReplayCase): Effect.Effect<CaseVerdict> =>
  Effect.gen(function* () {
    const ledger = yield* Ref.make<Ledger>({ next: 0, attempts: 0 });
    const { exchanges } = replayCase;
    const document = recipe.document;
    const sequences = new Map<string, Sequence>();
    const coverage: Coverage[] = [];
    const repeated = new Set<string>();
    const failures: CaseFailure[] = [];

    const claim = <E extends Recorded>(observed: unknown, fits: (recorded: Recorded) => recorded is E) =>
      Effect.flatMap(
        Ref.modify(ledger, (state): [Claim<E>, Ledger] => {
          const expected = exchanges[state.next];
          const attempts = state.attempts + 1;
          if (expected === undefined) return [{ _tag: "Missed", failure: { kind: "extraAttempt", occurrence: state.next, observed: bounded(observed) } }, { ...state, attempts }];
          if (!fits(expected)) return [{ _tag: "Missed", failure: { kind: "mismatch", occurrence: state.next, expected: bounded(sentIn(expected)), observed: bounded(observed) } }, { ...state, attempts }];
          return [{ _tag: "Claimed", exchange: expected }, { next: state.next + 1, attempts }];
        }),
        (claimed) => (claimed._tag === "Claimed" ? Effect.succeed(claimed.exchange) : Effect.fail<Halt>(claimed)),
      );
    const send = (request: ConcreteRequest) => claim(request, (recorded): recorded is Exchange => "request" in recorded && matches(recorded.request, request));
    const visit = (page: PageExchange["page"]) => claim({ page }, (recorded): recorded is PageExchange => "page" in recorded && recorded.page.number === page.number && sameUrl(recorded.page.url, page.url));
    const press = (url: string) => claim({ press: { url } }, (recorded): recorded is PressExchange => "press" in recorded && sameUrl(recorded.press.url, url));

    const invokeCall = (step: Call, continuation: string | undefined) => {
      const tool = own(document.tools, step.tool ?? replayCase.tool);
      const binding = bindingOf(step.binding ?? replayCase.binding);
      const given = tool === undefined ? Result.fail("InputInvalid" as const) : Result.filterOrFail(translateInput(tool, step.input ?? replayCase.input), isObject, () => "InputInvalid" as const);
      const chosen = tool === undefined ? Result.fail("InputInvalid" as const) : Result.flatMap(given, (translated) => chosenTask(recipe, tool, translated));
      const validated = Result.flatMap(Result.all({ translated: given, task: chosen }), ({ translated, task }) =>
        Result.flatMap(toolInputOf(recipe, task, translated), (taken) => Result.fromNullishOr(task.kind === "write" ? sentInput(task, taken) : taken, () => "InputInvalid" as const)),
      );
      const input = Result.getOrElse(validated, (): JsonObject => ({}));
      const writes = tool !== undefined && changes(document, tool.task);
      let write: WriteState | undefined = writes ? "not_sent" : undefined;

      const operandValue = (operand: Operand, roles: ReadonlyMap<RoleName, Json>): Json | undefined => {
        switch (operand.from) {
          case "input":
            return operandValueOf(operand, input);
          case "role": {
            const output = roles.get(operand.role);
            return isObject(output) ? own(output, operand.field) : undefined;
          }
          case "binding":
            return binding.subject;
          case "unique":
            return own(replayCase.unique, operand.slot);
          case "const":
            return operand.value;
        }
      };

      const decideWrite = (operation: CompiledOperation, reply: RecordedReply | undefined, roles: ReadonlyMap<RoleName, Json>): WriteDecision => {
        const { outcomes } = operation.declaration;
        if (reply === undefined) return { write: "maybe_committed", error: "OutcomeUnknown" };
        if (reply.status >= 300 && reply.status < 400) return { write: "maybe_committed", error: "OutcomeUnknown" };
        if (signInMayHaveChanged(operation.declaration, reply.status)) return { write: "maybe_committed", error: "OutcomeUnknown" };
        const matched = matchedOutcomes(outcomes ?? [], { status: reply.status, text: hasNoBody(reply) ? "" : textOf(reply) }, (operand) => operandValue(operand, roles));
        const settled = new Set(matched.map(({ outcome }) => outcome));
        const [only] = settled;
        if (settled.size !== 1 || only === undefined || only === "unknown") return { write: "maybe_committed", error: "OutcomeUnknown" };
        if (only === "committed") return { write: "committed", ...(matched.some(({ empty }) => empty === true) ? { empty: true as const } : {}) };
        return { write: "rejected", error: statusErrorOf(document, reply.status) ?? "UpstreamChanged" };
      };

      const resultOf = (operation: CompiledOperation, reply: RecordedReply | undefined) => (reply === undefined ? undefined : Result.getOrUndefined(evaluate(operation.projection, textOf(reply), operation.output.codec)));

      const checkRepeat = (id: string, operation: CompiledOperation, { reply, repeat }: { readonly reply: RecordedReply | undefined; readonly repeat: RecordedReply }, roles: ReadonlyMap<RoleName, Json>) => {
        if (write === "rejected" || operation.declaration.effect === "read") {
          failures.push({ kind: "outcome", expected: "a repeat only on a write that the site may have applied", observed: `a repeat on ${id}` });
          return;
        }
        repeated.add(id);
        const decided = decideWrite(operation, repeat, roles).write;
        if (decided === "rejected") failures.push({ kind: "outcome", expected: `a repeat of ${id} that is not rejected`, observed: `a repeat with status ${repeat.status}` });
        const [first, second] = [resultOf(operation, reply), resultOf(operation, repeat)];
        if (decided !== "committed" || (first !== undefined && second !== undefined && sameJson(first, second))) return;
        failures.push({
          kind: "outcome",
          expected: `a repeat of ${id} with the result of the first reply or with an unknown outcome (the request needs a value that the site accepts only once)`,
          observed: `a committed repeat with status ${repeat.status} without the result of the first reply`,
        });
      };

      const probes = new Set([...recipe.origins.values()].map(({ probe }) => probe));
      const probeErrorOf = (url: URL, reply: RecordedReply, text: string, body: Body | undefined) => {
        if (reply.status >= 300 && reply.status < 400) return redirectErrorOf(document, url.href, reply);
        if (!("text" in reply || "json" in reply)) return undefined;
        const marked = (document.auth.checkpoint ?? []).some((marker) => ("text" in marker ? text.includes(marker.text) : "selector" in marker && selected(body, marker.selector) !== undefined));
        return marked ? "AccountCheckpoint" : undefined;
      };

      const call = (id: string, roles: ReadonlyMap<RoleName, Json>, paging: PagePosition = {}): Effect.Effect<Called, Halt> =>
        Effect.gen(function* () {
          const operation = recipe.operations.get(id);
          if (operation === undefined) return yield* refused("UpstreamChanged");
          const { declaration } = operation;
          const declared = isObject(declaration.input) && isObject(declaration.input["properties"]) ? Object.keys(declaration.input["properties"]) : [];
          const given = Object.fromEntries(declared.flatMap((name) => (Object.hasOwn(input, name) ? [[name, input[name] ?? null] as const] : [])));
          const slots = declaration.request?.slots ?? {};
          const derived = recipe.origins.get(operation.origin)?.derived;
          const signedOut = document.auth.kind !== "anonymous" && binding.subject === undefined;
          const missingCookies: string[] = [];
          const valueOf = (name: string): Json | undefined => {
            const slot = own(slots, name);
            if (slot === undefined) return pagingValue(declaration.paging, name, paging);
            if (slot.from === "input") return slotValueOf(slot, given);
            if (slot.from === "unique") return own(replayCase.unique, name);
            if (slot.from === "binding") return binding.subject ?? "subject";
            if (slot.from === "role") {
              const output = roles.get(slot.role);
              return isObject(output) ? own(output, slot.field) : undefined;
            }
            const value = own(derived, slot.value);
            const cookie = value === undefined ? undefined : own(replayCase.cookies, value.cookie);
            if (value === undefined || cookie === undefined) {
              missingCookies.push(slot.value);
              return undefined;
            }
            return value.transform === "unquote" ? unquote(cookie) : cookie;
          };
          const built = buildRequest(declaration, operation.origin, valueOf);
          if (missingCookies.length > 0) return yield* refused(signedOut ? "SignedOut" : "UpstreamChanged");
          if (Result.isFailure(built)) return yield* refused(built.failure._tag === "RouteRefused" && built.failure.reason === "foreignOrigin" ? "OriginDenied" : "InputInvalid");
          if (signedOut) return yield* refused("SignedOut");
          const url = appendPosition(built.success, paging);
          if (url.origin !== operation.origin) return yield* refused("OriginDenied");
          const request = { ...built.success, url: url.href };
          const { reply, repeat } = yield* send(request);
          const decision = declaration.effect === "write" ? decideWrite(operation, reply, roles) : undefined;
          if (decision !== undefined) write = decision.write;
          if (repeat !== undefined) checkRepeat(id, operation, { reply, repeat }, roles);
          if (decision !== undefined && decision.write !== "committed") return yield* refused(decision.error);
          if (reply === undefined) return yield* refused("NetworkUnavailable");
          const text = textOf(reply);
          const body = readBody(text);
          if (decision === undefined) {
            const probeError = reply.status !== 429 && reply.status !== 999 && probes.has(id) ? probeErrorOf(url, reply, text, body) : undefined;
            if (probeError !== undefined) return yield* refused(probeError);
            if (reply.status >= 300 && reply.status < 400) return yield* refused("Redirected");
            const mapped = statusErrorOf(document, reply.status);
            if (mapped !== undefined) return yield* refused(mapped);
            if (reply.status < 200 || reply.status >= 300) return yield* refused("UpstreamChanged");
            if (declaration.subject !== undefined && selected(body, declaration.subject) !== binding.subject) return yield* refused("SessionChanged");
          }
          const projected = decision?.write === "committed" && decision.empty === true ? Result.succeed<Json>({}) : evaluate(operation.projection, text, operation.output.codec);
          if (Result.isFailure(projected)) return yield* refused(decision === undefined ? "UpstreamChanged" : "OutcomeUnknown");
          const next = nextAfter(declaration, paging, { body, value: projected.success });
          if (Result.isFailure(next)) return yield* refused(next.failure);
          return { value: projected.success, body, next: next.success, request };
        });

      const page = (id: string, operation: CompiledOperation, called: Called, issued: string | undefined) => {
        const { evidence } = operation.declaration;
        if (evidence === undefined) return;
        const covered = advance(sequences, pageOf(id, evidence, binding, { input, body: called.body, value: called.value, consumed: continuation, issued }));
        if (covered !== undefined) coverage.push(covered);
      };

      const paged = (id: string, roles: Map<RoleName, Json>) =>
        Effect.gen(function* () {
          const operation = recipe.operations.get(id);
          const paging = operation?.declaration.paging;
          if (operation === undefined || paging === undefined) return yield* refused("UpstreamChanged");
          const bound = readPosition(id, continuation, paging, binding, input);
          if (Result.isFailure(bound)) return yield* refused(bound.failure);
          const called = yield* call(id, roles, bound.success ?? {});
          const issued = issuePosition(id, paging, binding, input, called);
          if (Result.isFailure(issued)) return yield* refused(issued.failure);
          page(id, operation, called, issued.success);
          return issued.success === undefined ? { items: called.value } : { items: called.value, continuation: issued.success };
        });

      const declaredPage = (id: string) => {
        const page = recipe.pages.get(id);
        return page === undefined ? refused("UpstreamChanged") : Effect.succeed(page);
      };

      const seenAt = (id: string, given: JsonObject, ordinal = 1, found?: JsonObject): Effect.Effect<PageSeen, Halt> =>
        Effect.gen(function* () {
          const { declaration, origin } = yield* declaredPage(id);
          const url = visitAddress(declaration, origin, given, ordinal, found);
          if (Result.isFailure(url)) return yield* refused("InputInvalid");
          const exchange = yield* visit({ url: url.success, ...(declaration.paging?.kind === "pager" && ordinal > 1 ? { number: ordinal } : {}) });
          if ("failed" in exchange) return isReason(exchange.failed) ? { notRead: reasonAt[exchange.failed], failure: haltOf(exchange.failed) } : yield* refused(exchange.failed);
          return "absent" in exchange ? { notRead: "not_on_page" } : { read: exchange.read, ageSeconds: 0, address: url.success };
        });

      const pageTask = (task: PageTask) =>
        Effect.gen(function* () {
          const page = yield* declaredPage(task.page);
          const paging: Paging = { kind: "cursor", next: "#", slot: "page" };
          const position = readPosition(task.page, continuation, paging, binding, input);
          if (Result.isFailure(position)) return yield* refused(position.failure);
          const ordinal = Number(position.success?.cursor ?? 1);
          const { lookup } = task;
          const found = lookup === undefined || !Object.hasOwn(input, lookup.when) ? undefined : (yield* call(lookup.operation, new Map())).value;
          const slots = lookupSlots(page.declaration);
          if (found !== undefined && slots.some(([, slot]) => lookupValueOf(slot, isObject(found) ? found : undefined) === undefined)) return yield* refused("UpstreamChanged");
          const seen = yield* seenAt(task.page, input, ordinal, isObject(found) ? found : undefined);
          if (!("read" in seen)) return seen.failure === undefined ? { text: "", links: [], ageSeconds: 0 } : yield* Effect.fail(seen.failure);
          const issued = issuePosition(task.page, paging, binding, input, { next: hasNextPage(page.declaration, seen.read) ? String(ordinal + 1) : undefined, request: { url: page.origin } });
          if (Result.isFailure(issued)) return yield* refused(issued.failure);
          return pageAnswer(page, task, seen, seen.address, issued.success) ?? (yield* refused("UpstreamChanged"));
        });

      const sectionsTask = (task: SectionsTask) =>
        Effect.gen(function* () {
          const { head } = task;
          const subject = "operation" in head ? (yield* call(head.operation, new Map())).value : (own(input, head.input) ?? null);
          const id = "operation" in head ? (isObject(subject) ? own(subject, head.id) : undefined) : subject;
          if (id === undefined) return yield* refused("UpstreamChanged");
          const asked = askedSections(task, input);
          const pages = pagesOfCall(askedPages(task, asked));
          const visits = yield* visitPages(pages.loaded, yield* Clock.currentTimeMillis, lossOf, (page) => seenAt(page, { ...input, [head.input]: id }), pageOfSubject(recipe.pages, task));
          const seen = seenIn(visits, new Map(), 0);
          if (Result.isFailure(seen)) return yield* Effect.fail(seen.failure);
          return sectionsAnswer(recipe.pages, task, subject, asked, new Map<string, Seen>([...pages.left.map((page) => [page, { notRead: "call_limit" }] as const), ...seen.success]));
        });

      const writeTask = ({ live, write: id, undo }: WriteTask, roles: Map<RoleName, Json>) =>
        Effect.gen(function* () {
          if (live !== undefined) {
            const { value } = yield* call(live.operation, roles);
            const [found, ...more] = rowsOf(live, (Array.isArray(value) ? value : [value]).filter(isObject), input);
            if (more.length > 0) return yield* refused("UpstreamChanged");
            if (found === undefined) return live.row === undefined ? yield* refused("UpstreamChanged") : { state: live.row.none };
            const row = withOthers(live, found, binding.subject);
            if (row === undefined) return yield* refused("UpstreamChanged");
            if (targetOf(live, row, input) === undefined) return yield* refused("RecipientMismatch");
            const end = endOf(live, row);
            if (end !== undefined) return { state: end };
            roles.set("live", row);
          }
          return { state: "done", result: (yield* call(id, roles)).value, ...(undo === undefined ? {} : { undo }) };
        });

      const pressTask = ({ press: id, undo }: PressTask) =>
        Effect.gen(function* () {
          const pressed = recipe.presses.get(id);
          if (pressed === undefined) return yield* refused("UpstreamChanged");
          const url = visitAddress(pressed.declaration, pressed.origin, input);
          if (Result.isFailure(url)) return yield* refused("InputInvalid");
          const exchange = yield* press(url.success);
          if ("failed" in exchange) return yield* refused(exchange.failed);
          const { did } = exchange;
          if (writes) write = did === undefined ? "maybe_committed" : did.state === "done" ? "committed" : "not_sent";
          if (did === undefined) return yield* refused(writes ? "OutcomeUnknown" : "NetworkUnavailable");
          return { ...did, ...(undo === undefined || did.state !== "done" ? {} : { undo }) };
        });

      const invoke: Effect.Effect<Json, Halt> = Effect.gen(function* () {
        if (Result.isFailure(chosen) || Result.isFailure(validated)) return yield* refused("InputInvalid");
        const task = chosen.success;
        const roles = new Map<RoleName, Json>();
        if (continuation !== undefined && task.kind !== "listPaged" && !turnsPages(recipe, task)) return yield* refused("InputInvalid");
        switch (task.kind) {
          case "single":
            return (yield* call(task.operation, roles)).value;
          case "lookupThenRead": {
            roles.set("lookup", (yield* call(task.lookup, roles)).value);
            return (yield* call(task.read, roles)).value;
          }
          case "listPaged":
            return yield* paged(task.list, roles);
          case "listThenDetail": {
            const list = yield* call(task.list, roles);
            if (!Array.isArray(list.value) || list.value.length > task.cap) return yield* refused("UpstreamChanged");
            return { items: yield* Effect.forEach(list.value, (item) => Effect.map(call(task.detail, new Map([["list", item]])), ({ value }) => value)) };
          }
          case "page":
            return yield* pageTask(task);
          case "sections":
            return yield* sectionsTask(task);
          case "write":
            return yield* writeTask(task, roles);
          case "press":
            return yield* pressTask(task);
          case "tokenThenWrite": {
            const live = yield* call(task.live, roles);
            roles.set("live", live.value);
            const liveOperation = recipe.operations.get(task.live)?.declaration;
            const target = recipe.operations.get(task.write)?.declaration.invalidates?.find(({ entity }) => entity === liveOperation?.output.entity);
            const key = target === undefined ? undefined : own(document.entities, target.entity)?.key;
            const returned = key !== undefined && isObject(live.value) ? own(live.value, key) : undefined;
            const addressed = target === undefined ? undefined : own(input, target.key);
            if (returned === undefined || addressed === undefined || !sameJson(returned, addressed)) return yield* refused("UpstreamChanged");
            roles.set("token", (yield* call(task.token, roles)).value);
            return (yield* call(task.write, roles)).value;
          }
        }
      });

      return Effect.map(Effect.result(invoke), (settled) => ({ settled, write }));
    };

    const steps: ReadonlyArray<Call> = [
      { tool: replayCase.tool, input: replayCase.input, ...(replayCase.continuation === undefined ? {} : { continuation: replayCase.continuation }), ...(replayCase.binding === undefined ? {} : { binding: replayCase.binding }), expect: replayCase.expect },
      ...(replayCase.then ?? []),
    ];
    const verdicts: CallVerdict[] = [];
    let halted = false;
    for (const step of steps) {
      const previous = verdicts.at(-1)?.outcome;
      const followed = previous?._tag === "result" && isObject(previous.value) ? own(previous.value, "continuation") : undefined;
      const continuation = step.follow === true ? (typeof followed === "string" ? followed : "") : step.continuation;
      const { settled, write } = yield* invokeCall(step, continuation);
      if (Result.isFailure(settled) && settled.failure._tag === "Missed") {
        failures.push(settled.failure.failure);
        halted = true;
        break;
      }
      const outcome: Outcome = Result.isSuccess(settled) ? { _tag: "result", value: settled.success } : { _tag: "error", error: settled.failure._tag === "Refused" ? settled.failure.error : "UpstreamChanged" };
      verdicts.push({ outcome, write });
      const expected = step.expect;
      const met = ("result" in expected ? outcome._tag === "result" && sameJson(expected.result, outcome.value) : outcome._tag === "error" && outcome.error === expected.error) && (expected.write === undefined || expected.write === write);
      const observed = { ...(outcome._tag === "result" ? { result: outcome.value } : { error: outcome.error }), ...(write === undefined ? {} : { write }) };
      if (!met) failures.push({ kind: "outcome", expected: bounded(expected), observed: bounded(observed) });
    }
    const state = yield* Ref.get(ledger);
    if (!halted) {
      if (replayCase.coverage !== undefined && !sameJson(replayCase.coverage, coverage)) failures.push({ kind: "outcome", expected: bounded({ coverage: replayCase.coverage }), observed: bounded({ coverage }) });
      exchanges.slice(state.next).forEach((recorded, index) => failures.push({ kind: "unusedExchange", occurrence: state.next + index, expected: bounded(sentIn(recorded)) }));
    }
    return { tool: replayCase.tool, id: replayCase.id, passed: failures.length === 0, attempts: state.attempts, claims: state.next, outcome: halted ? undefined : verdicts.at(-1)?.outcome, calls: verdicts, coverage, repeated: [...repeated], failures };
  });

export const runCases = (recipe: CompiledRecipe, cases: ReadonlyArray<ReplayCase>) => Effect.forEach(cases, (replayCase) => runCase(recipe, replayCase));

export const writesWithoutRepeat = (recipe: CompiledRecipe, verdicts: ReadonlyArray<CaseVerdict>): ReadonlyArray<string> => {
  const writes = Object.values(recipe.document.tools).flatMap(({ task }) => rolesOf(task).flatMap(([, id]) => (recipe.operations.get(id)?.declaration.effect === "write" ? [id] : [])));
  return [...new Set(writes)].filter((id) => !verdicts.some(({ repeated }) => repeated.includes(id)));
};
