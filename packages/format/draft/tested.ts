import { Effect, Result } from "effect";
import type { ErrorClass, RecordedBody, RecordedReply, RecordedRequest, ReplayCase } from "../cases.ts";
import { type CompiledRecipe, type RecipeDocument, type Refusals, rolesOf, validateRecipe } from "../document.ts";
import { type CaseFailure, runCase } from "../replay.ts";
import type { Json } from "../source.ts";
import { isObject } from "../values.ts";
import { type Draft, type DraftedOperation, inputAt, type ToolParts } from "./draft.ts";
import { holds, type Occurrence, type OutlinedRequest } from "./outline.ts";
import { formIn, jsonIn, keyOf, leavesOf, placesOf } from "./places.ts";
import { missesText, type StandIns, standIns, type TaskRecording } from "./recorded.ts";

export type RecordingCheck =
  | { readonly recording: string; readonly state: "passed"; readonly cases: ReadonlyArray<string> }
  | { readonly recording: string; readonly state: "failed" | "interrupted"; readonly reasons: ReadonlyArray<string> }
  | { readonly recording: string; readonly state: "unused" };

export interface Tested {
  readonly recordings: ReadonlyArray<RecordingCheck>;
  readonly cases: ReadonlyArray<ReplayCase>;
  readonly unshown: ReadonlyArray<string>;
}

interface Step {
  readonly operation: string;
  readonly drafted: DraftedOperation;
  readonly occurrence: Occurrence;
}

interface Run {
  readonly recording: string;
  readonly steps: readonly [Step, ...Step[]];
}

const sameSent = ({ hop: left }: Occurrence, { hop: right }: Occurrence) => left.address === right.address && JSON.stringify(left.sent) === JSON.stringify(right.sent);

const cameAgain = (occurrence: Occurrence, all: ReadonlyArray<Occurrence>) => occurrence.hop.method === "GET" && occurrence.hop.status === null && all.some((other) => other.recording === occurrence.recording && other.order > occurrence.order && sameSent(occurrence, other));

const runsIn = (draft: Draft, roles: ReadonlyArray<string>, recording: string): ReadonlyArray<Run> => {
  const steps = roles
    .flatMap((operation) => {
      const drafted = draft.operations.get(operation);
      return drafted === undefined ? [] : drafted.request.occurrences.filter((occurrence, _, all) => occurrence.recording === recording && !cameAgain(occurrence, all)).map((occurrence): Step => ({ operation, drafted, occurrence }));
    })
    .toSorted((left, right) => left.occurrence.order - right.occurrence.order);
  const runs: Array<{ readonly recording: string; readonly steps: [Step, ...Step[]] }> = [];
  for (const step of steps) {
    const current = runs.at(-1);
    const isStart = step.operation === roles[0] && step.occurrence.follows === undefined;
    if (current === undefined || isStart) runs.push({ recording, steps: [step] });
    else current.steps.push(step);
  }
  return runs;
};

const inStandIns = (standing: StandIns, value: Json): Json => {
  if (typeof value === "string") return standing.written(value);
  if (Array.isArray(value)) return (value as ReadonlyArray<Json>).map((item) => inStandIns(standing, item));
  return isObject(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, inStandIns(standing, item)])) : value;
};

const bodyOf = ({ hop }: Occurrence, standing: StandIns): RecordedBody | undefined => {
  const type = Object.entries(hop.headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];
  const form = formIn(hop.sent, type);
  if (form !== undefined) return { kind: "form", fields: form.map(({ name, value }) => ({ name, value: standing.written(String(value)) })) };
  const json = jsonIn(hop.sent);
  return json === undefined ? undefined : { kind: "json", value: inStandIns(standing, json) };
};

const requestOf = (occurrence: Occurrence, standing: StandIns): RecordedRequest => {
  const { hop } = occurrence;
  const headers = Object.fromEntries(placesOf(hop).flatMap(({ place, value }) => (place.in === "header" ? [[place.name, standing.written(String(value))] as const] : [])));
  const body = bodyOf(occurrence, standing);
  return { method: hop.method as RecordedRequest["method"], url: standing.written(hop.address), ...(Object.keys(headers).length === 0 ? {} : { headers }), ...(body === undefined ? {} : { body }) };
};

const replyOf = ({ hop }: Occurrence, standing: StandIns): RecordedReply | undefined => {
  if (hop.status === null) return undefined;
  const json = jsonIn(hop.received);
  return { status: hop.status, ...(json !== undefined ? { json: inStandIns(standing, json) } : hop.received.state === "complete" ? { text: standing.written(hop.received.text) } : {}) };
};

