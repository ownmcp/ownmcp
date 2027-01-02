import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RecipeVersion } from "../../packages/format/registry.ts";
import { fixtureOf } from "../../scripts/check-boundaries-licences.ts";
import { stateIn } from "./bytes.ts";
import { type Ask, differences, take as takeVersion } from "./take.ts";

const root = path.join(import.meta.dir, "..", "..");
const fixture = path.join(root, "fixtures", "site", "recipe");
const id = "fixture-site";
const source = { repository: "ownmcp-integrations/fixture", commit: "a".repeat(40) };
const [recipe = "", logo = "", cases = "", licence = "", mit = ""] = await Promise.all([...["recipe.json", "icon.svg", "cases.json"].map((name) => path.join(fixture, name)), fixtureOf("Elastic-2.0"), fixtureOf("MIT")].map((file) => readFile(file, "utf8")));
const repositoryId = 7;
const publishers = [{ id: "ownmcp", name: "OwnMCP" }];
const take = (ask: Ask, registry: string, from: typeof source, version: string, reason?: string) => takeVersion(ask, registry, from, RecipeVersion.make(version), reason);
const held = { LICENSE: licence, "README.md": "Text.\n", "recipe/recipe.json": recipe, "recipe/icon.svg": logo, "recipe/cases.json": cases, "recipe/README.md": "The recipe.\n" };

type Host = {
  readonly repository?: { readonly id: number; readonly full_name: string };
  readonly status?: string;
  readonly runs?: ReadonlyArray<{ readonly name: string; readonly conclusion: string | null }>;
  readonly files?: Readonly<Record<string, string | undefined>>;
  readonly modes?: Readonly<Record<string, string>>;
  readonly truncated?: boolean;
};

const hostOf =
  ({ repository = { id: repositoryId, full_name: source.repository }, status = "behind", runs = [{ name: "recipe", conclusion: "success" }], files = {}, modes = {}, truncated = false }: Host = {}): Ask =>
  async (address) => {
    if (address === `repos/${source.repository}`) return repository;
    const place = address.replace(`repos/${source.repository}/`, "");
    const present = Object.entries({ ...held, ...files }).flatMap(([name, text]) => (text === undefined ? [] : [{ name, text }]));
    if (place === `compare/main...${source.commit}`) return { status };
    if (place === `commits/${source.commit}/check-runs?per_page=100`) return { total_count: runs.length, check_runs: runs };
    if (place === `git/trees/${source.commit}?recursive=1`) return { truncated, tree: present.map(({ name }) => ({ path: name, mode: modes[name] ?? "100644", sha: Buffer.from(name).toString("hex") })) };
    const blob = present.find(({ name }) => place === `git/blobs/${Buffer.from(name).toString("hex")}`);
    if (blob === undefined) throw new Error(`The host has no ${address}.`);
    return { encoding: "base64", content: Buffer.from(blob.text).toString("base64").replace(/.{60}/gu, "$&\n") };
  };

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const numbered = { ...source, repositoryId };
const other = { id: "another-site", version: "1.0.0", publisher: "ownmcp", source: numbered, sameId: [] };
const entryOf = (version: string) => ({ id, version, publisher: "ownmcp", source: numbered, sameId: [{ digest: "b".repeat(64), read: "Synthetic." }] });
const registryWith = async (recipes: ReadonlyArray<object>, more: object = {}) => {
  const registry = await mkdtemp(path.join(tmpdir(), "ownmcp-take-"));
  folders.push(registry);
  await writeFile(path.join(registry, "registry.json"), JSON.stringify({ publishers, recipes, withdrawn: [], ...more }));
  return registry;
};
const entriesIn = async (registry: string) => (JSON.parse(await readFile(path.join(registry, "registry.json"), "utf8")) as { readonly recipes: ReadonlyArray<unknown> }).recipes;
const namesIn = (registry: string) => readdir(registry, { recursive: true }).then((names) => names.map((name) => name.replaceAll(path.sep, "/")).sort());

