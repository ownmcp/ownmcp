import type { Principal } from "@ownmcp.dev/contracts/grant";
import { Context, Deferred, Effect } from "effect";
import { keyOf } from "./grant-generation.ts";

export type Side = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

export type AuthorityGate = {
  readonly holding: (principal: Principal) => Side;
  readonly changing: (principal: Principal) => Side;
};

type Waiter = { readonly exclusive: boolean; readonly ready: Deferred.Deferred<void>; entered: boolean };

export type Line = { readonly queue: Array<Waiter>; shared: number; exclusive: boolean };

const wake = (line: Line) => {
  for (let head = line.queue[0]; head !== undefined && !line.exclusive && (!head.exclusive || line.shared === 0); head = line.queue[0]) {
    line.queue.shift();
    head.entered = true;
    if (head.exclusive) line.exclusive = true;
    else line.shared += 1;
    Deferred.doneUnsafe(head.ready, Effect.void);
  }
};

const isIdle = ({ queue, shared, exclusive }: Line) => queue.length === 0 && shared === 0 && !exclusive;

export const makeGate = (lines = new Map<string, Line>()): AuthorityGate => {
  const lineOf = (key: string) => {
    const line = lines.get(key) ?? { queue: [], shared: 0, exclusive: false };
    lines.set(key, line);
    return line;
  };
  const leave = (key: string, line: Line, waiter: Waiter) =>
    Effect.sync(() => {
      if (!waiter.entered) line.queue.splice(line.queue.indexOf(waiter), 1);
      else if (waiter.exclusive) line.exclusive = false;
      else line.shared -= 1;
      wake(line);
      if (isIdle(line)) lines.delete(key);
    });
  const take =
    (asExclusive: boolean) =>
    (principal: Principal): Side =>
    (work) =>
      Effect.uninterruptibleMask((restore) => {
        const key = keyOf(principal);
        const line = lineOf(key);
        const waiter: Waiter = { exclusive: asExclusive, ready: Deferred.makeUnsafe<void>(), entered: false };
        line.queue.push(waiter);
        wake(line);
        return Effect.ensuring(Effect.andThen(restore(Deferred.await(waiter.ready)), restore(work)), leave(key, line, waiter));
      });
  return { holding: take(false), changing: take(true) };
};

export const AuthorityGate = Context.Reference<AuthorityGate>("ownmcp/engine/AuthorityGate", { defaultValue: () => makeGate() });
