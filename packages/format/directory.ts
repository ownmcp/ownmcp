import { Effect, FileSystem, Option, Path, Result } from "effect";
import { checkLogo, logoFile, logoSizeLimit } from "./brand.ts";
import { type ReplayCases, validateCases } from "./cases.ts";
import { type CompiledRecipe, recipeSizeLimit, validateRecipe } from "./document.ts";
import type { Refusal } from "./profile.ts";

export const recipeFile = "recipe.json";
export const casesFile = "cases.json";
export const readmeFile = "README.md";
export const readmeSizeLimit = 64_000;
export const requiredFiles: ReadonlyArray<string> = [recipeFile, logoFile];
export const optionalFiles: ReadonlyArray<string> = [casesFile, readmeFile];
export const otherKindFiles: ReadonlyArray<string> = ["app.json", "app.html", "bridge.lock.json"];
const sizeLimits: ReadonlyMap<string, number> = new Map([
  [recipeFile, recipeSizeLimit],
  [logoFile, logoSizeLimit],
  [casesFile, 4_000_000],
  [readmeFile, readmeSizeLimit],
]);

export interface FileRefusal extends Refusal {
  readonly file: string;
}

export interface CheckedDirectory {
  readonly refusals: ReadonlyArray<FileRefusal>;
  readonly recipe: CompiledRecipe | undefined;
  readonly cases: ReplayCases | undefined;
  readonly logo: string | undefined;
}

const fileRefusal = (file: string, reason: string): FileRefusal => ({ file, declaration: "", field: "", pointer: "", reason });

export const sizeRefusal = (file: string, size: bigint, limit: number): FileRefusal | undefined => (size > limit ? fileRefusal(file, `the file has ${size} bytes, above the limit of ${limit} bytes`) : undefined);

export const checkContents = ({ recipe: source, logo }: { readonly recipe: Uint8Array | undefined; readonly logo: Uint8Array | undefined }): Pick<CheckedDirectory, "refusals" | "recipe"> => {
  const issues = logo === undefined ? [] : checkLogo(logo).map(({ kind, detail }) => ({ ...fileRefusal(logoFile, detail), field: kind }));
  if (source === undefined) return { refusals: issues, recipe: undefined };
  return Result.match(validateRecipe(source), {
    onFailure: (refusals) => ({ refusals: [...issues, ...refusals.map((refusal) => ({ ...refusal, file: recipeFile }))], recipe: undefined }),
    onSuccess: (recipe) => ({ refusals: issues, recipe }),
  });
};

export const checkDirectory = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const listed = yield* Effect.result(fs.readDirectory(directory));
    if (Result.isFailure(listed)) return { refusals: [fileRefusal(directory, "the recipe directory cannot be read")], recipe: undefined, cases: undefined, logo: undefined } satisfies CheckedDirectory;
    const names = new Set(listed.success);
    const refusals: FileRefusal[] = [];
    const refused = new Set<string>();
    for (const name of [...names].toSorted()) {
      if (otherKindFiles.includes(name)) refusals.push(fileRefusal(name, "the file belongs to another kind of release; a recipe directory holds recipe.json"));
      else if (!requiredFiles.includes(name) && !optionalFiles.includes(name)) refusals.push(fileRefusal(name, `a recipe directory holds ${[...requiredFiles, ...optionalFiles].join(", ")} alone`));
      else {
        const info = yield* Effect.result(fs.stat(path.join(directory, name)));
        const link = yield* Effect.result(fs.readLink(path.join(directory, name)));
        const refusal =
          Result.isSuccess(link) || Result.isFailure(info) || info.success.type !== "File"
            ? fileRefusal(name, "a recipe directory holds this name as a regular file")
            : sizeRefusal(name, info.success.size, sizeLimits.get(name) ?? Infinity);
        if (refusal !== undefined) {
          refused.add(name);
          refusals.push(refusal);
        }
      }
    }
    for (const name of requiredFiles) if (!names.has(name)) refusals.push(fileRefusal(name, "the recipe directory lacks this required file"));
    const read = (name: string) =>
      names.has(name) && !refused.has(name)
        ? Effect.map(Effect.result(fs.readFile(path.join(directory, name))), (bytes) => {
            if (Result.isSuccess(bytes)) return Option.some(bytes.success);
            refusals.push(fileRefusal(name, "the file cannot be read"));
            return Option.none<Uint8Array>();
          })
        : Effect.succeed(Option.none<Uint8Array>());
    const logo = yield* read(logoFile);
    const source = yield* read(recipeFile);
    const { recipe, refusals: refusedContents } = checkContents({ recipe: Option.getOrUndefined(source), logo: Option.getOrUndefined(logo) });
    refusals.push(...refusedContents);
    const casesSource = yield* read(casesFile);
    const decoded = recipe !== undefined && Option.isSome(casesSource) ? validateCases(casesSource.value, recipe) : undefined;
    if (decoded !== undefined && Result.isFailure(decoded)) refusals.push(...decoded.failure.map((refusal) => ({ ...refusal, file: casesFile })));
    return { refusals, recipe, cases: decoded !== undefined && Result.isSuccess(decoded) ? decoded.success : undefined, logo: Option.getOrUndefined(Option.map(logo, (bytes) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes))) } satisfies CheckedDirectory;
  });
