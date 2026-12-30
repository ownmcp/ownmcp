import { expect } from "bun:test";

const isMatcher = (value: object) => Object.prototype.toString.call(value).startsWith("[object Expect");

const repeatedIn = (value: unknown, place: string, seen: Map<object, string>): readonly [string, string] | undefined => {
  if (typeof value !== "object" || value === null || isMatcher(value)) return undefined;
  const first = seen.get(value);
  if (first !== undefined) return [first, place];
  seen.set(value, place);
  for (const [key, part] of Object.entries(value)) {
    const repeated = repeatedIn(part, `${place}/${key}`, seen);
    if (repeated !== undefined) return repeated;
  }
  return undefined;
};

const matchers: { toMatchObject: (this: unknown, expected: unknown, ...rest: ReadonlyArray<unknown>) => unknown } = Object.getPrototypeOf(expect(undefined));

const compare = matchers.toMatchObject;

matchers.toMatchObject = function (expected, ...rest) {
  const repeated = repeatedIn(expected, "", new Map());
  if (repeated !== undefined) throw new Error(`toMatchObject got the same object at ${repeated.join(" and ")}. Bun compares it at the first place alone. Give each place a copy, or use toEqual.`);
  return compare.call(this, expected, ...rest);
};
