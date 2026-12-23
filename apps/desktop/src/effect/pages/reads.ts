import type { CatalogError } from "@ownmcp/contracts/errors";
import { Effect, Result, Semaphore, Stream } from "effect";
import { rereads, waitingText } from "$lib/current.ts";
import { enginePhases } from "$lib/shell.ts";
import { failureText, type Place } from "../catalog.ts";

const turn = Semaphore.makeUnsafe(1);

export type Read<A> = { readonly answer: A; readonly at: number } | { readonly failure: string; readonly at: number };

export type Reread<A> = Read<A> | { readonly failure: null; readonly at: number };

export const inTurn = <A>(effect: Effect.Effect<A, CatalogError>, place: Place): Effect.Effect<Read<A>> =>
  turn.withPermit(
    Effect.match(effect, {
      onFailure: (error): Read<A> => ({ failure: failureText(error, place), at: Date.now() }),
      onSuccess: (answer): Read<A> => ({ answer, at: Date.now() }),
    }),
  );

export const rereading = <A>(read: Effect.Effect<A, CatalogError>, place: Place) =>
  Stream.mapEffect(rereads(enginePhases), (phase): Effect.Effect<Reread<A>> => (waitingText(phase) === null ? inTurn(read, place) : Effect.sync(() => ({ failure: null, at: Date.now() }))));

export const takingTurn = <A, E, R>(effect: Effect.Effect<A, E, R>) => turn.withPermit(effect);

export const inTurnResult = <A>(effect: Effect.Effect<A, CatalogError>) => takingTurn(Effect.result(effect));

export const rereadingResult = <A>(read: Effect.Effect<A, CatalogError>) =>
  Stream.mapEffect(rereads(enginePhases), (phase): Effect.Effect<Result.Result<A, CatalogError | null>> => (waitingText(phase) === null ? inTurnResult(read) : Effect.succeed(Result.fail(null))));
