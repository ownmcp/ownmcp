import { describe, expect, test } from "bun:test";
import { cssIssueOf } from "./css.ts";

describe("a selector of an integration", () => {
  test.each([
    "main",
    "*",
    "main > section.card, #root [role=\"listitem\"]",
    "main :is(h1, h2):not(aside *)",
    "main a[href*='/company/' i]:first-of-type",
    "li:has(> a[href^=\"/jobs/\"], + li) ~ p",
    "div:nth-of-type(2) button:not(:disabled)",
    "[data-urn]",
  ])("is accepted: %s", (selector) => {
    expect(cssIssueOf(selector)).toBeUndefined();
  });

  test.each(["", " ", "main >", "main,", "main,,p", "a[href", "a[href='x]", "p:contains('x')", "p::before", "p:has(a:has(b))", ":not()", "main{}", "a[href=\"\\22\"]", "1a", "p:nth-of-type(n + 2)", "> p", "a)"])("is refused: %s", (selector) => {
    expect(cssIssueOf(selector)).toBeString();
  });

  test("has at most 500 characters", () => {
    expect([cssIssueOf("a".repeat(500)), cssIssueOf("a".repeat(501))]).toEqual([undefined, "the selector has 501 characters, above the limit of 500"]);
  });
});
