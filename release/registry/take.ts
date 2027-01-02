import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Result, Schema } from "effect";
import { oneLine } from "../../apps/engine/src/terminal.ts";
import { checkRecipe } from "../../packages/core/recipe-check.ts";
import { logoFile } from "../../packages/format/brand.ts";
import { casesFile, optionalFiles, readmeFile, recipeFile, requiredFiles } from "../../packages/format/directory.ts";
import type { Publisher, RecipeVersion } from "../../packages/format/registry.ts";
import { optional, placesOf, type RecipeFiles, sourceFile } from "./bytes.ts";
import { decodeSource, PlainText, type RegistrySource, SourceEntry } from "./candidate.ts";
import { isOwnLicence, licenceFile, ownLicence } from "./licences.ts";

export type Ask = (address: string) => Promise<unknown>;
export type Origin = Omit<SourceEntry["source"], "repositoryId">;

export const folder = "recipe";
export const regularFile = "100644";
const pageSize = 100;
const ownPublisher: Publisher = { id: "ownmcp", name: "OwnMCP" };

const Repository = Schema.Struct({ id: Schema.Number, full_name: Schema.String });
const Comparison = Schema.Struct({ status: Schema.String });
const Runs = Schema.Struct({ total_count: Schema.Number, check_runs: Schema.Array(Schema.Struct({ name: Schema.String, conclusion: Schema.NullOr(Schema.String) })) });
const TreeFile = Schema.Struct({ path: Schema.String, mode: Schema.String, sha: Schema.String });
export type TreeFile = typeof TreeFile.Type;
const Tree = Schema.Struct({ truncated: Schema.Boolean, tree: Schema.Array(TreeFile) });
const Blob = Schema.Struct({ content: Schema.String, encoding: Schema.Literal("base64") });

const textOf = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

const refuse = (detail: string): never => {
  throw new Error(detail);
};

export type Taken = { readonly id: string; readonly files: RecipeFiles };

export const filesIn = async (named: string, tree: ReadonlyArray<TreeFile>, bytesIn: (file: TreeFile) => Promise<Uint8Array>): Promise<Taken> => {
  const held = new Map(tree.map((entry) => [entry.path, entry]));
  const inFolder = tree.filter((entry) => entry.path.startsWith(`${folder}/`)).map((entry) => ({ ...entry, name: entry.path.slice(folder.length + 1) }));
  const foreign = inFolder.filter(({ name, mode }) => mode !== regularFile || !(requiredFiles.includes(name) || optionalFiles.includes(name)));
  if (foreign.length > 0) refuse(`${named} has something else than the regular files of a recipe: ${foreign.map(({ path: place, mode }) => `${place} (${mode})`).join(", ")}.`);

  const read = async (place: string) => {
    const entry = held.get(place);
    if (entry?.mode !== regularFile) return undefined;
    return bytesIn(entry);
  };
  const [licence, recipe, logo, cases, readme] = await Promise.all([licenceFile, ...[recipeFile, logoFile, casesFile, readmeFile].map((name) => `${folder}/${name}`)].map(read));
  if (licence === undefined || !isOwnLicence(textOf(licence))) return refuse(`${licenceFile} of ${named} is not the reviewed text of ${ownLicence}.`);
  if (recipe === undefined || logo === undefined) return refuse(`${named} has no ${folder}/${recipeFile} or no ${folder}/${logoFile}.`);
  const checked = checkRecipe({ recipe, logo });
  if (Result.isFailure(checked)) return refuse(`The recipe of ${named} does not load: ${checked.failure.map(({ file, pointer, reason }) => `${file} ${pointer} ${reason}`).join("; ")}`);
  return { id: checked.success.document.id, files: { recipe, logo, ...(cases === undefined ? {} : { cases }), ...(readme === undefined ? {} : { readme }) } };
};

export const filesAt = async (ask: Ask, { repository, commit }: Origin): Promise<Taken> => {
  const named = `${repository}@${commit}`;
  const [comparison, runs, { truncated, tree }] = await Promise.all([
    ask(`repos/${repository}/compare/main...${commit}`).then(Schema.decodeUnknownSync(Comparison)),
    ask(`repos/${repository}/commits/${commit}/check-runs?per_page=${pageSize}`).then(Schema.decodeUnknownSync(Runs)),
    ask(`repos/${repository}/git/trees/${commit}?recursive=1`).then(Schema.decodeUnknownSync(Tree)),
  ]);
  if (comparison.status !== "behind" && comparison.status !== "identical") refuse(`${named} is not on main.`);
  if (runs.total_count === 0 || runs.total_count > runs.check_runs.length) refuse(`${named} has ${runs.total_count} checks, and the command reads 1 to ${pageSize}.`);
  const open = runs.check_runs.filter(({ conclusion }) => conclusion !== "success" && conclusion !== "skipped");
  if (open.length > 0) refuse(`${named} has checks without success: ${open.map(({ name, conclusion }) => `${name} ${conclusion ?? "runs"}`).join(", ")}.`);
  if (truncated) refuse(`GitHub does not list every file of ${named}.`);
  return filesIn(named, tree, async ({ sha }) => {
    const { content } = Schema.decodeUnknownSync(Blob)(await ask(`repos/${repository}/git/blobs/${sha}`));
    return new Uint8Array(Buffer.from(content, "base64"));
  });
};

