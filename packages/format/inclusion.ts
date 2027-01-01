import { JsonPointer } from "effect";
import { sameJson } from "./request.ts";
import type { Json } from "./source.ts";

type JsonObject = { readonly [name: string]: Json };

export interface Located {
  readonly schema: Json;
  readonly definitions: JsonObject;
}

export interface Gap {
  readonly path: ReadonlyArray<string>;
  readonly reason: string;
  readonly witness?: Json;
  readonly inconclusive?: true;
  readonly omission?: true;
}

const bases = ["null", "boolean", "integer", "number", "string", "array", "object"] as const;
type Base = (typeof bases)[number];

const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: JsonObject, name: string): Json | undefined => (Object.hasOwn(value, name) ? value[name] : undefined);
const numberAt = (schema: JsonObject, name: string) => {
  const value = own(schema, name);
  return typeof value === "number" ? value : undefined;
};
const recordAt = (schema: JsonObject, name: string): JsonObject => {
  const value = own(schema, name);
  return isObject(value) ? value : {};
};
const namesAt = (schema: JsonObject, name: string): ReadonlyArray<string> => {
  const value = own(schema, name);
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
};
const extraOf = (schema: JsonObject): Json => own(schema, "additionalProperties") ?? true;
const itemsOf = (schema: JsonObject): Json => own(schema, "items") ?? true;
const annotations = new Set(["title", "description", "examples", "default"]);
const open = (schema: Json): Json => (isObject(schema) && Object.keys(schema).every((name) => annotations.has(name)) ? true : schema);

export const eachValue = (value: Json, map: (item: Json) => Json): Json => (isObject(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, map(item)])) : value);

export const mapSchema = (schema: Json, visit: (node: JsonObject) => JsonObject): Json => {
  if (!isObject(schema)) return schema;
  const inner = Object.fromEntries(
    Object.entries(schema).map(([name, value]) =>
      name === "properties" || name === "$defs" ? [name, eachValue(value, (item) => mapSchema(item, visit))] : name === "items" || name === "additionalProperties" ? [name, mapSchema(value, visit)] : [name, value],
    ),
  );
  return visit(inner);
};

export const witnessBudget = 4096;

export interface GapBudget {
  left: number;
  omitted: number;
}

export const gapBudget = (): GapBudget => ({ left: 256, omitted: 0 });

const rank = ({ inconclusive, witness }: Gap) => (inconclusive === true ? 0 : 2) + (witness === undefined ? 1 : 0);
const pathKey = ({ path }: Gap) => path.join("/");
const byRank = (left: Gap, right: Gap) => rank(left) - rank(right) || (pathKey(left) < pathKey(right) ? -1 : pathKey(left) > pathKey(right) ? 1 : 0);

const spareName = (taken: (name: string) => boolean, index = -1): string => {
  const name = index < 0 ? "extra" : `extra${index}`;
  return taken(name) ? spareName(taken, index + 1) : name;
};

const targetOf = (reference: string, definitions: JsonObject): Json => own(definitions, JsonPointer.unescapeToken(reference.slice("#/$defs/".length))) ?? false;

export const admitsNothing = (schema: Json | undefined): boolean => {
  if (schema === false) return true;
  const refused = isObject(schema) && Object.keys(schema).length === 1 ? own(schema, "not") : undefined;
  return isObject(refused) && Object.keys(refused).length === 0;
};

export const resolve = (schema: Json, definitions: JsonObject): Json => {
  const reference = isObject(schema) ? own(schema, "$ref") : undefined;
  if (typeof reference === "string") return resolve(targetOf(reference, definitions), definitions);
  return admitsNothing(schema) ? false : schema;
};

export const defaultOf = (schema: Json, definitions: JsonObject): Json | undefined => {
  if (!isObject(schema)) return undefined;
  const here = own(schema, "default");
  const reference = own(schema, "$ref");
  return here !== undefined ? here : typeof reference === "string" ? defaultOf(targetOf(reference, definitions), definitions) : undefined;
};

const typesOf = (schema: JsonObject): ReadonlySet<Base> => {
  const type = own(schema, "type");
  const listed = typeof type === "string" ? [type] : Array.isArray(type) ? type : [...bases];
  return new Set(bases.filter((base) => listed.includes(base)));
};

