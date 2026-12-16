import { describe, expect, test } from "bun:test";
import { Duration, Effect, Exit, Option } from "effect";
import { waitFor } from "./chrome.ts";

describe("the waits of the executor tests", () => {
  test("a wait that never holds fails with its step and the time it waited", async () => {
    const exit = await Effect.runPromise(Effect.exit(waitFor("the never step", Effect.succeed(0), (value) => value > 0, Duration.millis(300))));
    const failure = Option.getOrUndefined(Exit.findErrorOption(exit));
    expect({ tag: failure?._tag, step: failure?.step, waitedAtLeast: (failure?.waitedMs ?? 0) >= 300 }).toEqual({ tag: "Stalled", step: "the never step", waitedAtLeast: true });
  });
});
