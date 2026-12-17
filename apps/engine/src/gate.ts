import { Context, Deferred, Effect } from "effect";

export type AuthorityGate = {
  readonly holding: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly changing: <A, E, R>(change: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
};

type Waiter = { readonly exclusive: boolean; readonly ready: Deferred.Deferred<void>; entered: boolean };

export const makeGate = (): AuthorityGate => {
  const queue: Array<Waiter> = [];
  let shared = 0;
  let exclusive = false;
  const wake = () => {
    for (let head = queue[0]; head !== undefined && !exclusive && (!head.exclusive || shared === 0); head = queue[0]) {
      queue.shift();
      head.entered = true;
      if (head.exclusive) exclusive = true;
      else shared += 1;
      Deferred.doneUnsafe(head.ready, Effect.void);
    }
  };
  const leave = (waiter: Waiter) =>
    Effect.sync(() => {
      if (!waiter.entered) queue.splice(queue.indexOf(waiter), 1);
      else if (waiter.exclusive) exclusive = false;
      else shared -= 1;
      wake();
    });
  const take =
    (asExclusive: boolean) =>
    <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) => {
        const waiter: Waiter = { exclusive: asExclusive, ready: Deferred.makeUnsafe<void>(), entered: false };
        queue.push(waiter);
        wake();
        return Effect.ensuring(Effect.andThen(restore(Deferred.await(waiter.ready)), restore(work)), leave(waiter));
      });
  return { holding: take(false), changing: take(true) };
};

export const AuthorityGate = Context.Reference<AuthorityGate>("ownmcp/engine/AuthorityGate", { defaultValue: makeGate });
