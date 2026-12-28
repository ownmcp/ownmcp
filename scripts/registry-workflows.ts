import { $ } from "bun";
import { client, GitHubError, keepIssue, workflowText } from "./github.ts";
import { owner } from "./registry-state.ts";

export type Files = ReadonlyMap<string, string>;

export const issueTitle = "Workflows of the recipe registry";
const registry = "ownmcp-integrations/registry";
const templates = "release/registry/workflows";
const unset = "0".repeat(40);
const shownDifferences = 50;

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
    ...found.slice(0, shownDifferences).map((text) => `- ${text}`),
    ...(found.length > shownDifferences ? [`- ${found.length - shownDifferences} more`] : []),
    "",
    "The workflows hold the keys of the registry and show what a release changes. Approve no release before the reason is known.",
    "",
  ].join("\n");

const regular: ReadonlySet<string | undefined> = new Set(["100644", "100755"]);

const filesAt = async (repository: string, commit: string, directory: string): Promise<Files | undefined> => {
  const git = (...args: readonly string[]) => $`git ${args}`.cwd(repository).quiet().nothrow();
  const listed = await git("ls-tree", "-z", `${commit}:${directory}`);
  if (listed.exitCode !== 0) return undefined;
  const entries = listed.text().split("\0").filter(Boolean);
  return new Map(
    await Promise.all(
      entries.map(async (entry) => {
        const [mode, , object = ""] = entry.split("\t")[0]?.split(" ") ?? [];
        const name = entry.slice(entry.indexOf("\t") + 1);
        return [name, regular.has(mode) ? (await git("cat-file", "blob", object)).stdout.toString("latin1") : "no regular file"] as const;
      }),
    ),
  );
};

export const templatesIn =
  (repository: string) =>
  async (pin: string): Promise<Files | undefined> => {
    const known = await $`git merge-base --is-ancestor ${pin} HEAD`.cwd(repository).quiet().nothrow();
    return known.exitCode === 0 ? filesAt(repository, pin, templates) : undefined;
  };

export const workflowsIn = async (checkout: string): Promise<Files> => (await filesAt(checkout, "HEAD", ".github/workflows")) ?? new Map();

if (import.meta.main) {
  const [checkout] = process.argv.slice(2);
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
  try {
    if (checkout === undefined || !token || !repo) throw new GitHubError("Usage: bun scripts/registry-workflows.ts <checkout of the registry>, with GH_TOKEN and GITHUB_REPOSITORY as in a job");
    const found = await differences(await workflowsIn(checkout), templatesIn("."));
    await keepIssue({ ...client(token, root), repo, title: issueTitle, body: found.length === 0 ? undefined : issueBody(found), assignee: owner });
    for (const text of found) console.error(workflowText(text));
    process.exitCode = found.length === 0 ? 0 : 1;
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(workflowText(error.message));
    process.exitCode = 1;
  }
}
