import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { asked, atOnce, inSteps, type Paced, paced, type Steps } from "./paced.ts";

let now = 0;

beforeEach(() => void spyOn(performance, "now").mockImplementation(() => now));

afterEach(() => void mock.restore());

const working = function* (steps: number): Steps<number> {
  for (let step = 0; step < steps; step += 1) {
    now += 1;
    yield;
  }
  return steps;
};

test("long work lets the rest of the process take its turn, and short work goes through at once", async () => {
  const turnsIn = async (steps: number) => {
    let [turns, isOpen] = [0, true];
    const turn = () => {
      turns += 1;
      if (isOpen) setImmediate(turn);
    };
    setImmediate(turn);
    const done = await Effect.runPromise(inSteps(() => working(steps)));
    isOpen = false;
    return { done, turns };
  };
  expect(await turnsIn(3)).toEqual({ done: 3, turns: 0 });
  const { done, turns } = await turnsIn(120);
  expect([done, turns >= 5]).toEqual([120, true]);
});

test("work asks an effect in the middle and goes on with its answer, and ends with its failure", async () => {
  const adding = function* (effect: Effect.Effect<number, string>): Paced<number, string> {
    return (yield* asked(effect)) + 1;
  };
  expect(await Effect.runPromise(paced(() => adding(Effect.succeed(1))))).toBe(2);
  expect(await Effect.runPromise(Effect.flip(paced(() => adding(Effect.fail("gone")))))).toBe("gone");
});

test("work without a pause has the same result", () => {
  expect(atOnce(working(2))).toBe(2);
});
