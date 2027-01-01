import { existsSync } from "node:fs";
import { expect, test } from "bun:test";
import { endsBefore, scratch } from "./folder.ts";

const ended: Array<readonly [string, boolean]> = [];
let folder = "";

test("a folder is open for everything that ends in it", () => {
  folder = scratch("ends");
  for (const name of ["first", "second"]) endsBefore(folder, async () => ended.push([name, existsSync(folder)]));
  expect(existsSync(folder)).toBe(true);
});

test("and is gone afterwards", () => {
  expect({ ended, isLeft: existsSync(folder) }).toEqual({ ended: [["second", true], ["first", true]], isLeft: false });
});
