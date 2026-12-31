import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Schedule, type Scope } from "effect";
import { AccountRegistry, type Integration, Recipes } from "./accounts.ts";
import { sharesChrome } from "./chrome-parts.ts";
import { Connects } from "./connect.ts";
import { AccountLease } from "./dispatch.ts";
import { EventAuthority } from "./events/authority.ts";
import type { DeviceStores, FenceStore } from "./platform.ts";

export class RecipeChanges extends Context.Service<
  RecipeChanges,
  {
    readonly replace: <E, R>(integration: string, decide: Effect.Effect<Option.Option<Integration>, E, R>) => Effect.Effect<void, E | CatalogError, R>;
    readonly withdraw: (recipes: ReadonlyArray<CompiledRecipe>, bridges?: ReadonlyArray<string>) => Effect.Effect<void>;
  }
>()("ownmcp/engine/RecipeChanges") {}

const readEvery = Schedule.spaced(Duration.seconds(5));

const toolsOf = (integrations: ReadonlyArray<string>) => integrations.map((integration) => ({ _tag: "ToolsChanged", integration }) as const);

export type RecipeFollower = (changes: RecipeChanges["Service"]) => Effect.Effect<void, never, Scope.Scope | DeviceStores | FenceStore | Recipes>;

export const layerRecipeChanges = (follow: RecipeFollower) =>
  Layer.effect(RecipeChanges)(
    Effect.gen(function* () {
      const recipes = yield* Recipes;
      const leases = yield* AccountLease;
      const connects = yield* Connects;
      const registry = yield* AccountRegistry;
      const authority = yield* EventAuthority;
      const withdrawnAt = new WeakMap<CompiledRecipe, number>();
      const scope = yield* Effect.scope;
      let turn = 0;
      const accountsOf = (integrations: ReadonlyArray<string>) => Effect.map(registry.known, (rows) => rows.flatMap((row) => (integrations.includes(row.integration) ? [row.account] : [])));
      const renewed = (integration: string, accounts: ReadonlyArray<string>, commit: () => void) =>
        Effect.gen(function* () {
          const committed = Deferred.makeUnsafe<void>();
          const renewing = leases.renew(accounts, () => {
            commit();
            Deferred.doneUnsafe(committed, Exit.void);
          });
          const started = Effect.tap(Effect.forkChild(renewing, { startImmediately: true }), (fiber) => (Deferred.isDoneUnsafe(committed) ? Effect.void : Effect.raceFirst(Deferred.await(committed), Fiber.await(fiber))));
          yield* Fiber.join(yield* authority.change<Fiber.Fiber<void>, never>("every", () => toolsOf([integration]))(started));
        });
      const installed = (integration: string, next: Integration, begun: number) =>
        Effect.gen(function* () {
          const kept = Option.exists(recipes.of(integration), (former) => sharesChrome(former, next.recipe));
          yield* renewed(integration, kept ? [] : yield* accountsOf([integration]), () => {
            if ((withdrawnAt.get(next.recipe) ?? 0) < begun) recipes.install(integration, next);
          });
          yield* recipes.announced;
        });
      const changes: RecipeChanges["Service"] = {
        replace: (integration, decide) =>
          connects.between(
            integration,
            Effect.suspend(() => {
              const begun = ++turn;
              return Effect.flatMap(decide, Option.match({ onNone: () => Effect.void, onSome: (next) => Effect.uninterruptible(installed(integration, next, begun)) }));
            }),
          ),
        withdraw: (withdrawn, bridges = []) =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              const integrations = yield* authority.change<ReadonlyArray<string>, never>("every", (exit) => (Exit.isSuccess(exit) ? toolsOf(exit.value) : []))(
                Effect.sync(() => {
                  const integrations = recipes.ids().filter((integration) => Option.exists(recipes.of(integration), (recipe) => withdrawn.includes(recipe)));
                  turn += 1;
                  for (const recipe of withdrawn) withdrawnAt.set(recipe, turn);
                  recipes.withdraw(withdrawn);
                  return integrations;
                }),
              );
              const accounts = accountsOf([...integrations, ...bridges]);
              yield* Effect.matchEffect(accounts, { onFailure: () => Effect.forkIn(Effect.flatMap(Effect.retry(accounts, readEvery), (read) => leases.renew(read)), scope), onSuccess: (read) => leases.renew(read) });
              yield* recipes.announced;
              yield* connects.removed;
            }),
          ),
      };
      yield* Effect.forkScoped(follow(changes));
      return changes;
    }),
  );