const caseId = (recording: string, at: number) => `${recording.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "-").replaceAll(/^-|-$/gu, "").slice(0, 56) || "recording"}-${at + 1}`;

const caseOf = ({ recording, steps }: Run, at: number, { name, inputs }: ToolParts, subject: string | undefined): ReplayCase => {
  const standing = standIns();
  const pages = steps.filter(({ occurrence }) => occurrence.follows !== undefined);
  const exchanges = steps.map(({ occurrence }) => {
    const reply = replyOf(occurrence, standing);
    return { request: requestOf(occurrence, standing), ...(reply === undefined ? {} : { reply }) };
  });
  const input = inputs?.[recording] ?? Object.assign({}, ...steps.filter(({ occurrence }) => occurrence.follows === undefined).map(({ drafted, occurrence }) => inputAt(drafted, occurrence.id, standing.written)));
  const unique = Object.fromEntries(
    steps.flatMap(({ drafted, occurrence }) =>
      drafted.slots.flatMap(({ slot, source, value }) => {
        const seen = source.from === "fresh" ? value.seen.find((one) => one.occurrence === occurrence.id)?.value : undefined;
        return typeof seen === "string" ? [[slot, standing.written(seen)] as const] : [];
      }),
    ),
  );
  const cookies = standing.cookies();
  const expect = { error: "UpstreamChanged" } as const;
  return {
    id: caseId(recording, at),
    tool: name,
    input,
    ...(Object.keys(cookies).length === 0 ? {} : { cookies }),
    binding: { account: "account", subject: standing.written(subject ?? "subject") },
    expect,
    ...(pages.length === 0 ? {} : { then: pages.map(() => ({ follow: true as const, expect })) }),
    ...(Object.keys(unique).length === 0 ? {} : { unique }),
    exchanges,
  };
};

const reasonOf = (failure: CaseFailure) => {
  switch (failure.kind) {
    case "mismatch":
      return `The recipe builds ${failure.observed}. The recording holds ${failure.expected}.`;
    case "extraAttempt":
      return `The recipe sends ${failure.observed}, and the recording holds no further request.`;
    case "unusedExchange":
      return `The recipe never sends ${failure.expected}.`;
    default:
      return undefined;
  }
};

const isRefusal = (status: number | null) => status !== null && (status < 200 || status >= 300);

const partlyKept = ({ steps }: Run): ReadonlyArray<string> =>
  steps.flatMap(({ operation, occurrence: { hop } }) => [...(missesText(hop.sent) ? [`The recording lacks the full request of ${operation}.`] : []), ...(missesText(hop.received) ? [`The recording lacks the full reply to ${operation}.`] : [])]);

const lacksNumber = ({ steps }: Run) =>
  steps.some(({ drafted: { operation, request }, occurrence }) => {
    const { paging } = request;
    const declared = operation.paging;
    if ((paging?.kind !== "offsetCount" && paging?.kind !== "pageNumber") || (declared?.kind !== "offsetCount" && declared?.kind !== "pageNumber") || declared.omitFirst === true) return false;
    return placesOf(occurrence.hop).every(({ place }) => keyOf(place) !== keyOf(paging.place));
  });

const withoutFirstNumber = (document: RecipeDocument): RecipeDocument => ({
  ...document,
  operations: Object.fromEntries(Object.entries(document.operations).map(([name, operation]) => [name, operation.paging?.kind === "offsetCount" || operation.paging?.kind === "pageNumber" ? { ...operation, paging: { ...operation.paging, omitFirst: true } } : operation])),
});

const compiledFrom = (document: RecipeDocument) => validateRecipe(new TextEncoder().encode(JSON.stringify(document)));

const ran = (recipe: CompiledRecipe, run: Run, at: number, parts: ToolParts, subject: string | undefined) =>
  Effect.map(runCase(recipe, caseOf(run, at, parts, subject)), (verdict) => {
    const given = caseOf(run, at, parts, subject);
    const missing = partlyKept(run);
    const last = run.steps.at(-1)?.occurrence.hop.status ?? null;
    const expectations = verdict.calls.map(({ outcome, write }) => ({ ...(outcome._tag === "result" ? { result: outcome.value } : { error: outcome.error satisfies typeof ErrorClass.Type }), ...(write === undefined ? {} : { write }) }));
    const unnamed = verdict.calls.flatMap(({ outcome }) => {
      if (outcome._tag === "result") return [];
      if (!isRefusal(last)) return [`The recipe turns a reply with status ${last ?? "none"} into ${outcome.error}.`];
      return outcome.error === "UpstreamChanged" ? [`The website answered with status ${last}, and the recipe names no error for it.`] : [];
    });
    const [first = given.expect, ...rest] = expectations;
    return {
      reasons: missing.length > 0 ? missing : [...verdict.failures.flatMap((failure) => reasonOf(failure) ?? []), ...unnamed],
      replayCase: { ...given, expect: first, ...(given.then === undefined ? {} : { then: given.then.map((call, index) => ({ ...call, expect: rest[index] ?? call.expect })) }) } satisfies ReplayCase,
    };
  });

