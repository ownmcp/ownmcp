import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Step } from "@ownmcp/core/account";
import type { WhileOpen } from "@ownmcp/core/dispatcher";
import { AccountPaused } from "@ownmcp/core/executor";
import { Context, Duration, Effect, Exit, Latch, Layer, Semaphore } from "effect";
import { type Absent, AccountRegistry, unreadRegistry } from "./accounts.ts";

type Turn = { closed: boolean; running: number; readonly quiet: Latch.Latch; readonly changing: Semaphore.Semaphore };

type Change = Effect.Effect<Step | Absent, CatalogError>;

export type AccountTurns = {
  readonly whileOpen: (account: string, paused: Effect.Effect<boolean>) => WhileOpen;
  readonly pause: (account: string) => Change;
  readonly resume: (account: string) => Change;
  readonly inTurn: <A, E, R>(account: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
};

const quietWithin = Duration.seconds(60);

const accepted = (exit: Exit.Exit<Step | Absent, CatalogError>) => Exit.isSuccess(exit) && (exit.value._tag === "Moved" || exit.value._tag === "Unchanged");

const turnsOver = ({ apply }: Pick<AccountRegistry, "apply">): AccountTurns => {
  const turns = new Map<string, Turn>();
  const turnOf = (account: string) => {
    const known = turns.get(account);
    if (known !== undefined) return known;
    const made: Turn = { closed: false, running: 0, quiet: Latch.makeUnsafe(true), changing: Semaphore.makeUnsafe(1) };
    turns.set(account, made);
    return made;
  };
  const changing = (account: string, turn: Turn, event: "Pause" | "Resume") =>
    turn.changing.withPermit(
      Effect.uninterruptible(
        Effect.suspend(() => {
          const before = turn.closed;
          if (event === "Pause") turn.closed = true;
          return Effect.onExit(apply(account, { _tag: event }), (exit) =>
            Effect.sync(() => {
              turn.closed = accepted(exit) ? event === "Pause" : before;
            }),
          );
        }),
      ),
    );
  return {
    whileOpen: (account, paused) => <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(paused, (stored): Effect.Effect<A, E | AccountPaused, R> => {
          const turn = turnOf(account);
          if (stored || turn.closed) return Effect.fail(new AccountPaused({ account }));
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
        return Effect.tap(changing(account, turn, "Pause"), () => Effect.timeoutOption(turn.quiet.await, quietWithin));
      }),
    resume: (account) =>
      Effect.suspend(() => {
        const turn = turnOf(account);
        return Effect.tap(changing(account, turn, "Resume"), () => (turn.closed ? Effect.void : Effect.asVoid(turn.quiet.release)));
      }),
    inTurn: (account, work) => Effect.suspend(() => turnOf(account).changing.withPermit(work)),
  };
};

export const AccountTurns = Context.Reference<AccountTurns>("ownmcp/engine/AccountTurns", { defaultValue: () => turnsOver(unreadRegistry) });

export const layerAccountTurns = Layer.effect(AccountTurns)(Effect.map(AccountRegistry, turnsOver));
