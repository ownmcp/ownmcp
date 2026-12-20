import type { Coverage } from "./cases.ts";
import type { Evidence } from "./document.ts";
import { isObject, type JsonObject } from "./input.ts";
import { canonicalJson } from "./json.ts";
import { sameJson } from "./request.ts";
import { type Body, compileSelector, select } from "./selector.ts";
import type { Json } from "./source.ts";
import { Result } from "effect";

export interface PageBinding {
  readonly account: string;
  readonly device: string;
  readonly generation: number;
}

export interface Sequence extends PageBinding {
  readonly operation: string;
  readonly filter: JsonObject;
  readonly epoch: Json | undefined;
  readonly identities: ReadonlyArray<Json>;
  readonly valid: boolean;
}

export type Anchor = Sequence | "start" | "unanchored";

export interface Page {
  readonly operation: string;
  readonly evidence: Evidence;
  readonly binding: PageBinding;
  readonly consumed: string | undefined;
  readonly issued: string | undefined;
  readonly filter: JsonObject;
  readonly epoch: Json | undefined;
  readonly identities: ReadonlyArray<Json | undefined>;
  readonly covered: boolean;
  readonly end: boolean;
}

export interface Stepped {
  readonly sequence?: Sequence;
  readonly coverage?: Coverage;
}

export interface Sequences {
  readonly get: (continuation: string) => Sequence | undefined;
  readonly set: (continuation: string, sequence: Sequence) => void;
  readonly delete: (continuation: string) => void;
}

const own = (record: JsonObject, name: string): Json | undefined => (Object.hasOwn(record, name) ? record[name] : undefined);

const selected = (body: Body | undefined, fragment: string): Json | undefined => {
  const selector = compileSelector(fragment);
  if (body === undefined || Result.isFailure(selector)) return undefined;
  return Result.getOrUndefined(select(body, selector.success));
};

export const pageOf = (
  operation: string,
  evidence: Evidence,
  binding: PageBinding,
  called: { readonly input: JsonObject; readonly body: Body | undefined; readonly value: Json; readonly consumed: string | undefined; readonly issued: string | undefined },
): Page => {
  const rows = Array.isArray(called.value) ? called.value : [];
  return {
    operation,
    evidence,
    binding: { account: binding.account, device: binding.device, generation: binding.generation },
    consumed: called.consumed,
    issued: called.issued,
    filter: Object.fromEntries(evidence.filter.flatMap((name) => (Object.hasOwn(called.input, name) ? [[name, called.input[name] ?? null] as const] : []))),
    epoch: evidence.epoch === undefined ? undefined : selected(called.body, evidence.epoch),
    identities: rows.map((row) => (isObject(row) ? own(row, evidence.identity) : undefined)),
    covered: Array.isArray(called.value) && rows.every((row) => isObject(row) && evidence.covered.every((field) => Object.hasOwn(row, field))),
    end: selected(called.body, evidence.end) === true,
  };
};

export const step = (anchor: Anchor, page: Page): Stepped => {
  if (anchor === "unanchored") return {};
  const { binding, evidence, filter, epoch } = page;
  const base = anchor === "start" ? undefined : anchor;
  const known = new Set(base?.identities.map(canonicalJson));
  const fresh = page.identities.every((identity) => {
    if (identity === undefined || identity === null) return false;
    const key = canonicalJson(identity);
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
  const start: Sequence = base ?? { operation: page.operation, filter, epoch, identities: [], valid: true, account: binding.account, device: binding.device, generation: binding.generation };
  const matching =
    start.operation === page.operation &&
    sameJson(start.filter, filter) &&
    sameJson(start.epoch ?? null, epoch ?? null) &&
    start.account === binding.account &&
    start.device === binding.device &&
    start.generation === binding.generation;
  const dated = evidence.epoch === undefined || epoch !== undefined;
  const sequence: Sequence = { ...start, identities: [...start.identities, ...page.identities.flatMap((identity) => (identity === undefined ? [] : [identity]))], valid: start.valid && fresh && page.covered && matching && dated };
  if (page.end && page.issued === undefined && sequence.valid) {
    return { coverage: { operation: page.operation, scope: evidence.scope, filter: sequence.filter, order: evidence.order, account: sequence.account, generation: sequence.generation, identities: sequence.identities } };
  }
  return !page.end && page.issued !== undefined ? { sequence } : {};
};

export const advance = (sequences: Sequences, page: Page): Coverage | undefined => {
  const anchor: Anchor = page.consumed === undefined ? "start" : (sequences.get(page.consumed) ?? "unanchored");
  if (page.issued !== undefined) sequences.delete(page.issued);
  const { sequence, coverage } = step(anchor, page);
  if (sequence !== undefined && page.issued !== undefined) sequences.set(page.issued, sequence);
  return coverage;
};
