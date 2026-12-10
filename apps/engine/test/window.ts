import { Clock, Duration, Effect } from "effect";

export const inBound = ["window armed", "thread held", "window ended"];

export const windowTrace = (bound: Duration.Duration) => {
  const order: string[] = [];
  const tracing = (live: Clock.Clock): Clock.Clock => ({
    currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
    currentTimeMillis: live.currentTimeMillis,
    currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
    currentTimeNanos: live.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: live.monotonicTimeNanos,
    sleep: (duration) =>
      Duration.equals(duration, bound)
        ? Effect.andThen(
            Effect.sync(() => order.push("window armed")),
            Effect.andThen(live.sleep(duration), Effect.sync(() => order.push("window ended"))),
          )
        : live.sleep(duration),
  });
  return {
    hold: (millis: number) => {
      order.push("thread held");
      Bun.sleepSync(millis);
    },
    run: <A, E, R>(run: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        order.length = 0;
        return Clock.clockWith((live) => Effect.provideService(run, Clock.Clock, tracing(live)));
      }),
    order: () => [...order],
  };
};
