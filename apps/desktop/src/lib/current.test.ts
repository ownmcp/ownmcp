import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { inOrder, rereads } from "./current.ts";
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

describe("reads of a page", () => {
  const count = (focusAt: ReadonlyArray<number>, until: number) =>
    Effect.gen(function* () {
      const focus = Stream.flatMap(Stream.fromIterable(focusAt), (at) => Stream.fromEffect(Effect.sleep(`${at} millis`)), { concurrency: "unbounded" });
      let reads = 0;
      const fiber = yield* Effect.forkChild(Stream.runForEach(rereads(Stream.make("running"), focus), () => Effect.sync(() => void reads++)));
      for (let at = 0; at < until; at += 10) yield* TestClock.adjust("10 millis");
      yield* Fiber.interrupt(fiber);
      return reads;
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  test("reads once when the window gets focus while the page opens", async () => {
    expect(await count([50, 50], 900)).toBe(1);
  });

  test("reads again when the user focuses the window later", async () => {
    expect(await count([50, 5000], 6000)).toBe(2);
  });
});
