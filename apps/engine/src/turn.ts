import { Duration, Effect, Latch } from "effect";

export type Turn = { running: number; readonly quiet: Latch.Latch };

export const quietWithin = Duration.seconds(60);

export const idleTurn = (): Turn => ({ running: 0, quiet: Latch.makeUnsafe(true) });

export const during =
  <F>(turn: Turn, admitted: () => boolean, refused: F) =>
  <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E | F, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend((): Effect.Effect<A, E | F, R> => {
        if (!admitted()) return Effect.fail(refused);
        turn.running += 1;
        turn.quiet.closeUnsafe();
        return Effect.ensuring(
          restore(work),
          Effect.sync(() => {
            turn.running -= 1;
            if (turn.running === 0) turn.quiet.openUnsafe();
          }),
        );
      }),
    );
