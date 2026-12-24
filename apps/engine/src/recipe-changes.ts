import type { CompiledRecipe } from "@ownmcp/format/document";
import { Context, Effect, Layer, Option, type Scope } from "effect";
import { AccountRegistry, type Integration, Recipes } from "./accounts.ts";
import { sharesChrome } from "./chrome-parts.ts";
import { Connects } from "./connect.ts";
import { AccountLease } from "./dispatch.ts";

export class RecipeChanges extends Context.Service<
  RecipeChanges,
  {
    readonly replace: <E, R>(integration: string, decide: Effect.Effect<Option.Option<Integration>, E, R>) => Effect.Effect<void, E, R>;
    readonly withdraw: (recipes: ReadonlyArray<CompiledRecipe>) => Effect.Effect<void>;
  }
>()("ownmcp/engine/RecipeChanges") {}

export type RecipeFollower = (changes: RecipeChanges["Service"]) => Effect.Effect<void, never, Scope.Scope>;

export const layerRecipeChanges = (follow: RecipeFollower) =>
  Layer.effect(RecipeChanges)(
    Effect.gen(function* () {
      const recipes = yield* Recipes;
      const leases = yield* AccountLease;
      const connects = yield* Connects;
      const registry = yield* AccountRegistry;
      const accountsOf = (integrations: ReadonlyArray<string>) =>
        Effect.map(Effect.orElseSucceed(registry.known, () => []), (rows) => rows.flatMap((row) => (integrations.includes(row.integration) ? [row.account] : [])));
      const installed = (next: Integration) =>
        Effect.gen(function* () {
          const { id } = next.recipe.document;
          const kept = Option.exists(recipes.of(id), (former) => sharesChrome(former, next.recipe));
          yield* leases.renew(kept ? [] : yield* accountsOf([id]), () => recipes.install(next));
          yield* recipes.announced;
        });
      const changes: RecipeChanges["Service"] = {
        replace: (integration, decide) => connects.between(integration, Effect.flatMap(decide, Option.match({ onNone: () => Effect.void, onSome: (next) => Effect.uninterruptible(installed(next)) }))),
        withdraw: (withdrawn) =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              const integrations = [...new Set(withdrawn.map(({ document }) => document.id))];
              yield* Effect.sync(() => recipes.withdraw(withdrawn));
              yield* leases.renew(yield* accountsOf(integrations.filter((integration) => Option.isNone(recipes.of(integration)))));
              yield* recipes.announced;
              yield* connects.removed;
            }),
          ),
      };
      yield* Effect.forkScoped(follow(changes));
      return changes;
    }),
  );
