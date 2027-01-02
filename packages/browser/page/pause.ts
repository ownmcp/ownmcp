import { Effect, Exit, PubSub, Schema, Scope, Semaphore } from "effect";
import { browserOf } from "../cdp.ts";
import type { BrowserFailure } from "../errors.ts";
import type { Generation } from "../supervisor.ts";

const Paused = Schema.Struct({ requestId: Schema.String, frameId: Schema.String, request: Schema.Struct({ url: Schema.String }) });

const isPaused = Schema.is(Paused);

const everyDocument = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] as const;

export interface PausedDocument {
  readonly frame: string;
  readonly url: string;
}

export type Judge = (paused: PausedDocument) => Effect.Effect<boolean>;

interface Pause {
  readonly lock: Semaphore.Semaphore;
  readonly judges: Set<Judge>;
  scope: Scope.Closeable | undefined;
}

const pauses = new WeakMap<WeakKey, Pause>();

const pauseOf = ({ connection }: Generation) => {
  const held = pauses.get(connection) ?? { lock: Semaphore.makeUnsafe(1), judges: new Set<Judge>(), scope: undefined };
  pauses.set(connection, held);
  return held;
};

export const judgedDocuments = (generation: Generation, judge: Judge): Effect.Effect<void, BrowserFailure, Scope.Scope> => {
  const held = pauseOf(generation);
  const { lock, judges } = held;
  const browser = browserOf(generation);

  const answered = ({ requestId, frameId, request: { url } }: typeof Paused.Type) =>
    Effect.flatMap(
      Effect.forEach([...judges], (asked) => asked({ frame: frameId, url }), { concurrency: "unbounded" }),
      (verdicts) => Effect.ignore(verdicts.every((leaves) => leaves) ? browser("Fetch.continueRequest", { requestId }) : browser("Fetch.failRequest", { requestId, errorReason: "Aborted" })),
    );

  const begins = Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.gen(function* () {
      const events = yield* generation.events;
      const listening = Effect.gen(function* () {
        const { method, params, sessionId } = yield* PubSub.take(events);
        if (sessionId === undefined && method === "Fetch.requestPaused" && isPaused(params)) yield* Effect.forkIn(answered(params), scope);
      });
      yield* Effect.forkIn(Effect.forever(listening), scope);
      yield* browser("Fetch.enable", { patterns: everyDocument });
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    held.scope = scope;
  });

  const ends = Effect.suspend(() => {
    const scope = held.scope;
    if (judges.size > 0 || scope === undefined) return Effect.void;
    held.scope = undefined;
    return Effect.andThen(Effect.ignore(browser("Fetch.disable", {})), Scope.close(scope, Exit.void));
  });

  return Effect.asVoid(
    Effect.acquireRelease(
      lock.withPermit(
        Effect.suspend(() => {
          judges.add(judge);
          return held.scope === undefined ? Effect.onError(begins, () => Effect.sync(() => judges.delete(judge))) : Effect.void;
        }),
      ),
      () => lock.withPermit(Effect.andThen(Effect.sync(() => judges.delete(judge)), ends)),
    ),
  );
};