describe("taking a recipe", () => {
  test("writes the files of the commit and its entry, with the README of the recipe", async () => {
    const registry = await registryWith([other]);
    expect(await take(hostOf(), registry, source, "1.0.0")).toBe(id);
    const texts = await Promise.all(["recipe.json", "icon.svg", "cases.json", "README.md"].map((name) => readFile(path.join(registry, "recipes", id, name), "utf8")));
    expect({ names: await namesIn(registry), same: texts.map((text, index) => text === [recipe, logo, cases, held["recipe/README.md"]][index]), entries: await entriesIn(registry) }).toEqual({
      names: ["recipes", `recipes/${id}`, `recipes/${id}/README.md`, `recipes/${id}/cases.json`, `recipes/${id}/icon.svg`, `recipes/${id}/recipe.json`, "registry.json"],
      same: [true, true, true, true],
      entries: [other, { id, version: "1.0.0", publisher: "ownmcp", source: numbered, sameId: [] }],
    });
  });

  test("leaves a registry that the release reads with the README", async () => {
    const registry = await registryWith([]);
    await take(hostOf(), registry, source, "1.0.0");
    const state = await stateIn(registry);
    expect(state?.recipes.get(id)?.readme).toEqual(new TextEncoder().encode(held["recipe/README.md"]));
  });

  test("keeps the place and the known sign-in requests of an entry, and drops a reason to wait and the files that are gone", async () => {
    const registry = await registryWith([{ ...entryOf("1.0.0"), accountsWait: "Synthetic." }, other]);
    await take(hostOf(), registry, source, "1.0.0");
    await take(hostOf({ files: { "recipe/cases.json": undefined, "recipe/README.md": undefined } }), registry, source, "1.1.0");
    expect({ entries: await entriesIn(registry), files: (await readdir(path.join(registry, "recipes", id))).sort() }).toEqual({ entries: [entryOf("1.1.0"), other], files: ["icon.svg", "recipe.json"] });
  });

  test("keeps withdrawals and retired ids", async () => {
    const more = { withdrawn: [{ id, from: "1.0.0", through: "1.0.1", reason: "Synthetic." }], retired: [{ id: "gone-site", reason: "Synthetic." }] };
    const registry = await registryWith([other], more);
    await take(hostOf(), registry, source, "1.0.2");
    expect(JSON.parse(await readFile(path.join(registry, "registry.json"), "utf8"))).toMatchObject(more);
  });

  test("ends with the same registry after a stop before the entry", async () => {
    const [stopped, whole] = await Promise.all([registryWith([other]), registryWith([other])]);
    const blocked = path.join(stopped, "recipes", id, "icon.svg");
    await mkdir(blocked, { recursive: true });
    await expect(take(hostOf(), stopped, source, "1.0.0")).rejects.toThrow();
    expect(await entriesIn(stopped)).toEqual([other]);
    await rm(blocked, { recursive: true });
    await Promise.all([take(hostOf(), stopped, source, "1.0.0"), take(hostOf(), whole, source, "1.0.0")]);
    expect({ names: await namesIn(stopped), entries: await entriesIn(stopped) }).toEqual({ names: await namesIn(whole), entries: await entriesIn(whole) });
  });

  test("adds the publisher of the project to a registry without one", async () => {
    const registry = await registryWith([], { publishers: undefined });
    await take(hostOf(), registry, source, "1.0.0");
    expect(JSON.parse(await readFile(path.join(registry, "registry.json"), "utf8"))).toMatchObject({ publishers });
  });

  test("writes nothing for an id of another repository without a reason, and keeps each number that it leaves", async () => {
    const first = { ...entryOf("1.0.0"), source: { repository: "ownmcp-integrations/first", repositoryId: 5, commit: source.commit } };
    const registry = await registryWith([first]);
    await expect(take(hostOf(), registry, source, "1.1.0")).rejects.toThrow("comes from ownmcp-integrations/first (5)");
    expect({ names: await namesIn(registry), entries: await entriesIn(registry) }).toEqual({ names: ["registry.json"], entries: [first] });
    const moved = { ...entryOf("1.1.0"), movedFrom: [{ repositoryId: 5, reason: "Synthetic." }] };
    await take(hostOf(), registry, source, "1.1.0", "Synthetic.");
    expect(await entriesIn(registry)).toEqual([moved]);
    await take(hostOf(), registry, source, "1.1.0");
    expect(await entriesIn(registry)).toEqual([moved]);
    await take(hostOf(), registry, source, "1.1.1");
    expect(await entriesIn(registry)).toEqual([{ ...moved, version: "1.1.1" }]);
    await expect(take(hostOf(), registry, source, "1.1.2", "Synthetic.")).rejects.toThrow("has not moved");
  });

  test("takes another name of the same repository without a reason", async () => {
    const registry = await registryWith([{ ...entryOf("1.0.0"), source: { ...numbered, repository: "ownmcp-integrations/first" } }]);
    await take(hostOf(), registry, source, "1.0.1");
    expect(await entriesIn(registry)).toEqual([entryOf("1.0.1")]);
  });

  const refusals: ReadonlyArray<readonly [name: string, host: Host, text: string]> = [
    ["a repository that GitHub knows under another name", { repository: { id: repositoryId, full_name: "ownmcp-integrations/renamed" } }, "is called ownmcp-integrations/renamed now"],
    ["a commit beside main", { status: "diverged" }, "is not on main"],
    ["a commit ahead of main", { status: "ahead" }, "is not on main"],
    ["a commit without a check", { runs: [] }, "has 0 checks"],
    ["a failed check", { runs: [{ name: "recipe", conclusion: "success" }, { name: "scan", conclusion: "failure" }] }, "scan failure"],
    ["a running check", { runs: [{ name: "recipe", conclusion: null }] }, "recipe runs"],
    ["a file list that GitHub cut", { truncated: true }, "does not list every file"],
    ["a link", { modes: { "recipe/recipe.json": "120000" } }, "recipe/recipe.json (120000)"],
    ["a program", { modes: { "recipe/cases.json": "100755" } }, "recipe/cases.json (100755)"],
    ["a folder", { files: { "recipe/more": "" }, modes: { "recipe/more": "040000" } }, "recipe/more (040000)"],
    ["a foreign file", { files: { "recipe/run.sh": "true" } }, "recipe/run.sh (100644)"],
    ["another licence", { files: { LICENSE: mit } }, "not the reviewed text of Elastic-2.0"],
    ["a licence with an added clause", { files: { LICENSE: `${licence}\nNobody hosts this recipe.\n` } }, "not the reviewed text of Elastic-2.0"],
    ["a missing licence", { files: { LICENSE: undefined } }, "not the reviewed text of Elastic-2.0"],
    ["a missing logo", { files: { "recipe/icon.svg": undefined } }, "no recipe/icon.svg"],
    ["a recipe that does not load", { files: { "recipe/recipe.json": "{}" } }, "does not load"],
  ];
  test.each(refusals)("writes nothing for %s", async (_name, host, text) => {
    const registry = await registryWith([other]);
    await expect(take(hostOf(host), registry, source, "1.0.0")).rejects.toThrow(text);
    expect({ names: await namesIn(registry), entries: await entriesIn(registry) }).toEqual({ names: ["registry.json"], entries: [other] });
  });
});

