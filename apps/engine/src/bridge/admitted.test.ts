import { expect, test } from "bun:test";
import { isAdmitted } from "./admitted.ts";

test("no bridge to a real service runs while the addresses it reaches are unchecked", () => {
  expect(["invented", "whatsapp", "line", "telegram", "signal", "discord"].filter(isAdmitted)).toEqual(["invented"]);
});
