import { expect, test } from "bun:test";
import { Effect, Exit, Fiber, Semaphore } from "effect";
import { inItsOwnFiber } from "./own-fiber.ts";

test("a caller that leaves frees its permit, also when the call cannot clean up after itself", async () => {
  const noEffect = ((self: unknown) => self) as never as Effect.Effect<void>;
  const next = Effect.gen(function* () {
    const permit = yield* Semaphore.make(1);
    const caller = yield* Effect.forkChild(permit.withPermit(inItsOwnFiber(Effect.onInterrupt(Effect.never, () => noEffect))), { startImmediately: true });
    yield* Fiber.interrupt(caller);
    return yield* Effect.timeoutOption(permit.withPermit(Effect.succeed("next")), "1 second");
  });
  expect(await Effect.runPromise(next)).toMatchObject({ _tag: "Some", value: "next" });
});

test("a caller that leaves interrupts its call and waits for the clean-up of the call", async () => {
  const steps: string[] = [];
  const left = Effect.gen(function* () {
    const call = Effect.onInterrupt(Effect.never, () => Effect.andThen(Effect.sleep("20 millis"), Effect.sync(() => steps.push("call"))));
    const caller = yield* Effect.forkChild(Effect.onExit(inItsOwnFiber(call), () => Effect.sync(() => steps.push("caller"))), { startImmediately: true });
    yield* Fiber.interrupt(caller);
  });
  await Effect.runPromise(left);
  expect(steps).toEqual(["call", "caller"]);
});

test("a call gives its caller its result and its failure", async () => {
  expect(await Effect.runPromise(inItsOwnFiber(Effect.succeed("answer")))).toBe("answer");
  expect(await Effect.runPromiseExit(inItsOwnFiber(Effect.fail("refused")))).toEqual(Exit.fail("refused"));
});
