import type { Generation } from "@ownmcp.dev/browser/supervisor";
import { ceilings } from "@ownmcp.dev/core/dispatcher";
import type { SessionRequest } from "@ownmcp.dev/core/executor";
import { Clock, Deferred, Duration, Effect, Exit, Option, type Scope } from "effect";

export const askEvery = Duration.seconds(5);

const rounds = 12;

const silentAfter = 45_000;

const lateWithin = 1_000;

const answerWithin = 5_000;

const goneWithin = Duration.seconds(20);

const named = { network: "main or network process", page: "page" } as const;

type Ends = { readonly [place in keyof typeof named]: Effect.Effect<void> };

type Options = { readonly scope: Scope.Scope; readonly every: Duration.Duration; readonly ends: Ends };

const answered = (chrome: Generation, method: string, params: object, sessionId: string) =>
  Effect.catch(Effect.asVoid(chrome.call(method, params, sessionId, Duration.infinity)), (failure) => (failure._tag === "Refused" ? Effect.void : Effect.never));

const networkAnswered = (chrome: Generation, sessionId: string) => answered(chrome, "Network.getCookies", { urls: ["https://ownmcp.invalid/"] }, sessionId);

const pageAnswered = (chrome: Generation, sessionId: string) => answered(chrome, "Runtime.evaluate", { expression: "1" }, sessionId);

const gone = (stopped: Effect.Effect<unknown>) => Effect.asVoid(Effect.timeoutOption(stopped, goneWithin));

const silentPlace = (chrome: Generation, sessionId: string, every: Duration.Duration) =>
  Effect.scoped(
    Effect.gen(function* () {
      const questions = [
        { place: "network", asked: networkAnswered(chrome, sessionId), answer: yield* Deferred.make<void>() },
        { place: "page", asked: pageAnswered(chrome, sessionId), answer: yield* Deferred.make<void>() },
      ] as const;
      const all = Effect.forEach(questions, ({ answer }) => Deferred.await(answer), { discard: true });
      for (let round = 0; round < rounds; round += 1) {
        for (const { asked, answer } of questions) if (!(yield* Deferred.isDone(answer))) yield* Effect.forkScoped(Effect.andThen(asked, Deferred.succeed(answer, undefined)));
        if (Option.isSome(yield* Effect.timeoutOption(all, every))) return undefined;
      }
      for (const { place, answer } of questions) if (!(yield* Deferred.isDone(answer))) return place;
      return undefined;
    }),
  );

export const chromeWatch = (chrome: Generation, { scope, every, ends }: Options) => {
  let runs = false;

  const ended = (place: keyof Ends) => Effect.andThen(Effect.logWarning(`a Chrome stands still: ${named[place]} silent for ${rounds} questions`), ends[place]);

  const watching = (sessionId: string) =>
    Effect.flatMap(Effect.raceFirst(silentPlace(chrome, sessionId, every), Effect.as(chrome.ended, undefined)), (place) => (place === undefined ? Effect.void : ended(place)));

  const start = (sessionId: string) =>
    Effect.uninterruptible(
      Effect.suspend(() => {
        if (runs) return Effect.void;
        runs = true;
        return Effect.asVoid(Effect.forkIn(Effect.ensuring(Effect.interruptible(watching(sessionId)), Effect.sync(() => (runs = false))), scope));
      }),
    );

  return {
    heard: (sessionId: string): Generation => ({ ...chrome, call: (...asked) => Effect.tapError(chrome.call(...asked), ({ _tag }) => (_tag === "NoAnswer" ? start(sessionId) : Effect.void)) }),
    called: <A, E, R>(sessionId: string, work: Effect.Effect<A, E, R>) =>
      Effect.flatMap(Clock.currentTimeMillis, (begun) =>
        Effect.onExit(work, (exit) => (Exit.isSuccess(exit) ? Effect.void : Effect.flatMap(Clock.currentTimeMillis, (now) => (Exit.hasInterrupts(exit) || now - begun >= silentAfter ? start(sessionId) : Effect.void)))),
      ),
    written: <A, E, R>(sessionId: string, { notAfter }: Pick<SessionRequest, "notAfter">, work: Effect.Effect<A, E, R>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const begun = yield* Clock.currentTimeMillis;
          const until = notAfter ?? begun + ceilings.timeMs;
          const answer = yield* Deferred.make<void>();
          let askedAt: number | undefined;
          const question = Effect.flatMap(Clock.currentTimeMillis, (now) => {
            askedAt = now;
            return Effect.andThen(networkAnswered(chrome, sessionId), Deferred.succeed(answer, undefined));
          });
          yield* Effect.forkScoped(Effect.delay(question, Duration.millis(Math.max(0, until - ceilings.timeMs + silentAfter - begun))));
          const silent = Effect.gen(function* () {
            if (scope.state._tag === "Closed" || Option.isSome(yield* Effect.timeoutOption(chrome.ended, Duration.zero))) return yield* gone(chrome.stopped);
            const now = yield* Clock.currentTimeMillis;
            if (askedAt === undefined && now < until) return;
            const left = answerWithin - (now - (askedAt ?? now));
            if (askedAt === undefined) yield* Effect.forkScoped(question);
            const heard = Effect.raceFirst(Effect.as(Deferred.await(answer), true), Effect.as(chrome.ended, false));
            const answers = yield* Effect.timeoutOption(heard, Duration.millis(Math.min(answerWithin, Math.max(lateWithin, left))));
            if (Option.isSome(answers)) return yield* answers.value ? Effect.void : gone(chrome.stopped);
            yield* Effect.logWarning(`a Chrome stands still: ${named.network} silent at the end of a write`);
            yield* gone(ends.network);
          });
          return yield* Effect.onExit(work, (exit) => (Exit.isSuccess(exit) ? Effect.void : silent));
        }),
      ),
  };
};

export type ChromeWatch = ReturnType<typeof chromeWatch>;
