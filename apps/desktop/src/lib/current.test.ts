import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { inOrder } from "./current.ts";
import type { Reading } from "./setting.ts";

describe("answers shown in order", () => {
  test("a switch change that ends after an earlier read was sent stays visible when the earlier answer arrives late", async () => {
    const shown: Reading<string>[] = [];
    await Effect.gen(function* () {
      const settle = inOrder<string>((reading) => void shown.push(reading));
      const late = yield* Deferred.make<string>();
      const read = yield* Effect.forkChild(settle(Deferred.await(late)));
      yield* Effect.yieldNow;
      const change = yield* Effect.forkChild(settle(Effect.succeed("off")));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(late, "on");
      yield* Fiber.join(read);
      yield* Fiber.join(change);
    }).pipe(Effect.runPromise);
    expect(shown.at(-1)).toEqual({ answer: "off" });
  });

  test("shows the summary of a failed answer", async () => {
    const shown: Reading<string>[] = [];
    await Effect.runPromise(inOrder<string>((reading) => void shown.push(reading))(Effect.fail({ _tag: "DesktopAppNotRunning" })));
    expect(shown).toEqual([{ failure: expect.any(String) }]);
  });
});