const lengthOf = (value: string) => [...value].length;

const choiceSets = new WeakMap<ReadonlyArray<Json>, ReadonlySet<Json>>();
const holds = (choices: ReadonlyArray<Json>, value: Json) => {
  if (typeof value === "object" && value !== null) return choices.some((choice) => sameJson(choice, value));
  const known = choiceSets.get(choices) ?? new Set(choices);
  choiceSets.set(choices, known);
  return known.has(value);
};

export const admits = (schema: Json, definitions: JsonObject, value: Json): boolean => {
  const resolved = resolve(schema, definitions);
  if (resolved === true) return true;
  if (!isObject(resolved)) return false;
  const constant = own(resolved, "const");
  if (constant !== undefined && !sameJson(constant, value)) return false;
  const choices = own(resolved, "enum");
  if (Array.isArray(choices) && !holds(choices, value)) return false;
  const types = typesOf(resolved);
  const between = (measure: number, low: string, high: string) => measure >= (numberAt(resolved, low) ?? -Infinity) && measure <= (numberAt(resolved, high) ?? Infinity);
  if (value === null) return types.has("null");
  if (typeof value === "boolean") return types.has("boolean");
  if (typeof value === "number") return (types.has("number") || (types.has("integer") && Number.isSafeInteger(value))) && between(value, "minimum", "maximum");
  if (typeof value === "string") return types.has("string") && between(lengthOf(value), "minLength", "maxLength");
  if (Array.isArray(value)) return types.has("array") && between(value.length, "minItems", "maxItems") && value.every((item) => admits(itemsOf(resolved), definitions, item));
  if (!types.has("object")) return false;
  const properties = recordAt(resolved, "properties");
  return namesAt(resolved, "required").every((name) => Object.hasOwn(value, name)) && Object.entries(value).every(([name, item]) => admits(own(properties, name) ?? extraOf(resolved), definitions, item));
};

const clamp = (value: number, low: number | undefined, high: number | undefined) => Math.min(Math.max(value, low ?? -Infinity), high ?? Infinity);

const repeated = <A extends Json>(count: number, item: A): ReadonlyArray<A> | undefined => (count >= 0 && count <= witnessBudget ? Array.from({ length: count }, () => item) : undefined);
const letters = (length: number, letter = "a") => (length >= 0 && length <= witnessBudget ? letter.repeat(length) : undefined);

const valueOfBase = (schema: JsonObject, definitions: JsonObject, base: Base, budget: number): Json | undefined => {
  switch (base) {
    case "null":
      return null;
    case "boolean":
      return true;
    case "integer":
      return clamp(0, Math.ceil(numberAt(schema, "minimum") ?? -Infinity), Math.floor(numberAt(schema, "maximum") ?? Infinity));
    case "number":
      return clamp(0, numberAt(schema, "minimum"), numberAt(schema, "maximum"));
    case "string": {
      const length = numberAt(schema, "minLength") ?? 0;
      return length <= budget ? letters(length) : undefined;
    }
    case "array": {
      const count = numberAt(schema, "minItems") ?? 0;
      if (count > budget) return undefined;
      const item = count === 0 ? null : sample(itemsOf(schema), definitions, Math.floor(budget / count));
      return item === undefined ? undefined : repeated(count, item);
    }
    case "object": {
      const properties = recordAt(schema, "properties");
      const required = namesAt(schema, "required");
      if (required.length > budget) return undefined;
      const share = Math.floor(budget / Math.max(1, required.length));
      const entries = required.flatMap((name) => {
        const value = sample(own(properties, name) ?? extraOf(schema), definitions, share);
        return value === undefined ? [] : [[name, value] as const];
      });
      return entries.length === required.length ? Object.fromEntries(entries) : undefined;
    }
  }
};

export const sample = (schema: Json, definitions: JsonObject, budget = witnessBudget): Json | undefined => {
  const resolved = resolve(schema, definitions);
  if (resolved === true) return null;
  if (!isObject(resolved)) return undefined;
  const choices = own(resolved, "enum");
  const constant = own(resolved, "const");
  const listed = [...(constant === undefined ? [] : [constant]), ...(Array.isArray(choices) ? choices : [])].find((candidate) => admits(resolved, definitions, candidate));
  if (listed !== undefined) return listed;
  for (const base of typesOf(resolved)) {
    const value = valueOfBase(resolved, definitions, base, budget);
    if (value !== undefined && admits(resolved, definitions, value)) return value;
  }
  return undefined;
};

