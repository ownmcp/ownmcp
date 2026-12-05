import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { checkSource, maximumIssues } from "./source.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const issuesOf = (bytes: Uint8Array) => Result.match(checkSource(bytes), { onSuccess: () => [], onFailure: (issues) => issues.map(({ kind, place }) => ({ kind, ...place })) });

describe("checkSource", () => {
  test("returns the decoded value of a valid I-JSON source", () => {
    const source = '{"a": [1, -2.5e3, true, null], "b\\u00e9": "x\\ud83d\\ude00", "__proto__": {"c": 9007199254740991}}';
    expect(Result.getOrThrow(checkSource(encode(source)))).toEqual(JSON.parse(source));
    expect(Object.hasOwn(Result.getOrThrow(checkSource(encode(source))) as object, "__proto__")).toBe(true);
  });

  test("refuses a duplicate member name at its place", () => {
    expect(issuesOf(encode('{"tools": {"send": 1,\n "send": 2}}'))).toEqual([{ kind: "duplicateName", offset: 23, line: 2, column: 2, pointer: "/tools/send" }]);
  });

  test("refuses an escaped equivalent of a member name", () => {
    expect(issuesOf(encode('{"a/b": 1, "a\\u002fb": 2, "a\\/b": 3}'))).toEqual([
      { kind: "duplicateName", offset: 11, line: 1, column: 12, pointer: "/a~1b" },
      { kind: "duplicateName", offset: 26, line: 1, column: 27, pointer: "/a~1b" },
    ]);
  });

  test("refuses an unpaired surrogate in a name and in a value", () => {
    expect(issuesOf(encode('{"\\ud800": "\\udc00x", "ok": "\\ud83d\\ude00"}'))).toEqual([
      { kind: "unpairedSurrogate", offset: 2, line: 1, column: 3, pointer: "" },
      { kind: "unpairedSurrogate", offset: 12, line: 1, column: 13, pointer: "/\ufffd" },
    ]);
  });

  test("refuses a noncharacter written raw and escaped", () => {
    expect(issuesOf(encode('["\ufdd0", "\\uffff", "\\ud83f\\udffe", "\ufffd"]'))).toEqual([
      { kind: "noncharacter", offset: 2, line: 1, column: 3, pointer: "/0" },
      { kind: "noncharacter", offset: 9, line: 1, column: 8, pointer: "/1" },
      { kind: "noncharacter", offset: 19, line: 1, column: 18, pointer: "/2" },
    ]);
  });

  test("refuses an integer above the safe range and keeps its neighbour", () => {
    expect(issuesOf(encode('{"max": 9007199254740991, "over": 9007199254740992, "big": 1e20, "low": -9007199254740992}'))).toEqual([
      { kind: "unsafeInteger", offset: 34, line: 1, column: 35, pointer: "/over" },
      { kind: "unsafeInteger", offset: 59, line: 1, column: 60, pointer: "/big" },
      { kind: "unsafeInteger", offset: 72, line: 1, column: 73, pointer: "/low" },
    ]);
  });

  test("refuses a number outside binary64", () => {
    expect(issuesOf(encode("[1e400]"))).toEqual([{ kind: "numberRange", offset: 1, line: 1, column: 2, pointer: "/0" }]);
  });

  test("refuses invalid UTF-8 at the first invalid byte", () => {
    expect(issuesOf(new Uint8Array([0x7b, 0x0a, 0x22, 0xc0, 0xaf, 0x22, 0x7d]))).toEqual([{ kind: "encoding", offset: 3, line: 2, column: 0, pointer: "" }]);
    expect(issuesOf(new Uint8Array([0x22, 0xed, 0xa0, 0x80, 0x22]))).toEqual([{ kind: "encoding", offset: 1, line: 1, column: 0, pointer: "" }]);
  });

  test("refuses a byte order mark, trailing text and a raw control character", () => {
    expect(issuesOf(encode("\ufeff{}")).map(({ kind }) => kind)).toEqual(["encoding"]);
    expect(issuesOf(encode("{} {}")).map(({ kind, offset }) => [kind, offset])).toEqual([["syntax", 3]]);
    expect(issuesOf(encode('["a\tb"]')).map(({ kind, offset }) => [kind, offset])).toEqual([["syntax", 3]]);
  });

  test("refuses nesting beyond the depth limit", () => {
    expect(issuesOf(encode("[".repeat(300) + "]".repeat(300))).map(({ kind }) => kind)).toEqual(["depth"]);
  });

  test("stops at the issue limit on a source full of noncharacters", () => {
    const issues = issuesOf(encode(JSON.stringify(Array(10_000).fill("\ufdd0"))));
    expect(issues.length).toBe(maximumIssues);
    expect(issues.at(-1)?.pointer).toBe(`/${maximumIssues - 1}`);
  });

  test("checks exact integers on the source token before conversion", () => {
    expect(issuesOf(encode('[9007199254740991, 9007199254740991.1, 9007199254740993, 1e-324, 1.5, 2.50e1, -9.007199254740991e15]'))).toEqual([
      { kind: "inexactNumber", offset: 19, line: 1, column: 20, pointer: "/1" },
      { kind: "unsafeInteger", offset: 39, line: 1, column: 40, pointer: "/2" },
      { kind: "inexactNumber", offset: 57, line: 1, column: 58, pointer: "/3" },
    ]);
  });

  test("classifies a long number with interior zeros without building it", () => {
    const fraction = `0.1${"0".repeat(200_000)}1`;
    const integral = `1${"0".repeat(200_000)}e-200000`;
    expect(Result.getOrThrow(checkSource(encode(`[${fraction}, ${integral}]`)))).toEqual([0.1, 1]);
    expect(issuesOf(encode(`[1${"0".repeat(20)}, 9007199254740992, 9007199254740991]`)).map(({ kind, pointer }) => [kind, pointer])).toEqual([["unsafeInteger", "/0"], ["unsafeInteger", "/1"]]);
  });
});
