import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Step } from "@ownmcp.dev/core/account";
import type { WhileOpen } from "@ownmcp.dev/core/dispatcher";
import { AccountPaused, type ConnectionReplaced } from "@ownmcp.dev/core/executor";
import { Context, Duration, Effect, Exit, Fiber, Result, Semaphore } from "effect";
import { type Absent, AccountRegistry, unreadRegistry } from "./accounts.ts";
import { EventAuthority } from "./events/authority.ts";
import { during, idleTurn, quietWithin, type Turn } from "./turn.ts";

type AccountTurn = Turn & { closed: boolean; readonly changing: Semaphore.Semaphore };

type Change = Effect.Effect<Step | Absent, CatalogError>;

export type Permitted = Effect.Effect<void, CatalogError>;

export type AccountTurns = {
  readonly whileOpen: (account: string, open: Effect.Effect<void, AccountPaused | ConnectionReplaced>) => WhileOpen;
  readonly pause: (account: string, permitted?: Permitted) => Change;
  readonly resume: (account: string, permitted?: Permitted) => Change;
  readonly inTurn: <A, E, R>(account: string, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly disconnect: (account: string, permitted?: Permitted) => Change;
  readonly busy: (account: string) => boolean;
};

export type Ends = { readonly rest: (account: string) => Effect.Effect<void>; readonly retire: (account: string) => Effect.Effect<void, CatalogError>; readonly fork: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<Fiber.Fiber<A, E>> };

const leaveWithin = Duration.seconds(5);

const noEnds: Ends = { rest: () => Effect.void, retire: () => Effect.void, fork: Effect.forkDetach };

const accepted = (exit: Exit.Exit<Step | Absent, CatalogError>) => Exit.isSuccess(exit) && (exit.value._tag === "Moved" || exit.value._tag === "Unchanged");

const isUnknown = (exit: Exit.Exit<Step | Absent, CatalogError>) => Exit.isFailure(exit) && exit.cause.reasons.some((reason) => reason._tag === "Fail" && reason.error._tag === "OutcomeUnknown");

export const turnsOver = ({ apply }: Pick<AccountRegistry, "apply">, { rest, retire, fork }: Ends, authority = Context.get(Context.empty(), EventAuthority)): AccountTurns => {
  const turns = new Map<string, AccountTurn>();
  const turnOf = (account: string) => {
    const known = turns.get(account);
    if (known !== undefined) return known;
    const made: AccountTurn = { ...idleTurn(), closed: false, changing: Semaphore.makeUnsafe(1) };
    turns.set(account, made);
    return made;
  };
  const marked = (account: string, turn: AccountTurn, event: "Pause" | "Resume" | "Disconnect") =>
    Effect.suspend(() => {
      const before = turn.closed;
      if (event !== "Resume") turn.closed = true;
      const applied = Effect.onExit(apply(account, { _tag: event }), (exit) =>
        Effect.sync(() => {
          turn.closed = accepted(exit) ? event !== "Resume" : before;
        }),
      );
      return event === "Resume" ? applied : authority.change<Step | Absent, CatalogError>([account], (exit) => (accepted(exit) || isUnknown(exit) ? [{ _tag: event === "Pause" ? "Paused" : "Ended", account }] : []))(applied);
    });
  const changing = (account: string, turn: AccountTurn, event: "Pause" | "Resume", permitted: Permitted, after: Effect.Effect<unknown>) => turn.changing.withPermit(Effect.andThen(permitted, Effect.uninterruptible(Effect.tap(marked(account, turn, event), after))));
  return {
    whileOpen: (account, open) => <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.flatMap(Effect.result(open), (stored): Effect.Effect<A, E | AccountPaused | ConnectionReplaced, R> => {
        const turn = turnOf(account);
        return !turn.closed && Result.isFailure(stored) ? Effect.fail(stored.failure) : during(turn, () => !turn.closed, new AccountPaused({ account }))(work);
      }),
    pause: (account, permitted = Effect.void) =>
      Effect.suspend(() => {
        const turn = turnOf(account);
        const resting = fork(Effect.andThen(turn.quiet.await, rest(account)));
        return Effect.tap(changing(account, turn, "Pause", permitted, resting), Effect.timeoutOption(turn.quiet.await, quietWithin));
      }),
    resume: (account, permitted = Effect.void) =>
      Effect.suspend(() => {
        const turn = turnOf(account);
        return changing(account, turn, "Resume", permitted, Effect.suspend(() => (turn.closed ? Effect.void : turn.quiet.release)));
      }),
    inTurn: (account, work) => Effect.suspend(() => turnOf(account).changing.withPermit(work)),
    disconnect: (account, permitted = Effect.void) =>
      Effect.suspend(() => {
        const turn = turnOf(account);
        const reopened = Effect.sync(() => {
          turn.closed = false;
        });
        const leaving = Effect.andThen(Effect.timeoutOption(turn.quiet.await, leaveWithin), retire(account)).pipe(Effect.tapError(() => reopened), Effect.andThen(reopened));
        const work = Effect.tap(Effect.uninterruptible(marked(account, turn, "Disconnect")), (step) => (step._tag === "Moved" || step._tag === "Unchanged" ? leaving : Effect.void));
        return Effect.flatMap(fork(turn.changing.withPermit(Effect.andThen(permitted, work))), Fiber.join);
      }),
    busy: (account) => (turns.get(account)?.running ?? 0) > 0,
  };
};

export const AccountTurns = Context.Reference<AccountTurns>("ownmcp/engine/AccountTurns", { defaultValue: () => turnsOver(unreadRegistry, noEnds) });
