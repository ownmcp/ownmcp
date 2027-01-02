import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { literalsIn } from "./literals.ts";

const cookie = "k3y/Ä+of a=session";
const percent = encodeURIComponent(cookie);
const base64 = Buffer.from(cookie).toString("base64");

const spelled: Readonly<Record<string, string>> = {
  "as it is": cookie,
  "with percent signs": percent,
  "with percent signs and small letters": percent.replace(/%[0-9A-F]{2}/gu, (code) => code.toLowerCase()),
  "in Base64": base64,
  "in Base64 without its end": base64.replace(/=+$/u, ""),
  "in Base64 for addresses": Buffer.from(cookie).toString("base64url"),
};

const inText = (text: string, known: ReadonlyArray<string>, name = "recipe/recipe.json") => Effect.runSync(literalsIn([{ name, text }], known));

describe("the known values of a recording in the files that an author gives away", () => {
  test.each(Object.entries(spelled))("are found %s in a value, a key, a text and a file name, and the answer has none of them", (_, value) => {
    const files = [
      { name: "recipe/recipe.json", text: JSON.stringify({ tools: { whoami: { description: `Reads ${value} once.` } } }, undefined, 2) },
      { name: "recipe/cases.json", text: JSON.stringify({ [value]: 1 }) },
      { name: "recipe/README.md", text: `One line.\nA token: ${value}\n` },
      { name: `recipe/${value}.json`, text: "{}" },
      { name: "NOTICE.md", text: "Nothing." },
    ];
    const answer = Effect.runSync(literalsIn(files, [cookie]));
    expect(answer).toEqual({
      places: [
        { file: "recipe/recipe.json", line: 4, column: expect.any(Number) },
        { file: "recipe/cases.json", line: 1, column: expect.any(Number) },
        { file: "recipe/README.md", line: 2, column: 10 },
        { file: "file 4" },
      ],
      compared: 1,
      tooShort: 0,
    });
    expect(Object.values(spelled).filter((each) => JSON.stringify(answer).includes(each))).toEqual([]);
  });

  test("are found behind the escapes of JSON", () => {
    const escaped = [...cookie].map((letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    expect(inText(`{"a": "${escaped}"}`, [cookie]).places).toHaveLength(1);
  });

  test("are found from 6 characters on inside a text, with 4 and 5 only as a whole value or key", () => {
    const text = JSON.stringify({ inside: "xabcdefx", whole: "abcde", part: "xabcdex", abcd: 1, number: 12345 });
    const columns = (known: string) => inText(text, [known]).places.map(({ column = 0 }) => text.slice(column - 1).match(/^"?(\w+)/u)?.[1]);
    expect({ six: inText(text, ["abcdef"]).places.length, five: columns("abcde"), four: columns("abcd"), number: columns("12345") }).toEqual({ six: 1, five: ["abcde"], four: ["abcd"], number: ["12345"] });
  });

  test("with 4 characters count as the whole name of a file", () => {
    expect(inText("{}", ["abcd"], "recipe/abcd.json").places).toEqual([{ file: "file 1" }]);
  });

  test("with fewer than 4 characters are not compared, and the answer has their number", () => {
    expect(inText('{"a": "1"}', ["1", "abc", '"ab"', cookie])).toEqual({ places: [], compared: 1, tooShort: 3 });
  });

  test("leave nothing compared when there are none", () => {
    expect(inText('{"a": "1"}', [])).toEqual({ places: [], compared: 0, tooShort: 0 });
  });
});
