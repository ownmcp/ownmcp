import { type CompiledTools, compileRecipe } from "@ownmcp.dev/core/recipe";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Context, Effect, Option, Result } from "effect";
import type { AccountSource, Recipes } from "./accounts.ts";

export type Offer = { readonly integration: string; readonly recipe: CompiledRecipe; readonly tools: Result.Result<CompiledTools, string> };

export class Offered extends Context.Service<Offered, { readonly current: Effect.Effect<ReadonlyArray<Offer>>; readonly holderOf: (tool: string) => string | undefined; readonly isUsable: (integration: string, recipe: CompiledRecipe) => boolean; readonly compiles: (recipe: CompiledRecipe) => boolean }>()("ownmcp/engine/Offered") {}

export const makeOffered = (source: AccountSource["Service"], recipes: Recipes["Service"]): Offered["Service"] => {
  const holders = new Map<string, string>();
  const known = new WeakMap<CompiledRecipe, ReturnType<typeof compileRecipe>>();
  const compiledOf = (recipe: CompiledRecipe) => {
    const compiled = known.get(recipe) ?? compileRecipe(recipe, { account: "", device: source.device, generation: 0, subject: undefined });
    known.set(recipe, compiled);
    return compiled;
  };
  const checked = (integration: string, recipe: CompiledRecipe): Offer => {
    const compiled = compiledOf(recipe);
    if (Result.isFailure(compiled)) return { integration, recipe, tools: Result.fail(`does not compile: ${compiled.failure._tag}`) };
    const taken = Object.keys(recipe.document.tools).find((name) => (holders.get(name) ?? integration) !== integration);
    if (taken !== undefined) return { integration, recipe, tools: Result.fail(`uses the tool name ${taken} of ${holders.get(taken)}`) };
    return { integration, recipe, tools: Result.succeed(compiled.success) };
  };
  const offerOf = (integration: string, recipe: CompiledRecipe): Offer => {
    const offer = checked(integration, recipe);
    if (Result.isSuccess(offer.tools)) for (const name of Object.keys(recipe.document.tools)) holders.set(name, integration);
    return offer;
  };
  return {
    current: Effect.map(source.current, (enrolled) =>
      [...new Set(enrolled.map(({ integration }) => integration))].flatMap((integration) => Option.toArray(Option.map(recipes.of(integration), (recipe) => offerOf(integration, recipe)))),
    ),
    holderOf: (tool) => holders.get(tool),
    isUsable: (integration, recipe) => Result.isSuccess(checked(integration, recipe).tools),
    compiles: (recipe) => Result.isSuccess(compiledOf(recipe)),
  };
};
