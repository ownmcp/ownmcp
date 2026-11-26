import { describe, expect, test } from "bun:test";
import { Linter } from "eslint";
import config from "../eslint.config.ts";

const errorsOf = (source: string) =>
  new Linter({ configType: "flat" })
    .verify(source, config, "example.ts")
    .filter((message) => message.severity === 2)
    .map((message) => message.ruleId);

describe("lint", () => {
  test("passes plain code", () => {
    expect(errorsOf("export const answer: number = 42;\n")).toEqual([]);
  });

  test("passes a shebang and comment markers inside strings", () => {
    expect(errorsOf('#!/usr/bin/env bun\nexport const url = "https://example.com/* x */";\n')).toEqual([]);
  });

  test("fails an explicit any", () => {
    expect(errorsOf("export const value: any = 1;\n")).toEqual(["@typescript-eslint/no-explicit-any"]);
  });

  test.each([
    ["a line comment", "// note\nexport const a = 1;\n"],
    ["a block comment", "/* note */\nexport const a = 1;\n"],
    ["a doc comment", "/** note */\nexport const a = 1;\n"],
    ["a triple-slash directive", '/// <reference types="bun" />\nexport const a = 1;\n'],
    ["a type checker directive", "// @ts-expect-error\nexport const a: number = 'x';\n"],
  ])("fails %s", (_, source) => {
    expect(errorsOf(source)).toEqual(["ownmcp/no-comments"]);
  });

  test("ignores a disable directive and fails it as a comment", () => {
    expect(errorsOf("/* eslint-disable */\nexport const value: any = 1;\n").sort()).toEqual([
      "@typescript-eslint/no-explicit-any",
      "ownmcp/no-comments",
    ]);
  });
});
