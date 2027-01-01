import { expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { makePause } from "./pause.ts";

test.each([
  ["goes on at once while no time has passed", 0, false],
  ["lets others work after the 100 ms that a person notices", 100, true],
])("a pause %s", async (_, passed, hasWorked) => {
  let time = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => time);
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const pause = makePause();
      let worked = false;
      yield* Effect.forkChild(Effect.sync(() => void (worked = true)));
      time = passed;
      yield* pause;
      return worked;
    }),
  ).finally(() => clock.mockRestore());
  expect(seen).toBe(hasWorked);
});
