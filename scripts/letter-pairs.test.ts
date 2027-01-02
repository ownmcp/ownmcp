import { expect, test } from "bun:test";
import { inBook, inReadings, tableOf } from "./letter-pairs.ts";

test("a pair has a higher digit the more words of a language have it, whatever their case, their accents and their number", () => {
  const table = tableOf([["Ähre ahre Ahre bahn Kahn"], ["zahn"]]);
  const digit = (pair: string) => Number(table[pair.charCodeAt(0) - 97]?.[pair.charCodeAt(1) - 97]);
  expect([table.length, new Set(table.map((line) => line.length))]).toEqual([26, new Set([26])]);
  expect(digit("ah")).toBeGreaterThan(digit("hr"));
  expect(digit("hr")).toBeGreaterThan(digit("qx"));
  expect(tableOf([["ahre bahn kahn"], ["zahn"]])).toEqual(table);
});

test("only the text of a book counts, and Chinese readings stand in pairs", () => {
  expect(inBook("Title\r\n*** START OF THE EBOOK ***\r\nCall me\r\n*** END OF THE EBOOK ***\r\nLicence")).toBe("\nCall me\n");
  expect(inReadings("# kMandarin\nU+3400\tkMandarin\tqiū\nU+3401\tkCantonese\ttim2\nU+3401\tkMandarin\ttiàn\n")).toBe("qiūtiàn tiàn");
});