const sizeOf = (value: Json, memo: Map<object, number>): number => {
  if (typeof value !== "object" || value === null) return 1;
  const known = memo.get(value);
  if (known !== undefined) return known;
  const size = Math.max(1, (Array.isArray(value) ? value : Object.values(value)).reduce<number>((total, item) => total + sizeOf(item, memo), 0));
  memo.set(value, size);
  return size;
};

const fits = (value: Json) => sizeOf(value, new Map()) <= witnessBudget;

const fractional = (value: number) => Number.isFinite(value) && !Number.isInteger(value);

const fractionalIn = (low: number, high: number) =>
  [low, high, low + 0.5, high - 0.5, (low + high) / 2, 0.5].find((value) => fractional(value) && value >= low && value <= high);

const finiteValues = (schema: JsonObject, definitions: JsonObject): ReadonlyArray<Json> | undefined => {
  const constant = own(schema, "const");
  const choices = own(schema, "enum");
  const types = typesOf(schema);
  const listed = constant !== undefined ? [constant] : Array.isArray(choices) ? choices : [...types].every((base) => base === "null" || base === "boolean") ? [...(types.has("null") ? [null] : []), ...(types.has("boolean") ? [true, false] : [])] : undefined;
  return listed?.filter((value) => admits(schema, definitions, value));
};

const probes: ReadonlyArray<Json> = [null, true, 0, 0.5, "", [], {}];
const candidatesLimit = 64;

const candidatesOf = (schema: JsonObject, definitions: JsonObject, base: Base): { readonly values: ReadonlyArray<Json>; readonly exhaustive: boolean } => {
  if (base === "integer" || base === "number") {
    const low = Math.ceil(numberAt(schema, "minimum") ?? -candidatesLimit);
    const high = Math.floor(numberAt(schema, "maximum") ?? candidatesLimit);
    const integers = Array.from({ length: Math.max(0, Math.min(candidatesLimit, high - low + 1)) }, (_, index) => low + index);
    return { values: base === "number" ? [...integers, ...integers.map((value) => value + 0.5)] : integers, exhaustive: base === "integer" && high - low + 1 <= candidatesLimit };
  }
  if (base === "string") {
    const low = numberAt(schema, "minLength") ?? 0;
    const lengths = Array.from({ length: 4 }, (_, index) => low + index);
    return { values: lengths.flatMap((length) => ["a", "b", "z", "0"].flatMap((letter) => letters(length, letter) ?? [])), exhaustive: numberAt(schema, "maxLength") === 0 };
  }
  const value = valueOfBase(schema, definitions, base, witnessBudget);
  return { values: value === undefined ? [] : [value], exhaustive: false };
};

