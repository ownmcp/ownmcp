import fs from "node:fs";
import { expect, test } from "bun:test";
import { scratch } from "./harness.ts";

const made = [scratch("whole-file")];

test("passes with a scratch directory", () => {
  made.push(scratch("passed"));
});

test("fails with a scratch directory", () => {
  made.push(scratch("failed"));
  expect("red").toBe("green");
});

test("prints the scratch directories that are left", () => {
  console.log(`left: ${JSON.stringify(made.filter((directory) => fs.existsSync(directory)))}`);
});
