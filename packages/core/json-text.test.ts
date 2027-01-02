import { expect, test } from "bun:test";
import { parsed, parsing, textOf } from "./json-text.ts";

const piece = 262_144;

const blank = " ".repeat(piece);

const listOf = (count: number, item: (index: number) => string) => Array.from({ length: count }, (_, index) => item(index)).join(",");

const point = (index: number) => `{"type":"Point","at":[13.${1234567890123456 + index},52.50]}`;

test.each([
  ["numbers", `[${listOf(400_000, (index) => String(index % 10))}]`],
  ["numbers in their own spelling", `[${listOf(60_000, (index) => `1.${index}0`)}]`],
  ["objects in a list in an object", `{"first":{"a":[1]},"features":[${listOf(16_000, point)}],"last":{"b":[2,3]}}`],
  ["lists in lists", `[[1],[${listOf(20_000, (index) => `[[${index}],["a"],[],{}]`)}],[[2]],3]`],
  ["texts with brackets, quotes and commas", `[${listOf(30_000, (index) => `"${index},]}\\"[{\\\\"`)}]`],
  ["one long text", `["${"a,".repeat(300_000)}",1]`],
  ["a name that every object has", `{"__proto__":{"a":[${listOf(30_000, point)}]},"constructor":[${listOf(30_000, String)}]}`],
  ["the same name behind a long value", `{"a":[${listOf(30_000, point)}],"__proto__":{"b":[1]}}`],
])("a long text reads as it is written: %s", (_, text) => {
  expect(textOf(parsed(text) ?? null) === text).toBe(true);
});

test.each([
  ["a name that stands twice", `{"a":[${listOf(300_000, () => "1")}],"b":2,"a":[3],"c":4}`],
  ["the same name after a long value", `{"a":{"b":[${listOf(300_000, () => "1")}],"b":5},"a":{"d":6}}`],
  ["names that are numbers", `{"b":1,"2":[${listOf(300_000, () => "1")}],"1":[${listOf(300_000, () => "2")}],"a":3}`],
  ["a name with an escape", `{"\\u0061\\n":[${listOf(300_000, () => "1")}]}`],
  ["space around each sign", `[ ${listOf(200_000, () => " 1 ")} ${blank} , 2 ${blank}${blank} ]`],
])("a long text reads as every JSON reader reads it: %s", (_, text) => {
  expect(textOf(parsed(text) ?? null) === JSON.stringify(JSON.parse(text))).toBe(true);
});

test.each([
  ["nothing before a comma", `[${blank},1${blank}${blank}]`],
  ["nothing after a comma", `[1${blank},]${blank}${blank}`],
  ["nothing between two commas", `[1${blank},${blank},1${blank}]`],
  ["no first field", `{${blank},"a":1${blank}${blank}}`],
  ["no last field", `{"a":1${blank},}${blank}${blank}`],
  ["a name without a value", `{"a"${blank},"b":1${blank}${blank}}`],
  ["a list that ends as an object", `[[1${blank},2},3${blank}${blank}]`],
  ["no end", `[${listOf(400_000, () => "1")}`],
  ["two lists", `[${listOf(400_000, () => "1")}],[1]`],
])("a long text that is no JSON stays unread: %s", (_, text) => {
  expect(parsed(text)).toBeUndefined();
});

test("a long text of JSON that was cut out of a string is passed over at once", () => {
  const begun = performance.now();
  expect(parsed(`{\\"text\\":\\"${"a".repeat(2 * piece)}\\",\\"items\\":[${listOf(3_000, (index) => `{\\"id\\":${index},\\"name\\":\\"Latte\\"}`)}]}`)).toBeUndefined();
  expect(performance.now() - begun).toBeLessThan(1_000);
});

test("a long list is read in many short steps", () => {
  expect([...parsing(`[${listOf(1_000_000, () => "1")}]`)].length).toBeGreaterThan(12);
});

type Made = { readonly text: string; readonly next: () => number };

const madeFrom = (seed: number): Made => {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  const names = ["a", "1", "__proto__", "constructor", "b,\\\"[", "", "\\u0061"];
  const leaves = ["1", "-0", "1.50", "12345678901234567890", "9007199254740993", "true", "null", '"x,]}\\"["', '"\u{1f600},"', '""'];
  const one = <A>(all: ReadonlyArray<A>, other: A) => all[Math.floor(next() * all.length)] ?? other;
  const value = (size: number): string => {
    if (size < 40 || next() < 0.2) return one(leaves, "1");
    const [isList, parts] = [next() < 0.5, new Array<string>()];
    for (let left = size; left > 0; left -= 20) {
      const inner = value(next() < 0.1 ? left / 2 : 30);
      parts.push(`${one(["", " ", "\n"], "")}${isList ? "" : `"${one(names, "a")}":`}${inner}`);
      left -= inner.length;
    }
    return isList ? `[${parts.join(",")}]` : `{${parts.join(",")}}`;
  };
  return { text: `[${Array.from({ length: 20 }, () => value(40_000)).join(",")},${listOf(30_000, point)}]`, next };
};

const plainly = (text: string) => {
  const kept = (_: string, value: unknown, { source }: { readonly source?: string }) => (typeof value === "number" && source !== undefined && source !== String(value) ? { toJSON: () => JSON.rawJSON(source) } : value);
  try {
    return JSON.stringify(JSON.parse(text, kept as Parameters<typeof JSON.parse>[1]));
  } catch {
    return undefined;
  }
};

const readText = (text: string) => {
  const node = parsed(text);
  return node === undefined ? undefined : textOf(node);
};

test.each([1, 2, 3, 4, 5, 6, 7, 8])("a long text from a random mix reads in pieces as it reads at once, whole and with one sign too many or too few: %p", (seed) => {
  const { text, next } = madeFrom(seed);
  const at = text.indexOf(",", Math.floor(next() * text.length * 0.9));
  const broken = [`${text.slice(0, at)},${text.slice(at)}`, text.slice(0, at) + text.slice(at + 1), `${text.slice(0, at)}]${text.slice(at)}`, text.slice(0, at)];
  expect([text, ...broken].map((one) => readText(one) === plainly(one))).toEqual([true, true, true, true, true]);
});

test.each([-2, -1, 0, 1])("a sign of two halves stays whole at the edge of a piece, moved by %p", (by) => {
  const text = `["${"a".repeat(piece - 2 + by)}\u{1f600}","\u{1f600}",${listOf(200_000, () => "1")}]`;
  expect(readText(text) === text).toBe(true);
});