const numberOf = async (ask: Ask, repository: string): Promise<number> => {
  const { id, full_name: name } = Schema.decodeUnknownSync(Repository)(await ask(`repos/${repository}`));
  return name === repository ? id : refuse(`${repository} is called ${name} now. Take a new version of its recipe under that name.`);
};

export const sourceIn = async (registry: string): Promise<RegistrySource> => {
  const bytes = await optional(path.join(registry, sourceFile));
  if (bytes === undefined) return refuse(`${registry} has no ${sourceFile}.`);
  return Result.getOrElse(decodeSource(bytes), (refusals) => refuse(`${sourceFile} is invalid: ${refusals.map(({ pointer, reason }) => `${pointer} ${reason}`).join("; ")}`));
};

export const withEntry = (before: RegistrySource, { id, version, source }: Pick<SourceEntry, "id" | "version" | "source">, reason?: string): RegistrySource => {
  const held = before.recipes.find((entry) => entry.id === id);
  const isMoved = held !== undefined && held.source.repositoryId !== source.repositoryId;
  if (isMoved && reason === undefined) refuse(`${id} comes from ${held.source.repository} (${held.source.repositoryId}), and ${source.repository} (${source.repositoryId}) is another repository. Name the reason as the last argument if the recipe has moved.`);
  if (!isMoved && reason !== undefined) refuse(`${id} has not moved to another repository.`);
  const movedFrom = [...(held?.movedFrom ?? []), ...(isMoved && reason !== undefined ? [{ repositoryId: held.source.repositoryId, reason }] : [])];
  const publishers = before.publishers ?? [];
  const publisher = held?.publisher ?? ownPublisher.id;
  const entry: SourceEntry = { id, version, publisher, source, sameId: held?.sameId ?? [], ...(movedFrom.length === 0 ? {} : { movedFrom }) };
  return { ...before, publishers: publishers.some((known) => known.id === publisher) ? publishers : [...publishers, ownPublisher], recipes: held === undefined ? [...before.recipes, entry] : before.recipes.map((other) => (other === held ? entry : other)) };
};

const folderOf = (registry: string, id: string) => path.join(registry, "recipes", id);

export const take = async (ask: Ask, registry: string, source: Origin, version: RecipeVersion, reason?: string): Promise<string> => {
  const [before, { id, files }, repositoryId] = await Promise.all([sourceIn(registry), filesAt(ask, source), numberOf(ask, source.repository)]);
  const next = withEntry(before, { id, version, source: { ...source, repositoryId } }, reason);
  await mkdir(folderOf(registry, id), { recursive: true });
  await Promise.all(placesOf(folderOf(registry, id), files).map(({ place, bytes }) => (bytes === undefined ? rm(place, { force: true }) : writeFile(place, bytes))));
  await writeFile(path.join(registry, sourceFile), `${JSON.stringify(next, undefined, 2)}\n`);
  return id;
};

const differencesOf = async (ask: Ask, registry: string, { id, source }: SourceEntry): Promise<ReadonlyArray<string>> => {
  const [{ id: taken, files }, number] = await Promise.all([filesAt(ask, source), numberOf(ask, source.repository)]);
  if (number !== source.repositoryId) return [`${id}: ${source.repository} has the number ${number}, and ${sourceFile} names ${source.repositoryId}`];
  if (taken !== id) return [`${id}: the recipe of its commit has the id ${taken}`];
  const places = await Promise.all(placesOf(folderOf(registry, id), files).map(async ({ place, bytes }) => ({ place, same: Bun.deepEquals(await optional(place), bytes) })));
  return places.filter(({ same }) => !same).map(({ place }) => `${path.relative(registry, place)} differs from ${source.repository}@${source.commit}`);
};

export const differences = async (ask: Ask, registry: string): Promise<ReadonlyArray<string>> => {
  const { recipes } = await sourceIn(registry);
  const found = await Promise.all(recipes.map((entry) => differencesOf(ask, registry, entry).catch((error: unknown) => [`${entry.id}: ${error instanceof Error ? error.message : String(error)}`])));
  return found.flat();
};

const askGitHub: Ask = async (address) => {
  const child = Bun.spawn(["gh", "api", address], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [answer, problem, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  if (exitCode !== 0) throw new Error(`gh api ${address}: ${problem.trim()}`);
  return JSON.parse(answer) as unknown;
};

const { version: Version, source: Source } = SourceEntry.fields;
const isWanted = Schema.is(Schema.Struct({ source: Source.mapFields(({ repository, commit }) => ({ repository, commit })), version: Version, reason: Schema.UndefinedOr(PlainText) }));

if (import.meta.main) {
  const [first = "", second = "", commit = "", version = "", reason] = process.argv.slice(2);
  const wanted = { source: { repository: second, commit }, version, reason };
  try {
    if (first === "check" && second !== "" && commit === "") {
      const found = await differences(askGitHub, second);
      if (found.length > 0) refuse(found.join("; "));
      console.log(`Each recipe in ${second} has the files of its commit.`);
    } else if (isWanted(wanted)) console.log(`recipes/${await take(askGitHub, first, wanted.source, wanted.version, wanted.reason)} has the files of ${second}@${commit}, and ${sourceFile} names it as ${version}.`);
    else {
      console.error("Usage: bun release/registry/take.ts <registry repository> <owner/repository> <full commit> <version> [<reason, if the recipe has moved from another repository>]\n       bun release/registry/take.ts check <registry repository>");
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(oneLine(error instanceof Error ? error.message : String(error), 2_000));
    process.exitCode = 1;
  }
}
