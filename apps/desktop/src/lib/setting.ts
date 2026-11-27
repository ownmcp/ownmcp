import { catalog, type CatalogError } from "@ownmcp/contracts/errors";
import { Effect, Stream } from "effect";

export type Answer = { readonly autostart: boolean; readonly version: string };

export type Reading = { readonly answer: Answer } | { readonly failure: string };

export const readings = (phases: Stream.Stream<string>, read: Effect.Effect<Answer, CatalogError>): Stream.Stream<Reading> =>
  phases.pipe(
    Stream.filter((phase) => phase === "running"),
    Stream.mapEffect(() =>
      Effect.match(read, {
        onFailure: (error): Reading => ({ failure: catalog[error._tag].summary }),
        onSuccess: (answer): Reading => ({ answer }),
      }),
    ),
  );
