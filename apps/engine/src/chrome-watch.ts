import type { Generation } from "@ownmcp/browser/supervisor";
import { ceilings } from "@ownmcp/core/dispatcher";
import type { SessionRequest } from "@ownmcp/core/executor";
import { Clock, Deferred, Duration, Effect, Exit, Option, type Scope } from "effect";

export const askEvery = Duration.seconds(5);

const rounds = 12;

const silentAfter = 45_000;

const lateWithin = Duration.seconds(1);

const named = { network: "main or network process", page: "page" } as const;

type Ends = { readonly [place in keyof typeof named]: Effect.Effect<void> };

type Options = { readonly scope: Scope.Scope; readonly every: Duration.Duration; readonly ends: Ends };

const answered = (chrome: Generation, method: string, params: object, sessionId: string) =>
  Effect.catch(Effect.asVoid(chrome.call(method, params, sessionId, Duration.infinity)), (failure) => (failure._tag === "Refused" ? Effect.void : Effect.never));

const networkAnswered = (chrome: Generation, sessionId: string) => answered(chrome, "Network.getCookies", { urls: ["https://ownmcp.invalid/"] }, sessionId);

const pageAnswered = (chrome: Generation, sessionId: string) => answered(chrome, "Runtime.evaluate", { expression: "1" }, sessionId);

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
    start,
    heard: (sessionId: string): Generation => ({ ...chrome, call: (...asked) => Effect.tapError(chrome.call(...asked), ({ _tag }) => (_tag === "NoAnswer" ? start(sessionId) : Effect.void)) }),
    called: <A, E, R>(sessionId: string, work: Effect.Effect<A, E, R>) =>
      Effect.flatMap(Clock.currentTimeMillis, (begun) =>
        Effect.onExit(work, (exit) => (Exit.isSuccess(exit) ? Effect.void : Effect.flatMap(Clock.currentTimeMillis, (now) => (now - begun < silentAfter ? Effect.void : start(sessionId))))),
      ),
    written: <A, E, R>(sessionId: string, { notAfter }: Pick<SessionRequest, "notAfter">, work: Effect.Effect<A, E, R>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const begun = yield* Clock.currentTimeMillis;
          const until = notAfter ?? begun + ceilings.timeMs;
          const answer = yield* Deferred.make<void>();
          const asked = Effect.andThen(networkAnswered(chrome, sessionId), Deferred.succeed(answer, undefined));
          yield* Effect.forkScoped(Effect.delay(asked, Duration.millis(Math.max(0, until - ceilings.timeMs + silentAfter - begun))));
          const silent = Effect.gen(function* () {
            if ((yield* Clock.currentTimeMillis) < until || Option.isSome(yield* Effect.timeoutOption(Deferred.await(answer), lateWithin))) return;
            yield* Effect.logWarning(`a Chrome stands still: ${named.network} silent at the limit of a write, ${ceilings.timeMs} ms`);
            yield* ends.network;
          });
          return yield* Effect.onExit(work, (exit) => (Exit.isSuccess(exit) ? Effect.void : silent));
        }),
      ),
  };
};

export type ChromeWatch = ReturnType<typeof chromeWatch>;
