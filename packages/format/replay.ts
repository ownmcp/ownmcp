import { Effect, Ref, Result, Schema } from "effect";
import { type Binding, type Call, type Coverage, type ErrorClass, Generation, type RecordedReply, type ReplayCase, type WriteState } from "./cases.ts";
import { type CompiledOperation, type CompiledRecipe, type Operand, type Paging, type RoleName, rolesOf, translateInput } from "./document.ts";
import { isObject, type JsonObject, toolInputOf } from "./input.ts";
import { canonicalJson } from "./json.ts";
import { buildRequest, type ConcreteRequest, matches, sameJson } from "./request.ts";
import { type Body, compileSelector, evaluate, readBody, select } from "./selector.ts";
import { checkSource, type Json } from "./source.ts";

type ErrorTag = typeof ErrorClass.Type;
export type Outcome = { readonly _tag: "result"; readonly value: Json } | { readonly _tag: "error"; readonly error: ErrorTag };

export type CaseFailure =
  | { readonly kind: "mismatch"; readonly occurrence: number; readonly expected: string; readonly observed: string }
  | { readonly kind: "extraAttempt"; readonly occurrence: number; readonly observed: string }
  | { readonly kind: "unusedExchange"; readonly occurrence: number; readonly expected: string }
  | { readonly kind: "outcome"; readonly expected: string; readonly observed: string }
  | { readonly kind: "unsupported"; readonly reason: string };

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
  readonly failures: ReadonlyArray<CaseFailure>;
}

interface Ledger {
  readonly next: number;
  readonly attempts: number;
}

type Claim = { readonly _tag: "Claimed"; readonly reply: RecordedReply | undefined } | { readonly _tag: "Missed"; readonly failure: CaseFailure };

type Halt = { readonly _tag: "Refused"; readonly error: ErrorTag } | { readonly _tag: "Unsupported"; readonly reason: string } | Extract<Claim, { readonly _tag: "Missed" }>;

interface Called {
  readonly value: Json;
  readonly body: Body | undefined;
  readonly next: string | undefined;
  readonly request: ConcreteRequest;
}

export interface PageBinding {
  readonly account: string;
  readonly device: string;
  readonly generation: number;
}

interface Sequence extends PageBinding {
  readonly operation: string;
  readonly filter: JsonObject;
  readonly epoch: Json | undefined;
  readonly identities: ReadonlyArray<Json>;
  readonly valid: boolean;
}

type Anchor = Sequence | "start" | "unanchored";

type Values = NonNullable<PagePosition["values"]>;

export const boundLength = 512;

const bounded = (value: unknown) => {
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > boundLength ? `${text.slice(0, boundLength - 3)}...` : text;
};

const own = <V>(record: { readonly [name: string]: V } | undefined, name: string): V | undefined => (record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined);
const refused = (error: ErrorTag) => Effect.fail<Halt>({ _tag: "Refused", error });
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

const shapedFor = (paging: ContinuedPaging, state: LinkState) =>
  paging.kind === "cursor" ? state.cursor !== undefined && state.values === undefined : state.cursor === undefined && state.values !== undefined && declaredValues(paging.values, state.values);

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

export type ContinuedPaging = Extract<Paging, { readonly kind: "cursor" | "nextLink" }>;

