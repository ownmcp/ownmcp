import fs from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { scratch } from "./harness.ts";

test("leaves a file in a scratch directory and prints its path", () => {
  const directory = scratch("exit-b");
  fs.writeFileSync(path.join(directory, "left.txt"), "left");
  console.log(`scratch: ${directory}`);
});
