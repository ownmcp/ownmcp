import type { CurrentTool } from "@ownmcp.dev/core/grant";
import { checkRecipe, type RecipeBytes } from "@ownmcp.dev/core/recipe-check";
import type { FileRefusal } from "@ownmcp.dev/format/directory";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Effect, Layer, Option, Result, Stream, SubscriptionRef } from "effect";
import { type Integration, type KnownIntegration, Recipes, toolsOf } from "./accounts.ts";
import { oneLine } from "./terminal.ts";

export type RecipeSource = Effect.Effect<ReadonlyArray<RecipeBytes>>;

export const noRecipes: RecipeSource = Effect.succeed([]);

const refusalLength = 500;

const refusalsNamed = 5;

export const refusalLine = ({ file, pointer, reason }: FileRefusal) => oneLine(`${file}${pointer === "" ? "" : ` ${pointer}`}: ${reason}`, refusalLength);

export const named = (refusals: ReadonlyArray<FileRefusal>) =>
  [...refusals.slice(0, refusalsNamed).map(refusalLine), ...(refusals.length > refusalsNamed ? [`and ${refusals.length - refusalsNamed} more`] : [])].join("; ");

const joined = (former: ReadonlyArray<CurrentTool>, tools: ReadonlyArray<CurrentTool>) => [...tools, ...former.filter(({ name }) => !tools.some((tool) => tool.name === name))];

export const makeRecipes = Effect.gen(function* () {
  const installed = new Map<string, Integration>();
  const known = new Map<string, KnownIntegration>();
  const withdrawn = new WeakSet<CompiledRecipe>();
  const sameIds = new WeakMap<CompiledRecipe, ReadonlyArray<string>>();
  const changed = yield* SubscriptionRef.make(0);
  const heldBy = (integration: string) => Option.fromUndefinedOr(installed.get(integration));
  const remember = (integration: string, { name, tools }: KnownIntegration) => void known.set(integration, { name, tools: joined(known.get(integration)?.tools ?? [], tools) });
  return Recipes.of({
    ids: () => [...installed.keys()],
    of: (integration) => Option.map(heldBy(integration), ({ recipe }) => recipe),
    logoOf: (integration) => Option.map(heldBy(integration), ({ logo }) => logo),
    known: (integration) => Option.fromUndefinedOr(known.get(integration)),
    sameIdOf: (recipe) => sameIds.get(recipe) ?? [],
    isWithdrawn: (recipe) => withdrawn.has(recipe),
    isOff: () => false,
    hasPublic: (integration) => !Option.exists(heldBy(integration), ({ recipe }) => recipe.isPrivate === true),
    missing: () => ({ _tag: "RecipeRemoved" }),
    remember,
    install: (integration, next) => {
      withdrawn.delete(next.recipe);
      installed.set(integration, next);
      sameIds.set(next.recipe, next.sameId ?? []);
      remember(integration, { name: next.recipe.document.name, tools: toolsOf(integration, next.recipe) });
    },
    withdraw: (recipes) => {
      for (const recipe of recipes) withdrawn.add(recipe);
      for (const [integration, { recipe }] of installed) if (recipes.includes(recipe)) installed.delete(integration);
    },
    announced: SubscriptionRef.update(changed, (count) => count + 1),
    changes: Stream.map(SubscriptionRef.changes(changed), () => undefined),
  });
});

export const layerRecipes = (source: RecipeSource) =>
  Layer.effect(Recipes)(
    Effect.gen(function* () {
      const recipes = yield* makeRecipes;
      for (const bytes of yield* source) {
        const checked = checkRecipe(bytes);
        if (Result.isFailure(checked)) yield* Effect.logWarning(`A recipe is refused, so its tools stay off. ${named(checked.failure)}`);
        else if (Option.isSome(recipes.of(checked.success.document.id))) yield* Effect.logWarning(`A second recipe of ${checked.success.document.id} is refused.`);
        else recipes.install(checked.success.document.id, { recipe: checked.success, logo: new TextDecoder().decode(bytes.logo) });
      }
      return recipes;
    }),
  );
