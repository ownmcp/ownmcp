import { describe, expect, test } from "bun:test";

const refusal = (first: string, second: string) => `toMatchObject got the same object at ${first} and ${second}.`;

describe("toMatchObject", () => {
  test.each([
    ["object", { a: 1 }, { a: 2 }],
    ["array", [1], [2]],
    ["date", new Date(1), new Date(2)],
    ["map", new Map([[1, 1]]), new Map([[1, 2]])],
  ])("refuses the same %s at two places, where Bun compares the first alone", (_, shared, other) => {
    expect(() => expect([shared, other]).toMatchObject([shared, shared])).toThrow(refusal("/0", "/1"));
  });

  test("refuses it below other values, behind not and behind resolves", async () => {
    const shared = { a: 1 };
    const expected = { x: [{ w: 1, y: shared }, 2, { w: 1, y: shared }] };
    expect(() => expect({}).toMatchObject(expected)).toThrow(refusal("/x/0/y", "/x/2/y"));
    expect(() => expect({}).not.toMatchObject(expected)).toThrow(refusal("/x/0/y", "/x/2/y"));
    await expect(async () => expect(Promise.resolve({})).resolves.toMatchObject(expected)).toThrow(refusal("/x/0/y", "/x/2/y"));
  });

  test("still compares copies, a repeated matcher and a part of an object", () => {
    const text = expect.any(String);
    expect({ a: "x", b: "y", c: 3 }).toMatchObject({ a: text, b: text });
    expect(() => expect({ a: "x", b: 2 }).toMatchObject({ a: text, b: text })).toThrow();
    expect(() => expect([{ a: 1 }, { a: 2 }]).toMatchObject([{ a: 1 }, { a: 1 }])).toThrow();
  });
});
