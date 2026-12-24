import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { $ } from "bun";
import { client, GitHubError, keepIssue, workflowText } from "./github.ts";

export type Files = ReadonlyMap<string, string>;

export const issueTitle = "Workflows of the recipe registry";
const registry = "ownmcp-integrations/registry";
const templates = "release/registry/workflows";
const unset = "0".repeat(40);

export const differences = async (held: Files, templatesAt: (pin: string) => Promise<Files | undefined>): Promise<readonly string[]> => {
  const pin = /^ {2}OWNMCP_SHA: "([0-9a-f]{40})"$/mu.exec(held.get("publish.yml") ?? "")?.[1];
  if (pin === undefined) return ["`publish.yml` names no commit of `ownmcp/ownmcp`."];
  const wanted = await templatesAt(pin);
  if (wanted === undefined) return [`The commit ${pin} is not on \`main\` of \`ownmcp/ownmcp\`.`];
  return [...new Set([...wanted.keys(), ...held.keys()])].toSorted().flatMap((name) => {
    const [template, text] = [wanted.get(name)?.replaceAll(unset, pin), held.get(name)];
    if (template === text) return [];
    const shown = `\`${name.replaceAll(/[^\w.-]/gu, "?")}\``;
    return [template === undefined ? `${shown} has no template at ${pin}.` : text === undefined ? `${shown} is absent.` : `${shown} differs from its template at ${pin}.`];
  });
};

export const issueBody = (found: readonly string[]) =>
  [
    `The workflows of [${registry}](https://github.com/${registry}/commits/main/.github) are not the templates in \`${templates}\`.`,
    "",
    ...found.map((text) => `- ${text}`),
    "",
    "The workflows hold the keys of the registry and show what a release changes. Approve no release before the reason is known.",
    "",
  ].join("\n");

export const templatesIn =
  (repository: string) =>
  async (pin: string): Promise<Files | undefined> => {
    const git = (...args: readonly string[]) => $`git ${args}`.cwd(repository).quiet().nothrow();
    if ((await git("merge-base", "--is-ancestor", pin, "HEAD")).exitCode !== 0) return undefined;
    const listed = await git("ls-tree", "--name-only", `${pin}:${templates}`);
    if (listed.exitCode !== 0) return undefined;
    const names = listed.text().split("\n").filter(Boolean);
    return new Map(await Promise.all(names.map(async (name) => [name, (await git("show", `${pin}:${templates}/${name}`)).text()] as const)));
  };

export const workflowsIn = async (checkout: string): Promise<Files> => {
  const directory = path.join(checkout, ".github", "workflows");
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return new Map(await Promise.all(entries.map(async (entry) => [entry.name, entry.isFile() ? await readFile(path.join(directory, entry.name), "utf8") : "no regular file"] as const)));
};

if (import.meta.main) {
  const [checkout] = process.argv.slice(2);
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
  try {
    if (checkout === undefined || !token || !repo) throw new GitHubError("Usage: bun scripts/registry-workflows.ts <checkout of the registry>, with GH_TOKEN and GITHUB_REPOSITORY as in a job");
    const found = await differences(await workflowsIn(checkout), templatesIn("."));
    await keepIssue({ ...client(token, root), repo, title: issueTitle, body: found.length === 0 ? undefined : issueBody(found) });
    for (const text of found) console.error(workflowText(text));
    process.exitCode = found.length === 0 ? 0 : 1;
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(workflowText(error.message));
    process.exitCode = 1;
  }
}
