import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Clock, Effect, Option } from "effect";
import type { RecipeChanges, RecipeFollower } from "../src/recipe-changes.ts";
import { siteRecipeWith } from "./edited-recipe.ts";
import { fixtureLogo, fixtureRecipe, integration } from "./platform-engine.ts";

export const changesOf = (clock?: Clock.Clock) => {
  const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(clock === undefined ? work : Effect.provideService(work, Clock.Clock, clock));
  const captured = Promise.withResolvers<RecipeChanges["Service"]>();
  const follow: RecipeFollower = (changes) => Effect.sync(() => captured.resolve(changes));
  const replace = async (recipe: CompiledRecipe, before: Effect.Effect<void> = Effect.void) =>
    run((await captured.promise).replace(integration, Effect.as(before, Option.some({ recipe, logo: fixtureLogo }))));
  const withdraw = async (...recipes: ReadonlyArray<CompiledRecipe>) => run((await captured.promise).withdraw(recipes));
  const stopBridge = async (id: string) => run((await captured.promise).withdraw([], [id]));
  return { follow, replace, withdraw, stopBridge };
};

const { document } = fixtureRecipe;

export const renamed = (part: "class" | "route", from: string, to: string) => {
  const parts = part === "class" ? "classes" : "routes";
  const operations = Object.entries(document.operations).filter(([, operation]) => operation[part] === from);
  return siteRecipeWith({
    [`limits.${parts}`]: Object.fromEntries(Object.entries(document.limits[parts]).map(([name, limit]) => [name === from ? to : name, limit])),
    ...Object.fromEntries(operations.map(([name]) => [`operations.${name}.${part}`, to])),
  });
};

export const withTool = (name: string, description = "Reads the account.") => siteRecipeWith({ [`tools.${name}`]: { ...document.tools["whoami"], description } });

export const described = (description: string) => siteRecipeWith({ "tools.get_conversation.description": description });
