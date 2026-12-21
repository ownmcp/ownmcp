import { catalog, type CatalogError } from "@ownmcp/contracts/errors";
import { Effect, Semaphore, Stream } from "effect";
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

export const rereads = (phases: Stream.Stream<string>) =>
  Stream.mergeAll([openedOrRunning(phases), Stream.fromEventListener(window, "focus"), Stream.drop(Stream.tick("60 seconds"), 1)], { concurrency: "unbounded" });