export interface PagePosition {
  readonly cursor?: string;
  readonly values?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

const appendPosition = (request: Pick<ConcreteRequest, "url">, position: PagePosition | undefined) => {
  const url = new URL(request.url);
  for (const { name, value } of position?.values ?? []) url.searchParams.append(name, value);
  return url;
};

const readPosition = (operation: string, continuation: string | undefined, paging: ContinuedPaging, binding: PageBinding, input: Json): Result.Result<PagePosition | undefined, "InputInvalid" | "CursorExpired"> => {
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
  paging: ContinuedPaging,
  binding: PageBinding,
  input: Json,
  called: { readonly next: string | undefined; readonly request: Pick<ConcreteRequest, "url"> },
): Result.Result<string | undefined, "UpstreamChanged" | "OriginDenied"> => {
  if (called.next === undefined) return Result.succeed(undefined);
  const position = paging.kind === "cursor" ? Result.succeed<PagePosition>({ cursor: called.next }) : Result.map(linkValues(paging, called.request, called.next), (values): PagePosition => ({ values }));
  if (Result.isFailure(position)) return Result.fail(position.failure);
  const envelope = JSON.stringify({ account: binding.account, device: binding.device, generation: binding.generation, input, ...position.success });
  return Result.isFailure(linkStateOf(envelope)) ? Result.fail("UpstreamChanged") : Result.succeed(continuationOf(operation, envelope));
};

export const pageCodec = { select: cursorIn, append: appendPosition, read: readPosition, issue: issuePosition } as const;

const bindingOf = (binding: Binding | undefined): PageBinding & { readonly subject: string | undefined } => ({
  account: binding?.account ?? "",
  device: binding?.device ?? "",
  generation: binding?.generation ?? 0,
  subject: binding?.subject,
});

export const runCase = (recipe: CompiledRecipe, replayCase: ReplayCase): Effect.Effect<CaseVerdict> =>
  Effect.gen(function* () {
    const ledger = yield* Ref.make<Ledger>({ next: 0, attempts: 0 });
    const { exchanges } = replayCase;
    const document = recipe.document;
    const sequences = new Map<string, Sequence>();
    const coverage: Coverage[] = [];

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

    const invokeCall = (step: Call, continuation: string | undefined) => {
      const tool = own(document.tools, step.tool ?? replayCase.tool);
      const binding = bindingOf(step.binding ?? replayCase.binding);
      const validated = tool === undefined ? Result.fail("InputInvalid" as const) : Result.flatMap(translateInput(tool, step.input ?? replayCase.input), (translated) => toolInputOf(recipe, tool.task, translated));
      const input = Result.getOrElse(validated, (): JsonObject => ({}));
      const writes = tool !== undefined && rolesOf(tool.task).some(([, id]) => recipe.operations.get(id)?.declaration.effect === "write");
      let write: WriteState | undefined = writes ? "not_sent" : undefined;

      const operandValue = (operand: Operand, roles: ReadonlyMap<RoleName, Json>): Json | undefined => {
        switch (operand.from) {
          case "input":
            return own(input, operand.field);
          case "role": {
            const output = roles.get(operand.role);
            return isObject(output) ? own(output, operand.field) : undefined;
          }
          case "binding":
            return binding.subject;
          case "const":
            return operand.value;
        }
      };

      const settleWrite = (operation: CompiledOperation, reply: RecordedReply, body: Body | undefined, roles: ReadonlyMap<RoleName, Json>) => {
        const { outcomes } = operation.declaration;
        const matched = (outcomes ?? []).filter(({ status, equal = {} }) => {
          const statuses = typeof status === "number" ? [status] : status;
          return (
            statuses.includes(reply.status) &&
            Object.entries(equal).every(([pointer, operand]) => {
              const [observed, expected] = [selected(body, pointer), operandValue(operand, roles)];
              return observed !== undefined && expected !== undefined && sameJson(observed, expected);
            })
          );
        });
        const settled = new Set(matched.map(({ outcome }) => outcome));
        const [only] = settled;
        return settled.size === 1 && only !== undefined ? only : "unknown";
      };

      const probes = new Set([...recipe.origins.values()].map(({ probe }) => probe));
      const checkpointed = (url: URL, reply: RecordedReply, text: string, body: Body | undefined) => {
        const redirected = reply.status >= 300 && reply.status < 400;
        return (document.auth.checkpoint ?? []).some((marker) => {
          if ("location" in marker) {
            const location = reply.redirect ?? Object.entries(reply.headers ?? {}).find(([name]) => name.toLowerCase() === "location")?.[1];
            const target = redirected && location !== undefined ? URL.parse(location, url.href) : null;
            return target?.origin === url.origin && target.pathname.startsWith(marker.location);
          }
          if (redirected || !("text" in reply || "json" in reply)) return false;
          return "text" in marker ? text.includes(marker.text) : selected(body, marker.selector) !== undefined;
        });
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
          const qualified = declaration.subject !== undefined || Object.values(slots).some((slot) => slot.from === "binding");
          if (qualified && binding.subject === undefined) return yield* refused("SignedOut");
          const missingCookies: string[] = [];
          const valueOf = (name: string): Json | undefined => {
            const slot = own(slots, name);
            if (slot === undefined) return declaration.paging?.kind === "cursor" && declaration.paging.slot === name ? paging.cursor : undefined;
            if (slot.from === "input") return own(given, slot.field);
            if (slot.from === "binding") return binding.subject;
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
          if (missingCookies.length > 0) return yield* refused("UpstreamChanged");
          if (Result.isFailure(built)) return yield* refused(built.failure._tag === "RouteRefused" && built.failure.reason === "foreignOrigin" ? "OriginDenied" : "InputInvalid");
          const url = appendPosition(built.success, paging);
          if (url.origin !== operation.origin) return yield* refused("OriginDenied");
          const request = { ...built.success, url: url.href };
          const reply = yield* send(request);
          const writing = declaration.effect === "write";
          if (writing) write = "maybe_committed";
          if (reply === undefined) return yield* refused("OutcomeUnknown");
          const text = "text" in reply ? reply.text : JSON.stringify("json" in reply ? reply.json : null);
          const body = readBody(text);
          if (writing) {
            if (reply.status === declaration.condition?.mismatch) {
              write = "rejected";
              return yield* refused("SessionChanged");
            }
            const settled = settleWrite(operation, reply, body, roles);
            if (settled === "unknown") return yield* refused("OutcomeUnknown");
            if (settled === "zeroEffect") {
              write = "rejected";
              return yield* refused((document.auth.errors ?? []).find(({ status }) => status === reply.status)?.error ?? "UpstreamChanged");
            }
            write = "committed";
          } else {
            if (probes.has(id) && checkpointed(url, reply, text, body)) return yield* refused("AccountCheckpoint");
            if (reply.status >= 300 && reply.status < 400) return yield* refused("Redirected");
            const mapped = (document.auth.errors ?? []).find(({ status }) => status === reply.status);
            if (mapped !== undefined) return yield* refused(mapped.error);
            if (reply.status < 200 || reply.status >= 300) return yield* refused("UpstreamChanged");
            if (declaration.subject !== undefined && selected(body, declaration.subject) !== binding.subject) return yield* refused("SessionChanged");
          }
          const projected = evaluate(operation.projection, text, operation.output.codec);
          if (Result.isFailure(projected)) return yield* refused("UpstreamChanged");
          const next = declaration.paging?.kind === "cursor" || declaration.paging?.kind === "nextLink" ? cursorIn(body, declaration.paging.next) : Result.succeed(undefined);
          if (Result.isFailure(next)) return yield* refused(next.failure);
          return { value: projected.success, body, next: next.success, request };
        });

      const page = (id: string, operation: CompiledOperation, called: Called, issued: string | undefined, anchor: Anchor) => {
        if (issued !== undefined) sequences.delete(issued);
        const evidence = operation.declaration.evidence;
        if (evidence === undefined || anchor === "unanchored") return;
        const base = anchor === "start" ? undefined : anchor;
        const filter = Object.fromEntries(evidence.filter.flatMap((name) => (Object.hasOwn(input, name) ? [[name, input[name] ?? null] as const] : [])));
        const epoch = evidence.epoch === undefined ? undefined : selected(called.body, evidence.epoch);
        const rows = Array.isArray(called.value) ? called.value : [];
        const identities = rows.map((row) => (isObject(row) ? own(row, evidence.identity) : undefined));
        const known = new Set(base?.identities.map(canonicalJson));
        const fresh = identities.every((identity) => {
          if (identity === undefined || identity === null) return false;
          const key = canonicalJson(identity);
          if (known.has(key)) return false;
          known.add(key);
          return true;
        });
        const covered = Array.isArray(called.value) && rows.every((row) => isObject(row) && evidence.covered.every((field) => Object.hasOwn(row, field)));
        const start: Sequence = base ?? { operation: id, filter, epoch, identities: [], valid: true, account: binding.account, device: binding.device, generation: binding.generation };
        const matching = sameJson(start.filter, filter) && sameJson(start.epoch ?? null, epoch ?? null) && start.account === binding.account && start.generation === binding.generation;
        const dated = evidence.epoch === undefined || epoch !== undefined;
        const sequence: Sequence = { ...start, identities: [...start.identities, ...identities.flatMap((identity) => (identity === undefined ? [] : [identity]))], valid: start.valid && fresh && covered && matching && dated };
        const end = selected(called.body, evidence.end) === true;
        if (end && issued === undefined && sequence.valid) {
          coverage.push({ operation: id, scope: evidence.scope, filter: sequence.filter, order: evidence.order, account: sequence.account, generation: sequence.generation, identities: sequence.identities });
        }
        if (!end && issued !== undefined) sequences.set(issued, sequence);
      };

      const paged = (id: string, roles: Map<RoleName, Json>) =>
        Effect.gen(function* () {
          const operation = recipe.operations.get(id);
          const paging = operation?.declaration.paging;
          if (operation === undefined || paging === undefined) return yield* refused("UpstreamChanged");
          if (paging.kind !== "cursor" && paging.kind !== "nextLink") {
            return yield* Effect.fail<Halt>({ _tag: "Unsupported", reason: `the replay executor builds the cursor and nextLink paging kinds alone; ${paging.kind} is built with the first recipe that binds it` });
          }
          const bound = readPosition(id, continuation, paging, binding, input);
          if (Result.isFailure(bound)) return yield* refused(bound.failure);
          const anchor: Anchor = continuation === undefined ? "start" : (sequences.get(continuation) ?? "unanchored");
          const called = yield* call(id, roles, bound.success ?? {});
          const issued = issuePosition(id, paging, binding, input, called);
          if (Result.isFailure(issued)) return yield* refused(issued.failure);
          page(id, operation, called, issued.success, anchor);
          return issued.success === undefined ? { items: called.value } : { items: called.value, continuation: issued.success };
        });

      const invoke = Effect.gen(function* () {
        if (tool === undefined || Result.isFailure(validated)) return yield* refused("InputInvalid");
        const { task } = tool;
        const roles = new Map<RoleName, Json>();
        if (continuation !== undefined && task.kind !== "listPaged") return yield* refused("InputInvalid");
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
    const failures: CaseFailure[] = [];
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
      if (Result.isFailure(settled) && settled.failure._tag === "Unsupported") {
        failures.push({ kind: "unsupported", reason: settled.failure.reason });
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
      exchanges.slice(state.next).forEach(({ request }, index) => failures.push({ kind: "unusedExchange", occurrence: state.next + index, expected: bounded(request) }));
    }
    return { tool: replayCase.tool, id: replayCase.id, passed: failures.length === 0, attempts: state.attempts, claims: state.next, outcome: halted ? undefined : verdicts.at(-1)?.outcome, calls: verdicts, coverage, failures };
  });

export const runCases = (recipe: CompiledRecipe, cases: ReadonlyArray<ReplayCase>) => Effect.forEach(cases, (replayCase) => runCase(recipe, replayCase));
