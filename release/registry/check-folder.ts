import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Result, SemVer } from "effect";
import { oneLine } from "../../apps/engine/src/terminal.ts";
import { logoFile } from "../../packages/format/brand.ts";
import { RecipeVersion } from "../../packages/format/registry.ts";
import { stateIn } from "./bytes.ts";
import { candidateOf, type RegistrySource, type SourceEntry } from "./candidate.ts";
import { licenceFile, namesLicence, noticeFile } from "./licences.ts";
import { filesIn, folder, regularFile, sourceIn, type TreeFile, withEntry } from "./take.ts";

const newRecipe = RecipeVersion.make("1.0.0");
const unnamed = { repositoryId: 1, commit: "0".repeat(40) };
const atTheIntake = "The registry asks for the reason when it takes this version.";

const treeOf = async (repository: string): Promise<ReadonlyArray<TreeFile>> => {
  const inFolder = await readdir(path.join(repository, folder), { recursive: true });
  const held = await Promise.all(
    [licenceFile, ...inFolder.map((name) => path.join(folder, name))].map(async (name) => {
      const found = await lstat(path.join(repository, name)).catch(() => undefined);
      if (found === undefined || found.isDirectory()) return [];
      return [{ path: name.replaceAll(path.sep, "/"), mode: found.isFile() && (found.mode & 0o111) === 0 ? regularFile : "other", sha: name }];
    }),
  );
  return held.flat();
};

const nextVersions = (version: RecipeVersion) => {
  const held = SemVer.parseUnsafe(version);
  return [`${held.major}.${held.minor}.${held.patch + 1}`, `${held.major}.${held.minor + 1}.0`, `${held.major + 1}.0.0`].map((next) => RecipeVersion.make(next));
};

export type Verdict = Result.Result<{ readonly version: RecipeVersion; readonly notes: ReadonlyArray<string> }, ReadonlyArray<string>>;

const verdictOn = async (directory: string, repository: string, registry?: string): Promise<Verdict> => {
  const [{ id, files }, notice, previous] = await Promise.all([
    treeOf(directory).then((tree) => filesIn(directory, tree, async ({ sha }) => new Uint8Array(await readFile(path.join(directory, sha))))),
    readFile(path.join(directory, noticeFile), "utf8").catch(() => ""),
    registry === undefined ? undefined : stateIn(registry),
  ]);
  const before: RegistrySource = registry === undefined || previous === undefined ? { recipes: [], withdrawn: [] } : await sourceIn(registry);
  const held = before.recipes.find((entry) => entry.id === id);
  const source: SourceEntry["source"] = { ...unnamed, repository, ...held?.source, commit: unnamed.commit };
  const logo = `${folder}/${logoFile}`;
  const unlicensed = namesLicence(notice, logo) ? [] : [`LogoLicenceMissing ${id}: ${noticeFile} has no row with ${logo} and its licence`];
  const tried = (held === undefined ? [newRecipe] : nextVersions(held.version)).map((version) => {
    const next = withEntry(before, { id, version, source });
    const named = { ...next, recipes: next.recipes.map((entry) => (entry.id === id ? { ...entry, accountsWait: atTheIntake } : entry)) };
    return { version, candidate: candidateOf({ source: new TextEncoder().encode(JSON.stringify(named)), recipes: new Map([...(previous?.recipes ?? []), [id, files]]) }, previous, undefined) };
  });
  const isLargeEnough = ({ candidate }: (typeof tried)[number]) => Result.isSuccess(candidate) || candidate.failure.every(({ reason }) => reason !== "StepTooSmall");
  const chosen = tried.find(isLargeEnough) ?? tried.at(-1);
  if (chosen === undefined) return Result.fail(unlicensed);
  const { version, candidate } = chosen;
  if (Result.isFailure(candidate)) return Result.fail([...unlicensed, ...candidate.failure.map(({ reason, id: named, detail }) => `${reason} ${named}: ${detail}`)]);
  const moved = source.repository === repository ? [] : [`${id} comes from ${source.repository} in the registry. If that is another repository, the registry takes this version with the reason of the move alone.`];
  return unlicensed.length > 0 ? Result.fail(unlicensed) : Result.succeed({ version, notes: [...moved, ...candidate.success.summary.split(/\n(?=### )/u).slice(1).map((part) => part.trim())] });
};

export const checkFolder = (directory: string, repository: string, registry?: string): Promise<Verdict> => verdictOn(directory, repository, registry).catch((error: unknown): Verdict => Result.fail([error instanceof Error ? error.message : String(error)]));

if (import.meta.main) {
  const [directory = "", repository = "", registry] = process.argv.slice(2);
  if (directory === "" || !/^ownmcp-integrations\/[A-Za-z0-9._-]+$/u.test(repository)) {
    console.error("Usage: bun release/registry/check-folder.ts <folder of the repository> <ownmcp-integrations/repository> [<checkout of ownmcp-integrations/registry>]");
    process.exit(2);
  }
  const verdict = await checkFolder(directory, repository, registry);
  if (Result.isFailure(verdict)) {
    for (const line of verdict.failure) console.error(oneLine(line, 2_000));
    process.exit(1);
  }
  console.log([`The registry takes this recipe as version ${verdict.success.version}.`, ...verdict.success.notes].join("\n\n"));
}
