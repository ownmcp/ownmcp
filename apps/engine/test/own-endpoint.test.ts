import { expect, test } from "bun:test";
import path from "node:path";
import { scratch } from "./harness.ts";
import { childTarget } from "./platform-engine.ts";

test("two homes with the same last part give two endpoints, and one home gives one", () => {
  const first = path.join(scratch("first"), "home");
  const second = path.join(scratch("second"), "home");
  expect(childTarget(first)).toEqual(childTarget(first));
  expect(childTarget(second)).not.toEqual(childTarget(first));
});
