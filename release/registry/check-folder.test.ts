import { afterEach, describe, expect, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Result } from "effect";
import { RecipeVersion } from "../../packages/format/registry.ts";
import { fixtureOf } from "../../scripts/check-boundaries-licences.ts";
import { stateIn } from "./bytes.ts";
import { candidateOf } from "./candidate.ts";
import { checkFolder } from "./check-folder.ts";
import { take } from "./take.ts";

const fixture = path.join(import.meta.dir, "..", "..", "fixtures", "site", "recipe");
const repository = "ownmcp-integrations/fixture";
const id = "fixture-site";
const notice = "| File | Icon | Source | Licence |\n| --- | --- | --- | --- |\n| `recipe/icon.svg` | `synthetic` | none | Apache-2.0 |\n";
const recipeText = await readFile(path.join(fixture, "recipe.json"), "utf8");
const [licence = "", apache = ""] = await Promise.all([fixtureOf("Elastic-2.0"), fixtureOf("Apache-2.0")].map((file) => readFile(file, "utf8")));

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});
const fresh = async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-folder-"));
  folders.push(folder);
  return folder;
};

type Files = Readonly<Record<string, string | undefined>>;

const folderWith = async (files: Files = {}) => {
  const folder = await fresh();
  await cp(fixture, path.join(folder, "recipe"), { recursive: true });
  for (const [name, text] of Object.entries({ LICENSE: licence, "NOTICE.md": notice, "recipe/README.md": "The recipe.\n", ...files })) {
    if (text === undefined) await rm(path.join(folder, name), { force: true });
    else await writeFile(path.join(folder, name), text);
  }
  return folder;
};

const hostOf = (folder: string) => async (address: string) => {
  if (address === `repos/${repository}`) return { id: 7, full_name: repository };
  if (address.includes("/compare/")) return { status: "identical" };
  if (address.includes("/check-runs")) return { total_count: 1, check_runs: [{ name: "check", conclusion: "success" }] };
  const names = ["LICENSE", "recipe/recipe.json", "recipe/cases.json", "recipe/icon.svg", "recipe/README.md"];
  if (address.includes("/trees/")) return { truncated: false, tree: names.map((name, index) => ({ path: name, mode: "100644", sha: String(index) })) };
  return { encoding: "base64", content: (await readFile(path.join(folder, names[Number(address.split("/").at(-1))] ?? ""))).toString("base64") };
};

const registryWith = async (version?: string, folder?: string) => {
  const registry = await fresh();
  await writeFile(path.join(registry, "registry.json"), JSON.stringify({ recipes: [], withdrawn: [] }));
  if (version !== undefined && folder !== undefined) await take(hostOf(folder), registry, { repository, commit: "a".repeat(40) }, RecipeVersion.make(version));
  return registry;
};

const told = async (folder: string, registry?: string, from = repository) => Result.match(await checkFolder(folder, from, registry), { onSuccess: ({ version, notes }) => [`version ${version}`, ...notes], onFailure: (refused) => refused });

type Document = Record<string, Record<string, Record<string, unknown>>>;

const recipeWith = (edit: (document: Document) => void) => {
  const document = JSON.parse(recipeText) as Document;
  edit(document);
  return { "recipe/recipe.json": JSON.stringify(document) };
};

describe("a folder that an author wants to hand in", () => {
  test("passes as 1.0.0, and the registry takes the same files", async () => {
    const folder = await folderWith();
    const registry = await registryWith("1.0.0", folder);
    const state = await stateIn(registry);
    expect({ verdict: await checkFolder(folder, repository), registry: state !== undefined && Result.isSuccess(candidateOf(state, undefined, undefined)) }).toEqual({ verdict: Result.succeed({ version: RecipeVersion.make("1.0.0"), notes: [] }), registry: true });
  });

  test.each<readonly [string, Files, string]>([
    ["has no logo", { "recipe/icon.svg": undefined }, "recipe/icon.svg"],
    ["has no licence", { LICENSE: undefined }, "LICENSE"],
    ["still has the licence of the template", { LICENSE: apache }, "LICENSE"],
    ["has one more clause in its licence", { LICENSE: `${licence}\nOne more clause.\n` }, "LICENSE"],
    ["does not name the licence of its logo", { "NOTICE.md": undefined }, "NOTICE.md has no row with recipe/icon.svg"],
    ["has a file that no recipe has", { "recipe/notes.txt": "Notes." }, "recipe/notes.txt"],
    ["names a key twice", { "recipe/recipe.json": recipeText.replace('"name"', '"name": "Twice", "name"') }, "recipe.json"],
    ["has half a character", { "recipe/recipe.json": recipeText.replace(/"name": "[^"]*"/u, '"name": "\\ud800"') }, "recipe.json"],
    ["has a number that no computer keeps exactly", { "recipe/recipe.json": recipeText.replace(/"version": \d+/u, '"version": 9007199254740993') }, "recipe.json"],
    ["has a README over the limit", { "recipe/README.md": "a".repeat(64_001) }, "ReadmeInvalid"],
  ])("is refused with its place when it %s", async (_, files, place) => {
    const refused = await told(await folderWith(files));
    expect(refused).toEqual(expect.arrayContaining([expect.stringContaining(place)]));
  });

  test.skipIf(process.platform === "win32")("is refused when a file of the recipe is a program", async () => {
    const folder = await folderWith();
    await chmod(path.join(folder, "recipe", "recipe.json"), 0o755);
    expect(await told(folder)).toEqual([expect.stringContaining("recipe/recipe.json")]);
  });

  test.each<readonly [string, Files, readonly string[]]>([
    ["changes a description", recipeWith((document) => void Object.assign(document["tools"]?.["whoami"] ?? {}, { description: "Returns the account." })), ["version 1.2.4"]],
    ["asks for more input", recipeWith((document) => void Object.assign(document["operations"]?.["listConversations"]?.["input"] ?? {}, { required: ["limit"] })), ["version 2.0.0"]],
    ["signs in with another request", recipeWith((document) => void Object.assign(document["operations"]?.["session"] ?? {}, { path: "/session/me" })), [expect.stringContaining("version"), expect.stringContaining("Accounts that wait")]],
  ])("names the next version when it %s", async (_, files, expected) => {
    const registry = await registryWith("1.2.3", await folderWith());
    expect(await told(await folderWith(files), registry)).toEqual([...expected]);
  });

  test("says from which repository the registry has its id", async () => {
    const registry = await registryWith("1.0.0", await folderWith());
    expect(await told(await folderWith(), registry, "ownmcp-integrations/another")).toEqual(["version 1.0.1", `${id} comes from ${repository} in the registry. If that is another repository, the registry takes this version with the reason of the move alone.`]);
  });
});
