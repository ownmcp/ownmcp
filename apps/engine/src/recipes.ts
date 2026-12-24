import { checkRecipe, type RecipeBytes } from "@ownmcp/core/recipe-check";
import type { FileRefusal } from "@ownmcp/format/directory";
import type { CompiledRecipe } from "@ownmcp/format/document";
import { Effect, Layer, Option, Result } from "effect";
import { Recipes } from "./accounts.ts";
import { oneLine } from "./terminal.ts";

export type RecipeSource = Effect.Effect<ReadonlyArray<RecipeBytes>>;

export const noRecipes: RecipeSource = Effect.succeed([]);

const refusalLength = 500;

const refusalsNamed = 5;

export const refusalLine = ({ file, pointer, reason }: FileRefusal) => oneLine(`${file}${pointer === "" ? "" : ` ${pointer}`}: ${reason}`, refusalLength);

const named = (refusals: ReadonlyArray<FileRefusal>) =>
  [...refusals.slice(0, refusalsNamed).map(refusalLine), ...(refusals.length > refusalsNamed ? [`and ${refusals.length - refusalsNamed} more`] : [])].join("; ");

export const layerRecipes = (source: RecipeSource) =>
  Layer.effect(Recipes)(
    Effect.gen(function* () {
      const held = new Map<string, { readonly recipe: CompiledRecipe; readonly logo: string }>();
      for (const bytes of yield* source) {
        const checked = checkRecipe(bytes);
        if (Result.isFailure(checked)) yield* Effect.logWarning(`A recipe is refused, so its tools stay off. ${named(checked.failure)}`);
        else if (held.has(checked.success.document.id)) yield* Effect.logWarning(`A second recipe of ${checked.success.document.id} is refused.`);
        else held.set(checked.success.document.id, { recipe: checked.success, logo: new TextDecoder().decode(bytes.logo) });
      }
      const heldBy = (integration: string) => Option.fromUndefinedOr(held.get(integration));
      return { ids: () => [...held.keys()], of: (integration) => Option.map(heldBy(integration), ({ recipe }) => recipe), logoOf: (integration) => Option.map(heldBy(integration), ({ logo }) => logo) };
    }),
  );
