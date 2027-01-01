import { describe, expect, test } from "bun:test";
import type { Gap } from "@ownmcp.dev/contracts/feed";
import { ceilings } from "@ownmcp.dev/core/dispatcher";
import { Effect } from "effect";
import { pageOf } from "./page.ts";

type Row = { readonly id: number; readonly body: string };

type Member = { readonly id: number; readonly body?: string; readonly skipped?: true };

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

const position = "p".repeat(60);

const gaps: ReadonlyArray<readonly [string, Gap | undefined]> = [
  ["no gap", undefined],
  ["a gap of unknown extent", { after: position, sourceExtent: "unknown" }],
  ["a gap of unknown extent with a way past it", { after: position, resumeAfterGap: position, sourceExtent: "unknown" }],
  ["a gap of known extent", { after: position, sourceExtent: { through: position } }],
  ["a gap of known extent with a way past it", { after: position, resumeAfterGap: position, sourceExtent: { through: position } }],
];

const built = (rows: ReadonlyArray<Row>, gap?: Gap) => {
  let index = 0;
  const pulled = { count: 0 };
  const pull = Effect.sync(() => ((pulled.count += 1), rows[index++]));
  const { page } = Effect.runSync(
    pageOf(pull, {
      whole: ({ id, body }: Row): Member => ({ id, body }),
      marker: ({ id }: Row): Member => ({ id, skipped: true }),
      envelope: (last: Row | undefined, next: Row | undefined) => ({ position, through: last?.id ?? null, more: next !== undefined, ...(next === undefined && gap !== undefined ? { gap } : {}) }),
      page: (items, envelope) => ({ items, ...envelope }),
    }),
  );
  return { result: page, pulled: pulled.count };
};

const ofBytes = (total: number, resultWith: (body: string) => unknown) => {
  const body = "x".repeat(total - bytesOf(resultWith("")));
  expect(bytesOf(resultWith(body))).toBe(total);
  return body;
};

describe.each(gaps)("with %s in the result", (_, gap) => {
  const alone = (body: string) => ({ items: [{ id: 1, body }], position, through: 1, more: false, ...(gap === undefined ? {} : { gap }) });
  const two = (body: string) => ({ items: [{ id: 1, body: "first" }, { id: 2, body }], position, through: 2, more: false, ...(gap === undefined ? {} : { gap }) });

  test.each([
    [ceilings.resultBytes - 1, "whole"],
    [ceilings.resultBytes, "whole"],
    [ceilings.resultBytes + 1, "marker"],
  ] as const)("a row that makes a result of %i bytes alone arrives as %s", (total, expected) => {
    const body = ofBytes(total, alone);
    const { result } = built([{ id: 1, body }], gap);
    expect(result.items).toEqual(expected === "whole" ? [{ id: 1, body }] : [{ id: 1, skipped: true }]);
  });

  test.each([
    [ceilings.resultBytes - 1, 2],
    [ceilings.resultBytes, 2],
    [ceilings.resultBytes + 1, 1],
  ] as const)("two rows of %i bytes together fill %i places of the page", (total, count) => {
    const body = ofBytes(total, two);
    const { result } = built([{ id: 1, body: "first" }, { id: 2, body }], gap);
    expect({ ids: result.items.map(({ id }) => id), through: result.through, more: result.more, fits: bytesOf(result) <= ceilings.resultBytes }).toEqual({ ids: [1, 2].slice(0, count), through: count, more: count === 1, fits: true });
  });
});

test.each([
  [ceilings.rows - 1, ceilings.rows - 1, false],
  [ceilings.rows, ceilings.rows, false],
  [ceilings.rows + 1, ceilings.rows, true],
] as const)("of %i small rows a page holds %i", (count, held, more) => {
  const { result, pulled } = built(Array.from({ length: count }, (_, id) => ({ id, body: "" })));
  expect({ held: result.items.length, more: result.more, pulled }).toEqual({ held, more, pulled: Math.min(count, ceilings.rows) + 1 });
});

test("a page without a row has the bounds of an empty page", () => {
  expect(built([]).result).toEqual({ items: [], position, through: null, more: false });
});

test("a body is measured in the bytes of its JSON, where one character takes up to six", () => {
  const body = "\u0001".repeat(Math.ceil(ceilings.resultBytes / 6));
  expect(built([{ id: 1, body }]).result.items).toEqual([{ id: 1, skipped: true }]);
});
