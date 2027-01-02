import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

export const sourceFile = "registry.json";
const format = 1;

export const everyVersion = { from: "0.0.0", through: Array.from({ length: 3 }, () => Number.MAX_SAFE_INTEGER).join(".") };

export type RecipeFiles = { readonly recipe: Uint8Array; readonly logo: Uint8Array; readonly cases?: Uint8Array; readonly readme?: Uint8Array };

const nameOf = { cases: "cases.json", logo: "icon.svg", readme: "README.md", recipe: "recipe.json" } as const satisfies Record<keyof RecipeFiles, string>;

export const placesOf = (folder: string, files: Partial<RecipeFiles>) => (["readme", "cases", "logo", "recipe"] as const).map((part) => ({ name: nameOf[part], place: path.join(folder, nameOf[part]), bytes: files[part] }));

export type State = { readonly source: Uint8Array; readonly recipes: ReadonlyMap<string, RecipeFiles> };

type Withdrawal = { readonly id: string; readonly from: string; readonly through: string; readonly reason: string; readonly successor?: string };
type Publisher = { readonly id: string; readonly name: string };
type Source = { readonly publishers?: ReadonlyArray<Publisher>; readonly recipes: ReadonlyArray<{ readonly id: string; readonly version: string; readonly publisher: string; readonly source: { readonly repository: string; readonly repositoryId: number; readonly commit: string }; readonly sameId: ReadonlyArray<{ readonly digest: string }> }>; readonly withdrawn: ReadonlyArray<Withdrawal>; readonly retired?: ReadonlyArray<Pick<Withdrawal, "id" | "reason" | "successor">> };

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
      const [recipe, logo, cases, readme] = await Promise.all((["recipe", "logo", "cases", "readme"] as const).map((part) => optional(path.join(directory, "recipes", id, nameOf[part]))));
      return recipe === undefined || logo === undefined ? undefined : [id, { recipe, logo, ...(cases === undefined ? {} : { cases }), ...(readme === undefined ? {} : { readme }) }];
    }),
  );
  return { source, recipes: new Map(recipes.filter((entry) => entry !== undefined)) };
};

const releasedIn = (files: RecipeFiles) => placesOf("", files).flatMap(({ name, bytes }) => (bytes === undefined ? [] : [{ path: name, length: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") }]));

export const bytesOf = ({ source, recipes }: State): Uint8Array => {
  const { publishers = [], recipes: entries, withdrawn, retired = [] } = JSON.parse(textOf(source)) as Source;
  const registry = {
    format,
    recipes: entries.map(({ id, version, publisher, source: { repository, repositoryId, commit }, sameId }) => {
      const files = recipes.get(id);
      if (files === undefined) throw new Error(`recipes/${id} has no ${nameOf.recipe} or no ${nameOf.logo}.`);
      const recipe = textOf(files.recipe);
      return { id, version, publisher: publishers.find((held) => held.id === publisher), sameId: sameId.map(({ digest }) => digest), name: (JSON.parse(recipe) as { readonly name: string }).name, logo: textOf(files.logo), recipe, source: { repository, repositoryId, commit }, ...(files.readme === undefined ? {} : { readme: textOf(files.readme) }), files: releasedIn(files) };
    }),
    withdrawn: [...withdrawn.map(({ id, from, through, reason }) => ({ id, from, through, reason })), ...retired.map(({ id, reason, successor }) => ({ id, ...everyVersion, reason, ...(successor === undefined ? {} : { successor }) }))],
  };
  return new TextEncoder().encode(`${JSON.stringify(registry)}\n`);
};