export const within = (sub: Located, sup: Located, checkDefaults: boolean, budget: GapBudget = gapBudget()): ReadonlyArray<Gap> => {
  const memo = new WeakMap<object, WeakMap<object, ReadonlyArray<Gap>>>();
  const inSub = (schema: Json, value: Json) => admits(schema, sub.definitions, value);
  const inSup = (schema: Json, value: Json) => admits(schema, sup.definitions, value);
  const spend = (gaps: ReadonlyArray<Gap>) => {
    const kept = budget.left >= gaps.length ? gaps : gaps.toSorted(byRank).slice(0, Math.max(1, budget.left));
    budget.omitted += gaps.length - kept.length;
    budget.left = Math.max(0, budget.left - kept.length);
    return kept;
  };
  const nested = (gaps: ReadonlyArray<Gap>, path: ReadonlyArray<string>, wrap: (witness: Json) => Json | undefined, owner: Json): ReadonlyArray<Gap> =>
    spend(gaps).map(({ witness, ...gap }) => {
      const wrapped = witness === undefined ? undefined : wrap(witness);
      return { ...gap, path: [...path, ...gap.path], ...(wrapped !== undefined && fits(wrapped) && inSub(owner, wrapped) ? { witness: wrapped } : {}) };
    });

  const compare = (subSchema: Json, supSchema: Json): ReadonlyArray<Gap> => {
    const left = resolve(subSchema, sub.definitions);
    const right = resolve(supSchema, sup.definitions);
    if (!isObject(left) || !isObject(right)) return compute(left, right);
    const cached = memo.get(left)?.get(right);
    if (cached !== undefined) return cached;
    const computed = compute(left, right);
    memo.set(left, (memo.get(left) ?? new WeakMap()).set(right, computed));
    return computed;
  };

  const compute = (given: Json, other: Json): ReadonlyArray<Gap> => {
    const [left, right] = [open(given), open(other)];
    if (left === false || right === true) return [];
    if (left === true) {
      const witness = probes.find((value) => !inSup(right, value));
      return [witness === undefined ? { path: [], reason: "one side admits any value", inconclusive: true } : { path: [], reason: "one side admits any value", witness }];
    }
    if (!isObject(left)) return [];
    if (!isObject(right)) {
      const witness = sample(left, sub.definitions);
      return [{ path: [], reason: "the other side admits no value here", ...(witness === undefined ? {} : { witness }) }];
    }
    const finite = finiteValues(left, sub.definitions);
    if (finite !== undefined) return finite.filter((value) => !inSup(right, value)).map((value) => ({ path: [], reason: `the other side refuses the value ${JSON.stringify(value)}`, witness: value }));
    const restricted = own(right, "const") !== undefined || Array.isArray(own(right, "enum"));
    return [...typesOf(left)].flatMap((base) => (restricted ? restrictedGaps(left, right, base) : baseGaps(left, right, base)));
  };

  const restrictedGaps = (left: JsonObject, right: JsonObject, base: Base): ReadonlyArray<Gap> => {
    const { values, exhaustive } = candidatesOf(left, sub.definitions, base);
    const witness = values.find((value) => inSub(left, value) && !inSup(right, value));
    if (witness !== undefined) return [{ path: [], reason: `the other side refuses the value ${JSON.stringify(witness)}`, witness }];
    return exhaustive ? [] : [{ path: [], reason: `the comparison of a ${base} against a closed set of values is inconclusive`, inconclusive: true }];
  };

  const rangeGaps = (left: JsonObject, right: JsonObject, low: string, high: string, build: (measure: number) => Json | undefined, label: string): ReadonlyArray<Gap> => {
    const [leftLow, leftHigh, rightLow, rightHigh] = [numberAt(left, low), numberAt(left, high), numberAt(right, low), numberAt(right, high)];
    const witnessOf = (measures: ReadonlyArray<number | undefined>) =>
      measures.flatMap((measure) => {
        const built = measure === undefined ? undefined : build(measure);
        return built !== undefined && fits(built) && inSub(left, built) ? [built] : [];
      })[0];
    const gap = (path: string, reason: string, witness: Json | undefined): Gap => ({ path: [path], reason, ...(witness === undefined ? {} : { witness }) });
    return [
      ...(rightLow !== undefined && (leftLow ?? -Infinity) < rightLow ? [gap(low, `${label} falls below ${rightLow}`, witnessOf([rightLow - 1, leftLow]))] : []),
      ...(rightHigh !== undefined && (leftHigh ?? Infinity) > rightHigh ? [gap(high, `${label} exceeds ${rightHigh}`, witnessOf([rightHigh + 1, leftHigh]))] : []),
    ];
  };

  const fractionGaps = (left: JsonObject, right: JsonObject): ReadonlyArray<Gap> => {
    const [low, high] = [numberAt(left, "minimum") ?? -Infinity, numberAt(left, "maximum") ?? Infinity];
    const witness = fractionalIn(low, high);
    if (witness !== undefined && inSub(left, witness)) return [{ path: ["type"], reason: `the other side refuses the fractional number ${witness}`, witness }];
    if (low === high && Number.isSafeInteger(low)) return rangeGaps(left, right, "minimum", "maximum", (value) => value, "a number");
    return [{ path: ["type"], reason: "the other side admits integers alone, and no fractional number of this range was proved", inconclusive: true }];
  };

  const baseGaps = (left: JsonObject, right: JsonObject, base: Base): ReadonlyArray<Gap> => {
    const types = typesOf(right);
    const accepts = types.has(base) || (base === "integer" && types.has("number"));
    if (base === "number" && !types.has("number") && types.has("integer")) return fractionGaps(left, right);
    if (!accepts) {
      const witness = valueOfBase(left, sub.definitions, base, witnessBudget);
      return [{ path: ["type"], reason: `the other side refuses every ${base}`, ...(witness !== undefined && inSub(left, witness) ? { witness } : {}) }];
    }
    switch (base) {
      case "null":
      case "boolean":
        return [];
      case "integer":
      case "number":
        return rangeGaps(left, right, "minimum", "maximum", (value) => value, `a ${base}`);
      case "string":
        return rangeGaps(left, right, "minLength", "maxLength", (length) => letters(length), "a string length");
      case "array":
        return arrayGaps(left, right);
      case "object":
        return objectGaps(left, right);
    }
  };

  const arrayGaps = (left: JsonObject, right: JsonObject): ReadonlyArray<Gap> => {
    const filler = sample(itemsOf(left), sub.definitions);
    const sized = (length: number) => (filler === undefined ? undefined : repeated(length, filler));
    const lengths = rangeGaps(left, right, "minItems", "maxItems", sized, "an array length");
    if (numberAt(left, "maxItems") === 0) return lengths;
    const count = Math.max(1, numberAt(left, "minItems") ?? 0);
    return [...lengths, ...nested(compare(itemsOf(left), itemsOf(right)), ["items"], (witness) => repeated(count, witness), left)];
  };

  const objectGaps = (left: JsonObject, right: JsonObject): ReadonlyArray<Gap> => {
    const [leftProperties, rightProperties] = [recordAt(left, "properties"), recordAt(right, "properties")];
    const leftRequired = namesAt(left, "required");
    const base = sample(left, sub.definitions);
    const baseObject: JsonObject = isObject(base) ? base : {};
    const withValue = (name: string) => (witness: Json) => ({ ...baseObject, [name]: witness });
    const without = (name: string) => {
      const { [name]: _dropped, ...rest } = baseObject;
      return rest;
    };
    const required = namesAt(right, "required")
      .filter((name) => !leftRequired.includes(name))
      .map((name): Gap => {
        const witness = without(name);
        return { path: ["required"], reason: `the other side requires ${name}`, ...(inSub(left, witness) && !inSup(right, witness) ? { witness } : {}) };
      });
    const declared = Object.keys(leftProperties).flatMap((name) => {
      const leftSchema = leftProperties[name] ?? true;
      const gaps = nested(compare(leftSchema, own(rightProperties, name) ?? extraOf(right)), ["properties", name], withValue(name), left);
      const rightSchema = own(rightProperties, name);
      if (!checkDefaults) return gaps;
      const [leftDefault, rightDefault] = [defaultOf(leftSchema, sub.definitions), rightSchema === undefined ? undefined : defaultOf(rightSchema, sup.definitions)];
      const changed = (leftDefault === undefined) !== (rightDefault === undefined) || (leftDefault !== undefined && rightDefault !== undefined && !sameJson(leftDefault, rightDefault));
      if (!changed) return gaps;
      const witness = without(name);
      return [...gaps, { path: ["properties", name, "default"], reason: `the meaning of an omitted ${name} changes with its default`, omission: true as const, ...(!leftRequired.includes(name) && inSub(left, witness) ? { witness } : {}) }];
    });
    const leftExtra = extraOf(left);
    const fresh = Object.keys(rightProperties).filter((name) => !Object.hasOwn(leftProperties, name));
    const added = leftExtra === false ? [] : fresh.flatMap((name) => nested(compare(leftExtra, rightProperties[name] ?? true), ["properties", name], withValue(name), left));
    const defaulted = checkDefaults
      ? fresh.filter((name) => defaultOf(rightProperties[name] ?? true, sup.definitions) !== undefined).map((name): Gap => ({ path: ["properties", name, "default"], reason: `an omitted ${name} now means its default`, omission: true, ...(inSub(left, baseObject) ? { witness: baseObject } : {}) }))
      : [];
    const spare = spareName((name) => Object.hasOwn(leftProperties, name) || Object.hasOwn(rightProperties, name));
    const extras = leftExtra === false ? [] : nested(compare(leftExtra, extraOf(right)), ["additionalProperties"], withValue(spare), left);
    return [...required, ...declared, ...added, ...defaulted, ...extras];
  };

  return compare(sub.schema, sup.schema);
};
