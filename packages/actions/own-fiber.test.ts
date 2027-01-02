import { expect, test } from "bun:test";
import { Cause, Effect, Exit, Fiber, Semaphore } from "effect";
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

test("the result, the failure, the defect and the interrupt of a call reach its caller unchanged", async () => {
  const exitOf = (call: Effect.Effect<string, string>) => Effect.runPromiseExit(inItsOwnFiber(call));
  expect(await exitOf(Effect.succeed("answer"))).toEqual(Exit.succeed("answer"));
  expect(await exitOf(Effect.fail("refused"))).toEqual(Exit.fail("refused"));
  expect(await exitOf(Effect.die("broken"))).toEqual(Exit.die("broken"));
  const interrupted = await exitOf(Effect.interrupt);
  expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
});
