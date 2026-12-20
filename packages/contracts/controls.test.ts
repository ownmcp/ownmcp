import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { splitControls } from "./controls.ts";

const verdict = (input: unknown) => Result.match(splitControls(input), { onSuccess: ({ content, controls }) => ({ content, controls }), onFailure: ({ _tag, paths }) => ({ _tag, paths }) });

describe("the write controls of a call", () => {
  test("an intent id of 1 or 128 ASCII letters, digits, - and _ passes, and 0 or 129 characters, other characters, both controls, a nonfinite number and a lone surrogate are refused", () => {
    expect(
      [
        { text: "a", intentId: "x" },
        { text: "a", intentId: "A-z_9".repeat(25) + "abc" },
        { text: "a", intentId: "𝄞".repeat(128) },
        { text: "a", intentId: " Ä-1\u00a0台北 " },
        { text: "a", intentId: "" },
        { text: "a", intentId: "x".repeat(129) },
        { text: "a", intentId: "x", repeatOf: "claim-1" },
        { text: "a", count: Number.POSITIVE_INFINITY },
        { text: "\ud800" },
        { "\udc00": "a" },
      ].map(verdict),
    ).toEqual([
      { content: { text: "a" }, controls: { intentId: "x" } },
      { content: { text: "a" }, controls: { intentId: "A-z_9".repeat(25) + "abc" } },
      { _tag: "InputInvalid", paths: ["/intentId"] },
      { _tag: "InputInvalid", paths: ["/intentId"] },
      { _tag: "InputInvalid", paths: ["/intentId"] },
      { _tag: "InputInvalid", paths: ["/intentId"] },
      { _tag: "InputInvalid", paths: [""] },
      { _tag: "InputInvalid", paths: ["/count"] },
      { _tag: "InputInvalid", paths: ["/text"] },
      { _tag: "InputInvalid", paths: [""] },
    ]);
  });

  test("fresh true or false passes as a control apart from the content, and any other value is refused at /fresh", () => {
    expect([{ id: "c-1", fresh: true }, { id: "c-1", fresh: false }, { id: "c-1", fresh: "true" }, { id: "c-1", fresh: 1 }, { id: "c-1", fresh: null }].map(verdict)).toEqual([
      { content: { id: "c-1" }, controls: { fresh: true } },
      { content: { id: "c-1" }, controls: { fresh: false } },
      { _tag: "InputInvalid", paths: ["/fresh"] },
      { _tag: "InputInvalid", paths: ["/fresh"] },
      { _tag: "InputInvalid", paths: ["/fresh"] },
    ]);
  });
});
