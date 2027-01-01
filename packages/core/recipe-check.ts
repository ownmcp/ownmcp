import { pointerOf } from "@ownmcp.dev/contracts/errors";
import { checkContents, type FileRefusal, recipeFile } from "@ownmcp.dev/format/directory";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Result } from "effect";
import { type CompileFailure, compileRecipe } from "./recipe.ts";

export type RecipeBytes = { readonly recipe: Uint8Array; readonly logo: Uint8Array };

const refusalAt = (pointer: string, reason: string): FileRefusal => ({ file: recipeFile, declaration: "", field: "", pointer, reason });

const refusalsOf = (failure: CompileFailure): ReadonlyArray<FileRefusal> => {
  switch (failure._tag) {
    case "ConditionMissing":
      return failure.pointers.map((pointer) => refusalAt(pointer, "a write declares the condition that tells its result apart from a refusal"));
    case "PartMissing":
      return failure.parts.map(({ name, pointer }) => refusalAt(pointer, `this version of OwnMCP has no part for ${name}`));
    case "ShapeRefused":
      return failure.refusals.map((refusal) => ({ ...refusal, file: recipeFile }));
    case "OriginsMixed":
      return [refusalAt(pointerOf(["tools", failure.tool]), `the operations of one tool use one origin, and these use ${failure.origins.join(", ")}`)];
    case "RoleUnthreaded":
      return [refusalAt(pointerOf(["tools", failure.tool]), `the ${failure.role} role reads a value of the ${failure.from} role, and the tool does not hand it over`)];
    case "ProbeUnbuilt":
      return [refusalAt(pointerOf(["operations", failure.operation]), `the sign-in request of ${failure.origin} cannot be built without an input`)];
    case "MutationRetried":
    case "CountOverflow":
    case "ToolMissing":
      return [refusalAt(pointerOf(["tools", failure.tool]), `the tool does not compile: ${failure._tag}`)];
    case "PolicyInvalid":
      return [refusalAt("", `the recipe does not compile: ${failure.issues.join(", ")}`)];
  }
};

export const compileRefusals = (recipe: CompiledRecipe): ReadonlyArray<FileRefusal> =>
  Result.match(compileRecipe(recipe, { account: "", device: "", generation: 0, subject: undefined }), { onFailure: refusalsOf, onSuccess: () => [] });

export const checkRecipe = (files: RecipeBytes): Result.Result<CompiledRecipe, ReadonlyArray<FileRefusal>> => {
  const { recipe, refusals } = checkContents(files);
  const found = recipe === undefined ? refusals : [...refusals, ...compileRefusals(recipe)];
  return recipe === undefined || found.length > 0 ? Result.fail(found) : Result.succeed(recipe);
};
