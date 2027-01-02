import { Result } from "effect";
import type { Operand, Predicate } from "./document.ts";
import { sameJson } from "./request.ts";
import { type Body, compileSelector, readBody, select } from "./selector.ts";
import type { Json } from "./source.ts";

const pathOf = (fragment: string) => Result.getOrUndefined(compileSelector(fragment))?.path;

const valueAt = (body: Body, base: ReadonlyArray<string>, fragment: string) => {
  const path = pathOf(fragment);
  return path === undefined ? undefined : Result.getOrUndefined(select(body, { path: [...base, ...path] }));
};

const comparedAt = (body: Body, among: string | undefined, pointers: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
  if (among === undefined) return [];
  const list = pathOf(among);
  const entries = valueAt(body, [], among);
  if (list === undefined || !Array.isArray(entries)) return undefined;
  const holders = [...entries.keys()].map((index) => [...list, String(index)]).filter((base) => pointers.every((pointer) => valueAt(body, base, pointer) !== undefined));
  return holders.length === 1 ? holders[0] : undefined;
};

export const matchedOutcomes = (outcomes: ReadonlyArray<Predicate>, reply: { readonly status: number; readonly text: string }, valueOf: (operand: Operand) => Json | undefined): ReadonlyArray<Predicate> => {
  const body = readBody(reply.text);
  return outcomes.filter(({ status, equal = {}, among, empty }) => {
    if (!(typeof status === "number" ? [status] : status).includes(reply.status)) return false;
    if (empty !== undefined && reply.text.trim() !== "") return false;
    const comparisons = Object.entries(equal);
    if (comparisons.length === 0) return true;
    const base = body === undefined ? undefined : comparedAt(body, among, Object.keys(equal));
    return (
      body !== undefined &&
      base !== undefined &&
      comparisons.every(([pointer, operand]) => {
        const [observed, expected] = [valueAt(body, base, pointer), valueOf(operand)];
        return observed !== undefined && expected !== undefined && sameJson(observed, expected);
      })
    );
  });
};
