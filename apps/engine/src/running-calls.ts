import { ceilings } from "@ownmcp.dev/core/dispatcher";
import type { PageExecutor, ReplyLost, SessionUnavailable } from "@ownmcp.dev/core/executor";
import type { HandOver, NotSent, PressVisit, Submit } from "@ownmcp.dev/core/page-press";
import { Clock, Duration, Effect, Latch, Option, type Scope } from "effect";

export const leaveWithin = Duration.millis(ceilings.timeMs);

const nextWithin = Duration.toMillis(leaveWithin) + 15_000;

export type Call = { sends: boolean };

export const runningCalls = () => {
  const calls = new Set<Call>();
  let [late, over] = [false, false];
  let changed = Latch.makeUnsafe();

  const changing = (change: () => void) =>
    Effect.sync(() => {
      change();
      const former = changed;
      changed = Latch.makeUnsafe();
      former.openUnsafe();
    });

  const until = (holds: () => boolean): Effect.Effect<void> => Effect.suspend(() => (over || holds() ? Effect.void : Effect.andThen(changed.await, until(holds))));

  return {
    entered: (admits: () => boolean): Effect.Effect<Call | undefined, never, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.sync(() => {
          if (!admits()) return undefined;
          const call: Call = { sends: false };
          calls.add(call);
          return call;
        }),
        (call) => (call === undefined ? Effect.void : changing(() => calls.delete(call))),
      ),
    lent: (call: Call, { name, prepare, read, write, visits, presses }: PageExecutor, refused: SessionUnavailable): PageExecutor => ({
      name,
      prepare: (request) =>
        Effect.suspend(() => {
          if (late && !call.sends) return Effect.fail(refused);
          call.sends = true;
          return prepare(request);
        }),
      read,
      write: (request) => Effect.ensuring(write(request), changing(() => (call.sends = false))),
      visits,
      presses: <E>(visit: PressVisit, handOver: HandOver<E>) =>
        Effect.ensuring(
          presses<E | SessionUnavailable>(visit, <N extends NotSent>(submit: Submit<N>) =>
            Effect.suspend((): Effect.Effect<void, N | ReplyLost | E | SessionUnavailable> => {
              if (late) return Effect.fail(refused);
              call.sends = true;
              return handOver(submit);
            }),
          ),
          changing(() => (call.sends = false)),
        ),
    }),
    over: changing(() => (over = true)),
    left: (within: Duration.Duration) =>
      Effect.andThen(
        Effect.timeoutOption(until(() => calls.size === 0), within),
        Effect.andThen(Effect.sync(() => (late = true)), until(() => [...calls].every(({ sends }) => !sends))),
      ),
  };
};

export type RunningCalls = ReturnType<typeof runningCalls>;

export const departures = () => {
  const leaving = new Map<string, Latch.Latch>();
  return {
    has: (account: string) => leaving.has(account),
    begun: (account: string) => {
      const over = Latch.makeUnsafe();
      leaving.set(account, over);
      return Effect.sync(() => {
        leaving.delete(account);
        over.openUnsafe();
      });
    },
    over: (account: string, since: number) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const over = leaving.get(account);
        return over === undefined ? Effect.succeed(true) : Effect.map(Effect.timeoutOption(over.await, Duration.millis(Math.max(0, since + nextWithin - now))), Option.isSome);
      }),
  };
};
