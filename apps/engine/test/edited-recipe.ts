import { readFileSync } from "node:fs";
import path from "node:path";
import { type CompiledRecipe, validateRecipe } from "@ownmcp/format/document";
import { Result } from "effect";

type Edits = Readonly<Record<string, unknown>>;

const source = readFileSync(path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "recipe", "recipe.json"), "utf8");

const isEdits = (value: unknown): value is Edits => typeof value === "object" && value !== null && !Array.isArray(value);

const edited = (value: unknown, [head, ...rest]: ReadonlyArray<string>, replacement: unknown): unknown => (head === undefined ? replacement : { ...(isEdits(value) ? value : {}), [head]: edited(isEdits(value) ? value[head] : undefined, rest, replacement) });

export const siteRecipeWith = (edits: Edits): CompiledRecipe => {
  const document = Object.entries(edits).reduce((held, [at, value]) => edited(held, at.split("."), value), JSON.parse(source));
  return Result.match(validateRecipe(new TextEncoder().encode(JSON.stringify(document))), {
    onSuccess: (recipe) => recipe,
    onFailure: (refusals) => {
      throw new Error(refusals.map(({ pointer, reason }) => `${pointer} ${reason}`).join(", "));
    },
  });
};
