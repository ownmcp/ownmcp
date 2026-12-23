import { Context, Effect, Layer, type Scope } from "effect";
import type { Enrolled } from "./accounts.ts";

export type Candidate = Pick<Enrolled, "account" | "integration" | "bindings"> & { readonly folder: string };

export class Candidates extends Context.Service<
  Candidates,
  { readonly current: Effect.Effect<ReadonlyArray<Candidate>>; readonly hold: (candidate: Candidate) => Effect.Effect<void, never, Scope.Scope> }
>()("ownmcp/engine/Candidates") {}

export const layerCandidates = Layer.sync(Candidates)(() => {
  const held = new Set<Candidate>();
  return {
    current: Effect.sync(() => [...held]),
    hold: ({ account, integration, bindings, folder }) =>
      Effect.asVoid(
        Effect.acquireRelease(
          Effect.sync(() => {
            const candidate: Candidate = { account, integration, bindings, folder };
            held.add(candidate);
            return candidate;
          }),
          (candidate) => Effect.sync(() => held.delete(candidate)),
        ),
      ),
  };
});
