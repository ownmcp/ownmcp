import { Clock, Duration, Effect, Schema } from "effect";
import { EndpointUnavailable, type EngineError, PipeBusy } from "./errors.ts";
import type { Duplex } from "./session.ts";

const busyWindow = Duration.seconds(2);

const busyPause = Duration.millis(20);

const isBusy = Schema.is(PipeBusy);

export const patient = (attempt: Effect.Effect<Duplex | "absent", EngineError | PipeBusy>): Effect.Effect<Duplex | "absent", EngineError> =>
  Effect.gen(function* () {
    const end = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(busyWindow);
    const closedIn = (pause: Duration.Duration) => Effect.map(Clock.monotonicTimeNanos, (now) => now + Duration.toNanosUnsafe(pause) > end);
    for (;;) {
      const tried = yield* Effect.catchIf(attempt, isBusy, Effect.succeed);
      if (!isBusy(tried)) return tried;
      const unavailable = new EndpointUnavailable({ endpoint: tried.endpoint, reason: tried.reason });
      if (yield* closedIn(busyPause)) return yield* unavailable;
      yield* Effect.sleep(busyPause);
      if (yield* closedIn(Duration.zero)) return yield* unavailable;
    }
  });
