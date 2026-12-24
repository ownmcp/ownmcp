import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Step } from "@ownmcp/core/account";
import type { WhileOpen } from "@ownmcp/core/dispatcher";
import { AccountPaused, type ConnectionReplaced } from "@ownmcp/core/executor";
import { Context, Duration, Effect, Exit, Fiber, Latch, Result, Semaphore } from "effect";
import { type Absent, AccountRegistry, unreadRegistry } from "./accounts.ts";

type Turn = { closed: boolean; running: number; readonly quiet: Latch.Latch; readonly changing: Semaphore.Semaphore };

type Change = Effect.Effect<Step | Absent, CatalogError>;

export type AccountTurns = {
  readonly whileOpen: (account: string, open: Effect.Effect<void, AccountPaused | ConnectionReplaced>) => WhileOpen;
  readonly pause: (account: string) => Change;
  readonly resume: (account: string) => Change;
  readonly inTurn: <A, E, R>(account: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly disconnect: (account: string) => Change;
  readonly busy: (account: string) => boolean;
};

export type Ends = { readonly rest: (account: string) => Effect.Effect<void>; readonly retire: (account: string) => Effect.Effect<void>; readonly fork: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<Fiber.Fiber<A, E>> };

const quietWithin = Duration.seconds(60);

const leaveWithin = Duration.seconds(5);

const noEnds: Ends = { rest: () => Effect.void, retire: () => Effect.void, fork: Effect.forkDetach };

const accepted = (exit: Exit.Exit<Step | Absent, CatalogError>) => Exit.isSuccess(exit) && (exit.value._tag === "Moved" || exit.value._tag === "Unchanged");

export const turnsOver = ({ apply }: Pick<AccountRegistry, "apply">, { rest, retire, fork }: Ends): AccountTurns => {
  const turns = new Map<string, Turn>();
  const turnOf = (account: string) => {
    const known = turns.get(account);
    if (known !== undefined) return known;
    const made: Turn = { closed: false, running: 0, quiet: Latch.makeUnsafe(true), changing: Semaphore.makeUnsafe(1) };
    turns.set(account, made);
    return made;
  };
  const marked = (account: string, turn: Turn, event: "Pause" | "Resume" | "Disconnect") =>
    Effect.suspend(() => {
      const before = turn.closed;
      if (event !== "Resume") turn.closed = true;
      return Effect.onExit(apply(account, { _tag: event }), (exit) =>
        Effect.sync(() => {
          turn.closed = accepted(exit) ? event !== "Resume" : before;
        }),
      );
    });
  const changing = (account: string, turn: Turn, event: "Pause" | "Resume") => turn.changing.withPermit(Effect.uninterruptible(marked(account, turn, event)));
  return {
    whileOpen: (account, open) => <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(Effect.result(open), (stored): Effect.Effect<A, E | AccountPaused | ConnectionReplaced, R> => {
          const turn = turnOf(account);
          if (turn.closed) return Effect.fail(new AccountPaused({ account }));
          if (Result.isFailure(stored)) return Effect.fail(stored.failure);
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
      ),
    pause: (account) =>
      Effect.suspend(() => {
        const turn = turnOf(account);
        return Effect.tap(changing(account, turn, "Pause"), () => Effect.andThen(fork(Effect.andThen(turn.quiet.await, rest(account))), Effect.timeoutOption(turn.quiet.await, quietWithin)));
      }),
    resume: (account) =>
      Effect.suspend(() => {
        const turn = turnOf(account);
        return Effect.tap(changing(account, turn, "Resume"), () => (turn.closed ? Effect.void : Effect.asVoid(turn.quiet.release)));
      }),
    inTurn: (account, work) => Effect.suspend(() => turnOf(account).changing.withPermit(work)),
    disconnect: (account) =>
      Effect.suspend(() => {
        const turn = turnOf(account);
        const leaving = Effect.andThen(
          Effect.andThen(Effect.timeoutOption(turn.quiet.await, leaveWithin), retire(account)),
          Effect.sync(() => {
            turn.closed = false;
          }),
        );
        const work = Effect.tap(Effect.uninterruptible(marked(account, turn, "Disconnect")), (step) => (step._tag === "Moved" || step._tag === "Unchanged" ? leaving : Effect.void));
        return Effect.flatMap(fork(turn.changing.withPermit(work)), Fiber.join);
      }),
    busy: (account) => (turns.get(account)?.running ?? 0) > 0,
  };
};

export const AccountTurns = Context.Reference<AccountTurns>("ownmcp/engine/AccountTurns", { defaultValue: () => turnsOver(unreadRegistry, noEnds) });
