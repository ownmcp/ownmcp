import { Duration, Effect, Fiber, Function, Option } from "effect";

const turnsOfAWatch = 10;

const turnOfALimit = Duration.millis(100);

const passed = (time: Duration.Duration, turns: number): Effect.Effect<void> =>
  Effect.callback((resume) => {
    let left = turns;
    let waiting: ReturnType<typeof setTimeout>;
    const next = () => {
      waiting = setTimeout(() => ((left -= 1) === 0 ? resume(Effect.void) : next()), Duration.toMillis(time) / turns);
    };
    next();
    return Effect.sync(() => clearTimeout(waiting));
  });

export const turnsOf = (time: Duration.Duration) => passed(time, turnsOfAWatch);

export const withinTurns: {
  (limit: Duration.Duration): <A, E, R>(running: Effect.Effect<A, E, R>) => Effect.Effect<Option.Option<A>, E, R>;
  <A, E, R>(running: Effect.Effect<A, E, R>, limit: Duration.Duration): Effect.Effect<Option.Option<A>, E, R>;
} = Function.dual(2, <A, E, R>(running: Effect.Effect<A, E, R>, limit: Duration.Duration) => {
  const turns = Math.max(1, Math.ceil(Duration.toMillis(limit) / Duration.toMillis(turnOfALimit)));
  return Effect.raceFirst(Effect.asSome(running), Effect.as(passed(limit, turns), Option.none<A>()));
});

const waitsInARow = 3;

const spareTime = Duration.seconds(10);

export const limited = <A, E>(run: Effect.Effect<A, E>, longest: Duration.Duration, late: (total: string) => A): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const total = Duration.sum(Duration.times(longest, waitsInARow), spareTime);
    const fiber = yield* Effect.forkDetach(run);
    const exit = yield* withinTurns(Fiber.await(fiber), total).pipe(Effect.onInterrupt(() => Effect.sync(() => fiber.interruptUnsafe())));
    if (Option.isSome(exit)) return yield* exit.value;
    fiber.interruptUnsafe();
    return late(`did not end within ${Duration.toSeconds(total)} s`);
  });
