import { Cause, Deferred, Effect, Option, Queue, type Scope, Semaphore, Stream } from "effect";
import type { CallFailure } from "./calls.ts";
import { limits } from "./limits.ts";
import type { FlowFrame } from "./wire.ts";

type Taking = Queue.Queue<Uint8Array, CallFailure | Cause.Done>;

const piecesOf = (chunk: Uint8Array) => Array.from({ length: Math.ceil(chunk.length / limits.pieceBytes) }, (_, index) => chunk.subarray(index * limits.pieceBytes, (index + 1) * limits.pieceBytes));

export const makeFlow = (send: (frame: FlowFrame) => void, turn: Effect.Effect<void> = Effect.void) => {
  const giving = new Map<number, { readonly window: Semaphore.Semaphore; readonly closed: Deferred.Deferred<void> }>();
  const taking = new Map<number, Taking>();

  const give = (stream: number, content: Stream.Stream<Uint8Array, CallFailure>, broken: CallFailure): Effect.Effect<void> =>
    Effect.suspend(() => {
      const [window, closed] = [Semaphore.makeUnsafe(limits.piecesAtOnce), Deferred.makeUnsafe<void>()];
      giving.set(stream, { window, closed });
      const piece = (bytes: Uint8Array) => window.take(1).pipe(Effect.andThen(turn), Effect.andThen(Effect.sync(() => send({ _tag: "Part", stream, bytes }))));
      const given = Effect.matchCause(Stream.runForEach(content, (chunk) => Effect.forEach(piecesOf(chunk), piece, { discard: true })), {
        onSuccess: () => send({ _tag: "Over", stream }),
        onFailure: (cause) => send({ _tag: "Over", stream, failure: Option.getOrElse(Cause.findErrorOption(cause), () => broken) }),
      });
      return Effect.ensuring(Effect.raceFirst(given, Deferred.await(closed)), Effect.sync(() => void giving.delete(stream)));
    });

  const take = (stream: number): Effect.Effect<Stream.Stream<Uint8Array, CallFailure>, never, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const queue: Taking = Effect.runSync(Queue.unbounded<Uint8Array, CallFailure | Cause.Done>());
        taking.set(stream, queue);
        return Stream.fromEffectRepeat(Effect.tap(Queue.take(queue), () => Effect.sync(() => send({ _tag: "Took", stream }))));
      }),
      () =>
        Effect.sync(() => {
          if (taking.delete(stream)) send({ _tag: "Close", stream });
        }),
    );

  const finished = (stream: number, failure: CallFailure | undefined) => {
    const queue = taking.get(stream);
    taking.delete(stream);
    if (queue === undefined) return;
    if (failure === undefined) Queue.endUnsafe(queue);
    else Queue.failCauseUnsafe(queue, Cause.fail(failure));
  };

  return {
    give,
    take,
    receive: (frame: FlowFrame): Effect.Effect<void> => {
      switch (frame._tag) {
        case "Part":
          return Effect.sync(() => {
            const queue = taking.get(frame.stream);
            if (queue !== undefined) Queue.offerUnsafe(queue, frame.bytes);
          });
        case "Over":
          return Effect.sync(() => finished(frame.stream, frame.failure));
        case "Took":
          return Effect.suspend(() => Effect.asVoid(giving.get(frame.stream)?.window.release(1) ?? Effect.void));
        case "Close":
          return Effect.suspend(() => {
            const given = giving.get(frame.stream);
            return given === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(given.closed, undefined));
          });
      }
    },
    lose: (failure: CallFailure) => {
      for (const stream of taking.keys()) finished(stream, failure);
    },
  };
};
