import { expect, test } from "bun:test";
import { type Evidence, verdictOf } from "./proof.ts";

const arrived: Evidence = { starts: 0, stuckAt: undefined, trigger: "/launch 302 key", awaitedPage: "taken", loaded: true, shown: ["taken"] };

test("no start counts only after the click arrived and its page loaded", () => {
  expect(verdictOf(arrived)).toEqual({ valid: true, starts: 0 });
});

test("a lost click is invalid and has no number of starts", () => {
  expect(verdictOf({ ...arrived, trigger: undefined, loaded: false, shown: ["start"] })).toEqual({ valid: false, why: "the click or its request never arrived" });
});

test("a page that never loaded is invalid and names what the windows showed", () => {
  expect(verdictOf({ ...arrived, loaded: false, shown: ["outer"] })).toEqual({ valid: false, why: '"taken" never loaded, the windows showed: outer' });
});

test("a start counts, whatever else is missing", () => {
  expect(verdictOf({ ...arrived, starts: 1, trigger: undefined, loaded: false, stuckAt: "start" })).toEqual({ valid: true, starts: 1 });
});
