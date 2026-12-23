import { type CompiledTools, compileRecipe } from "@ownmcp/core/recipe";
import type { CompiledRecipe } from "@ownmcp/format/document";
import { Context, Effect, Option, Result } from "effect";
import type { AccountSource, Recipes } from "./accounts.ts";

export type Offer = { readonly integration: string; readonly recipe: CompiledRecipe; readonly tools: Result.Result<CompiledTools, string> };

export class Offered extends Context.Service<Offered, { readonly current: Effect.Effect<ReadonlyArray<Offer>>; readonly holderOf: (tool: string) => string | undefined }>()("ownmcp/engine/Offered") {}

export const makeOffered = (source: AccountSource["Service"], recipes: Recipes["Service"]): Offered["Service"] => {
  const holders = new Map<string, string>();
  const known = new WeakMap<CompiledRecipe, ReturnType<typeof compileRecipe>>();
  const compiledOf = (recipe: CompiledRecipe) => {
    const compiled = known.get(recipe) ?? compileRecipe(recipe, { account: "", device: source.device, generation: 0, subject: undefined });
    known.set(recipe, compiled);
    return compiled;
  };
  const offerOf = (integration: string, recipe: CompiledRecipe): Offer => {
    const compiled = compiledOf(recipe);
    if (Result.isFailure(compiled)) return { integration, recipe, tools: Result.fail(`does not compile: ${compiled.failure._tag}`) };
    const names = Object.keys(recipe.document.tools);
    const taken = names.find((name) => (holders.get(name) ?? integration) !== integration);
    if (taken !== undefined) return { integration, recipe, tools: Result.fail(`uses the tool name ${taken} of ${holders.get(taken)}`) };
    for (const name of names) holders.set(name, integration);
    return { integration, recipe, tools: Result.succeed(compiled.success) };
  };
  return {
    current: Effect.map(source.current, (enrolled) =>
      [...new Set(enrolled.map(({ integration }) => integration))].flatMap((integration) => Option.toArray(Option.map(recipes.of(integration), (recipe) => offerOf(integration, recipe)))),
    ),
    holderOf: (tool) => holders.get(tool),
  };
};