describe("checking a registry against the commits that it names", () => {
  test("names each file that differs, is absent or is absent in the commit", async () => {
    const registry = await registryWith([]);
    await take(hostOf(), registry, source, "1.0.0");
    const place = (name: string) => path.join(registry, "recipes", id, name);
    expect(await differences(hostOf(), registry)).toEqual([]);
    await Promise.all([writeFile(place("recipe.json"), `${recipe} `), rm(place("cases.json")), writeFile(place("README.md"), "Another text.\n")]);
    expect(await differences(hostOf(), registry)).toEqual(["README.md", "cases.json", "recipe.json"].map((name) => `${path.join("recipes", id, name)} differs from ${source.repository}@${source.commit}`));
  });

  test("names an entry whose repository is another one under the old name", async () => {
    const registry = await registryWith([]);
    await take(hostOf(), registry, source, "1.0.0");
    expect(await differences(hostOf({ repository: { id: 8, full_name: source.repository } }), registry)).toEqual([`${id}: ${source.repository} has the number 8, and registry.json names 7`]);
  });

  test("names an entry whose repository has another name with its way out, and goes on with the others", async () => {
    const registry = await registryWith([other]);
    await take(hostOf(), registry, source, "1.0.0");
    await writeFile(path.join(registry, "recipes", id, "README.md"), "Another text.\n");
    const renamed = "ownmcp-integrations/old-name";
    const document = JSON.parse(await readFile(path.join(registry, "registry.json"), "utf8")) as { readonly recipes: ReadonlyArray<object> };
    await writeFile(path.join(registry, "registry.json"), JSON.stringify({ ...document, recipes: document.recipes.map((entry, index) => (index === 0 ? { ...entry, source: { ...numbered, repository: renamed } } : entry)) }));
    const ask: Ask = (address) => hostOf()(address.replace(renamed, source.repository));
    expect(await differences(ask, registry)).toEqual([`another-site: ${renamed} is called ${source.repository} now. Take a new version of its recipe under that name.`, `${path.join("recipes", id, "README.md")} differs from ${source.repository}@${source.commit}`]);
  });

  test("names an entry whose commit holds another recipe", async () => {
    expect(await differences(hostOf(), await registryWith([other]))).toEqual([`another-site: the recipe of its commit has the id ${id}`]);
  });
});

test("the command asks for a repository of the project, a full commit and a version", async () => {
  const registry = await registryWith([]);
  const run = (...words: ReadonlyArray<string>) => Bun.spawn([process.execPath, "release/registry/take.ts", ...words], { cwd: root, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
  expect(await Promise.all([run(), run(registry, source.repository, "abcdef0", "1.0.0"), run(registry, source.repository, source.commit, "one"), run(registry, "another-owner/fixture", source.commit, "1.0.0"), run(registry, source.repository, source.commit, "1.0.0", ""), run("check")])).toEqual([2, 2, 2, 2, 2, 2]);
  expect(await entriesIn(registry)).toEqual([]);
});
