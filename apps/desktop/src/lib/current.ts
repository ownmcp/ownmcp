import { catalog, type CatalogError } from "@ownmcp/contracts/errors";
import { Clock, Effect, Semaphore, Stream } from "effect";
import type { Reading } from "./setting.ts";

export const inOrder = <A>(apply: (reading: Reading<A>) => void) => {
  const turn = Semaphore.makeUnsafe(1);
  return (effect: Effect.Effect<A, CatalogError>) =>
    turn.withPermit(
      Effect.match(effect, {
        onFailure: (error) => apply({ failure: catalog[error._tag].summary }),
        onSuccess: (answer) => apply({ answer }),
      }),
    );
};

const openedOrRunning = (phases: Stream.Stream<string>) => Stream.filter(Stream.map(phases, (phase, index) => index === 0 || phase === "running"), (due) => due);

const settling = 1000;

export const rereads = (phases: Stream.Stream<string>, focus: Stream.Stream<unknown> = Stream.fromEventListener(window, "focus")) =>
  Stream.mergeAll([Stream.as(openedOrRunning(phases), "read" as const), Stream.as(focus, "focus" as const), Stream.as(Stream.drop(Stream.tick("60 seconds"), 1), "read" as const)], { concurrency: "unbounded" }).pipe(
    Stream.mapAccumEffect(
      () => Number.NEGATIVE_INFINITY,
      (last, cause) => Effect.map(Clock.currentTimeMillis, (now): readonly [number, ReadonlyArray<void>] => (cause === "focus" && now - last < settling ? [last, []] : [now, [undefined]])),
    ),
  );
