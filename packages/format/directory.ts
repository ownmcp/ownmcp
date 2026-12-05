import { Effect, FileSystem, Option, Path, Result } from "effect";
import { checkLogo, logoFile } from "./brand.ts";
import { type ReplayCases, validateCases } from "./cases.ts";
import { type CompiledRecipe, validateRecipe } from "./document.ts";
import type { Refusal } from "./profile.ts";

export const recipeFile = "recipe.json";
export const casesFile = "cases.json";
export const readmeFile = "README.md";
export const requiredFiles: ReadonlyArray<string> = [recipeFile, logoFile];
export const optionalFiles: ReadonlyArray<string> = [casesFile, readmeFile];
export const otherKindFiles: ReadonlyArray<string> = ["app.json", "app.html", "bridge.lock.json"];

export interface FileRefusal extends Refusal {
  readonly file: string;
}

export interface CheckedDirectory {
  readonly refusals: ReadonlyArray<FileRefusal>;
  readonly recipe: CompiledRecipe | undefined;
  readonly cases: ReplayCases | undefined;
}

const fileRefusal = (file: string, reason: string): FileRefusal => ({ file, declaration: "", field: "", pointer: "", reason });

export const checkDirectory = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const listed = yield* Effect.result(fs.readDirectory(directory));
    if (Result.isFailure(listed)) return { refusals: [fileRefusal(directory, "the recipe directory cannot be read")], recipe: undefined, cases: undefined } satisfies CheckedDirectory;
    const names = new Set(listed.success);
    const refusals: FileRefusal[] = [];
    const notFiles = new Set<string>();
    for (const name of [...names].toSorted()) {
      if (otherKindFiles.includes(name)) refusals.push(fileRefusal(name, "the file belongs to another kind of release; a recipe directory holds recipe.json"));
      else if (!requiredFiles.includes(name) && !optionalFiles.includes(name)) refusals.push(fileRefusal(name, `a recipe directory holds ${[...requiredFiles, ...optionalFiles].join(", ")} alone`));
      else {
        const info = yield* Effect.result(fs.stat(path.join(directory, name)));
        if (Result.isFailure(info) || info.success.type !== "File") {
          notFiles.add(name);
          refusals.push(fileRefusal(name, "a recipe directory holds this name as a regular file"));
        }
      }
    }
    for (const name of requiredFiles) if (!names.has(name)) refusals.push(fileRefusal(name, "the recipe directory lacks this required file"));
    const read = (name: string) =>
      names.has(name) && !notFiles.has(name)
        ? Effect.map(Effect.result(fs.readFile(path.join(directory, name))), (bytes) => {
            if (Result.isSuccess(bytes)) return Option.some(bytes.success);
            refusals.push(fileRefusal(name, "the file cannot be read"));
            return Option.none<Uint8Array>();
          })
        : Effect.succeed(Option.none<Uint8Array>());
    const logo = yield* read(logoFile);
    if (Option.isSome(logo)) for (const issue of checkLogo(logo.value)) refusals.push({ ...fileRefusal(logoFile, issue.detail), field: issue.kind });
    const source = yield* read(recipeFile);
    const validated = Option.isSome(source) ? validateRecipe(source.value) : undefined;
    if (validated !== undefined && Result.isFailure(validated)) refusals.push(...validated.failure.map((refusal) => ({ ...refusal, file: recipeFile })));
    const recipe = validated !== undefined && Result.isSuccess(validated) ? validated.success : undefined;
    const casesSource = yield* read(casesFile);
    const decoded = recipe !== undefined && Option.isSome(casesSource) ? validateCases(casesSource.value, recipe) : undefined;
    if (decoded !== undefined && Result.isFailure(decoded)) refusals.push(...decoded.failure.map((refusal) => ({ ...refusal, file: casesFile })));
    return { refusals, recipe, cases: decoded !== undefined && Result.isSuccess(decoded) ? decoded.success : undefined } satisfies CheckedDirectory;
  });
