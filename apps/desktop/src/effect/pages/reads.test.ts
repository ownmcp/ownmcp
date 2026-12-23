import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { places } from "../catalog.ts";
import { inTurn } from "./reads.ts";

test("a switch change that ends after an earlier read was sent stays visible when the earlier answer arrives late", async () => {
  const shown: unknown[] = [];
  const settle = (effect: Effect.Effect<string>) => Effect.map(inTurn(effect, places.control), (read) => shown.push(read));
  await Effect.gen(function* () {
    const late = yield* Deferred.make<string>();
    const read = yield* Effect.forkChild(settle(Deferred.await(late)));
    yield* Effect.yieldNow;
    const change = yield* Effect.forkChild(settle(Effect.succeed("off")));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(late, "on");
    yield* Fiber.join(read);
    yield* Fiber.join(change);
  }).pipe(Effect.runPromise);
  expect(shown.at(-1)).toMatchObject({ answer: "off" });
});
