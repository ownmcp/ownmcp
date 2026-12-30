import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect, Semaphore, Stream } from "effect";
import { minute, rereadsEvery, waitingText } from "$lib/current.ts";
import { failureText, type Place } from "../catalog.ts";
import { stoppedText } from "./lines.ts";

const turn = Semaphore.makeUnsafe(1);

export type Read<A> = { readonly answer: A; readonly at: number } | { readonly failure: string; readonly at: number };

export type Reread<A> = Read<A> | { readonly failure: null; readonly at: number };

const told = <A>(effect: Effect.Effect<A, CatalogError>, place: Place): Effect.Effect<Read<A>> =>
  Effect.match(effect, {
    onFailure: (error): Read<A> => ({ failure: failureText(error, place), at: Date.now() }),
    onSuccess: (answer): Read<A> => ({ answer, at: Date.now() }),
  });

export const inTurn = <A>(effect: Effect.Effect<A, CatalogError>, place: Place): Effect.Effect<Read<A>> => turn.withPermit(told(effect, place));

const repeating = <A>(read: Effect.Effect<Read<A>>, interval: number) =>
  Stream.mapEffect(rereadsEvery(interval), (phase): Effect.Effect<Reread<A>> => {
    if (waitingText(phase) !== null) return Effect.sync(() => ({ failure: null, at: Date.now() }));
    return phase === "stopped" ? Effect.sync(() => ({ failure: stoppedText, at: Date.now() })) : read;
  });

export const rereading = <A>(read: Effect.Effect<A, CatalogError>, place: Place, interval = minute) => repeating(inTurn(read, place), interval);

export const rereadingAside = <A>(read: Effect.Effect<A, CatalogError>, place: Place, interval = minute) => repeating(told(read, place), interval);

export const takingTurn = <A, E, R>(effect: Effect.Effect<A, E, R>) => turn.withPermit(effect);

export const inTurnResult = <A>(effect: Effect.Effect<A, CatalogError>) => takingTurn(Effect.result(effect));
