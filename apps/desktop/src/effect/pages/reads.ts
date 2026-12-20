import { catalog, type CatalogError } from "@ownmcp/contracts/errors";
import { Effect, Semaphore, Stream } from "effect";
import { rereads } from "$lib/current.ts";
import { enginePhases } from "$lib/shell.ts";

const turn = Semaphore.makeUnsafe(1);

export type Read<A> = { readonly answer: A; readonly at: number } | { readonly failure: string; readonly at: number };

export const inTurn = <A>(effect: Effect.Effect<A, CatalogError>): Effect.Effect<Read<A>> =>
  turn.withPermit(
    Effect.match(effect, {
      onFailure: (error): Read<A> => ({ failure: catalog[error._tag].summary, at: Date.now() }),
      onSuccess: (answer): Read<A> => ({ answer, at: Date.now() }),
    }),
  );

export const rereading = <A>(read: Effect.Effect<A, CatalogError>) => Stream.mapEffect(rereads(enginePhases), () => inTurn(read));

export const inTurnResult = <A>(effect: Effect.Effect<A, CatalogError>) => turn.withPermit(Effect.result(effect));
