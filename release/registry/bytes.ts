import { readFile } from "node:fs/promises";
import path from "node:path";

export const sourceFile = "registry.json";
const [recipeFile, logoFile, casesFile] = ["recipe.json", "icon.svg", "cases.json"];
const format = 1;

export const everyVersion = { from: "0.0.0", through: Array.from({ length: 3 }, () => Number.MAX_SAFE_INTEGER).join(".") };

export type RecipeFiles = { readonly recipe: Uint8Array; readonly logo: Uint8Array; readonly cases?: Uint8Array };
export type State = { readonly source: Uint8Array; readonly recipes: ReadonlyMap<string, RecipeFiles> };

type Withdrawal = { readonly id: string; readonly from: string; readonly through: string; readonly reason: string };
type Source = { readonly recipes: ReadonlyArray<{ readonly id: string; readonly version: string; readonly sameId: ReadonlyArray<{ readonly digest: string }> }>; readonly withdrawn: ReadonlyArray<Withdrawal>; readonly retired?: ReadonlyArray<Pick<Withdrawal, "id" | "reason">> };

const textOf = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

export const optional = (file: string): Promise<Uint8Array | undefined> =>
  readFile(file).then(
    (bytes) => new Uint8Array(bytes),
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );

const idsIn = (source: Uint8Array) => {
  try {
    return (JSON.parse(textOf(source)) as Source).recipes.map(({ id }) => id).filter((id) => /^[a-z0-9-]+$/u.test(id));
  } catch {
    return [];
  }
};

export const stateIn = async (directory: string): Promise<State | undefined> => {
  const source = await optional(path.join(directory, sourceFile));
  if (source === undefined) return undefined;
  const recipes = await Promise.all(
    idsIn(source).map(async (id): Promise<readonly [string, RecipeFiles] | undefined> => {
      const [recipe, logo, cases] = await Promise.all([recipeFile, logoFile, casesFile].map((name) => optional(path.join(directory, "recipes", id, name ?? ""))));
      return recipe === undefined || logo === undefined ? undefined : [id, { recipe, logo, ...(cases === undefined ? {} : { cases }) }];
    }),
  );
  return { source, recipes: new Map(recipes.filter((entry) => entry !== undefined)) };
};

export const bytesOf = ({ source, recipes }: State): Uint8Array => {
  const { recipes: entries, withdrawn, retired = [] } = JSON.parse(textOf(source)) as Source;
  const registry = {
    format,
    recipes: entries.map(({ id, version, sameId }) => {
      const files = recipes.get(id);
      if (files === undefined) throw new Error(`recipes/${id} has no ${recipeFile} or no ${logoFile}.`);
      const recipe = textOf(files.recipe);
      return { id, version, sameId: sameId.map(({ digest }) => digest), name: (JSON.parse(recipe) as { readonly name: string }).name, logo: textOf(files.logo), recipe };
    }),
    withdrawn: [...withdrawn, ...retired.map((held) => ({ ...held, ...everyVersion }))].map(({ id, from, through, reason }) => ({ id, from, through, reason })),
  };
  return new TextEncoder().encode(`${JSON.stringify(registry)}\n`);
};
