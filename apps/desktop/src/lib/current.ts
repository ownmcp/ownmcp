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

export const rereads = (phases: Stream.Stream<string>) =>
  Stream.mergeAll([Stream.filter(phases, (phase) => phase === "running"), Stream.fromEventListener(window, "focus"), Stream.tick("60 seconds")], { concurrency: "unbounded" });
