import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect, Stream } from "effect";

export type Answer = { readonly autostart: boolean; readonly version: string };

export type Reading<A = Answer> = { readonly answer: A } | { readonly failure: CatalogError };

export const readings = <A = Answer>(phases: Stream.Stream<string>, read: Effect.Effect<A, CatalogError>): Stream.Stream<Reading<A>> =>
  phases.pipe(
    Stream.filter((phase) => phase === "running"),
    Stream.mapEffect(() =>
      Effect.match(read, {
        onFailure: (failure): Reading<A> => ({ failure }),
        onSuccess: (answer): Reading<A> => ({ answer }),
      }),
    ),
  );