const unshownIn = (name: string, { operation, request, slots }: DraftedOperation, errors: ToolParts["errors"] = []): ReadonlyArray<string> => {
  const statuses = new Set(request.occurrences.map(({ hop }) => hop.status));
  const codes = Object.entries(operation.request?.slots ?? {}).flatMap(([slot, declared]) => {
    if (declared.from !== "input" || declared.map === undefined) return [];
    const sent = new Set(slots.find((one) => one.slot === slot)?.value.seen.map(({ value }) => String(value)));
    return Object.entries(declared.map).flatMap(([value, code]) => (sent.has(code) ? [] : [`No recording shows the value ${value} of ${declared.field}, sent as ${code} by ${name}.`]));
  });
  const outcomes = (operation.outcomes ?? []).flatMap(({ status, outcome }) => ([status].flat().some((one) => statuses.has(one)) ? [] : [`No recording shows the reply with status ${[status].flat().join(" or ")}, which ${name} counts as ${outcome}.`]));
  return [
    ...codes,
    ...outcomes,
    ...(operation.paging !== undefined && request.occurrences.every(({ follows }) => follows === undefined) ? [`No recording shows a second page of ${name}.`] : []),
    ...errors.flatMap(({ status, error }) => (statuses.has(status) ? [] : [`No recording shows the status ${status}, which the recipe names ${error}.`])),
  ];
};

const isCovered = (recording: string, requests: ReadonlyArray<OutlinedRequest>) => requests.some(({ occurrences }) => occurrences.some((occurrence) => occurrence.recording === recording));

export const testedDraft = (draft: Draft, parts: ToolParts, recordings: ReadonlyArray<TaskRecording>, subject?: string): Effect.Effect<Result.Result<Tested, Refusals>> => {
  const compiled = compiledFrom(draft.document);
  if (Result.isFailure(compiled)) return Effect.succeed(Result.fail(compiled.failure));
  const roles = rolesOf(parts.tool.task).map(([, operation]) => operation);
  const requests = [...draft.operations.values()].map(({ request }) => request);
  return Effect.gen(function* () {
    const cases: Array<ReplayCase> = [];
    const checks: Array<RecordingCheck> = [];
    for (const { id, end } of recordings) {
      const results = yield* Effect.forEach(isCovered(id, requests) ? runsIn(draft, roles, id) : [], (run, at) => {
        const other = lacksNumber(run) ? compiledFrom(withoutFirstNumber(draft.document)) : compiled;
        return Effect.map(ran(Result.isSuccess(other) ? other.success : compiled.success, run, at, parts, subject), (result) => ({ ...result, isOwnCase: other === compiled }));
      });
      const reasons = [...new Set(results.flatMap((result) => result.reasons))];
      cases.push(...results.flatMap((result) => (result.reasons.length === 0 && result.isOwnCase ? [result.replayCase] : [])));
      if (results.length > 0 && reasons.length === 0) checks.push({ recording: id, state: "passed", cases: results.flatMap(({ replayCase, isOwnCase }) => (isOwnCase ? [replayCase.id] : [])) });
      else if (end === "interrupted") checks.push({ recording: id, state: "interrupted", reasons });
      else checks.push(results.length === 0 ? { recording: id, state: "unused" } : { recording: id, state: "failed", reasons });
    }
    return Result.succeed({ recordings: checks, cases, unshown: [...draft.operations].flatMap(([name, drafted]) => unshownIn(name, drafted, parts.errors)) });
  });
};

export const ownAccountIn = (draft: Draft, subject: string): ReadonlyArray<string> =>
  [...draft.operations].flatMap(([name, { operation }]) => {
    const { origin, path, request = null, outcomes = null } = operation;
    return leavesOf(JSON.parse(JSON.stringify({ origin, path, request, outcomes })) as Json).flatMap(({ at, value }) => ([value, ...at].some((part) => holds(part, subject)) ? [`${name} carries the id of the recording account as a constant in ${at.join(".")}.`] : []));
  });
