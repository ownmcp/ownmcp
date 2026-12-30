import { Deferred, Effect, type Scope } from "effect";

export type Seats = {
  readonly enter: (tab: number) => Effect.Effect<boolean, never, Scope.Scope>;
  readonly bar: (tab: number) => void;
  readonly unbar: (tab: number) => void;
  readonly free: (tab: number) => Effect.Effect<void>;
};

export const openSeats = (): Seats => {
  const barred = new Set<number>();
  const taken = new Map<number, { users: number; readonly left: Deferred.Deferred<void> }>();
  return {
    enter: (tab) =>
      Effect.map(
        Effect.acquireRelease(
          Effect.sync(() => {
            if (barred.has(tab)) return undefined;
            const seat = taken.get(tab) ?? { users: 0, left: Deferred.makeUnsafe<void>() };
            seat.users += 1;
            taken.set(tab, seat);
            return seat;
          }),
          (seat) =>
            Effect.sync(() => {
              if (seat === undefined) return;
              seat.users -= 1;
              if (seat.users > 0) return;
              taken.delete(tab);
              Deferred.doneUnsafe(seat.left, Effect.void);
            }),
        ),
        (seat) => seat !== undefined,
      ),
    bar: (tab) => void barred.add(tab),
    unbar: (tab) => void barred.delete(tab),
    free: (tab) =>
      Effect.suspend(() => {
        const seat = taken.get(tab);
        return seat === undefined ? Effect.void : Deferred.await(seat.left);
      }),
  };
};
