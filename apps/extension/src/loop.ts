import { Duration, Effect, Exit } from "effect";
import type { Ended } from "./port.ts";

const steps = [1, 2, 4, 8, 16, 25].map((seconds) => Duration.seconds(seconds));

const slowest = steps.length - 1;

export const keepConnected = (port: Effect.Effect<Ended>): Effect.Effect<never> =>
  Effect.gen(function* () {
    let next = 0;
    for (;;) {
      const exit = yield* Effect.exit(port);
      const ended = Exit.isSuccess(exit) ? exit.value : "closed";
      if (ended === "proven") next = 0;
      if (ended === "versionUnknown") next = slowest;
      yield* Effect.sleep(steps[next] ?? Duration.seconds(25));
      next = Math.min(next + 1, slowest);
    }
  });
