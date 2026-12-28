import { client, GitHubError, keepIssue, workflowText } from "./github.ts";

export const owner = "stickerdaniel";
export const issueTitle = "The public recipe registry";

export const issueBody = (repo: string) =>
  [
    "The last check of https://registry.ownmcp.dev/1/ is red. Either a new device could not read the registry, or `timestamp.json` is older than three days, or the check itself did not finish.",
    "",
    "Every device refuses the registry 14 days after the last renewal. Installed integrations keep running, and new ones cannot be installed.",
    "",
    `1. Open the [last run](https://github.com/${repo}/actions/workflows/registry-state.yml) and read which step is red.`,
    "2. Open the [last renewal](https://github.com/ownmcp-integrations/registry/actions/workflows/refresh.yml). If it is red, start a new run with **Run workflow** on `main`. Leave **Re-run jobs** alone, since it takes the old commit with the old tools.",
    `3. Follow [Repairs](https://github.com/${repo}/blob/main/release/registry/README.md#repairs) if the renewal stays red.`,
    "",
    "The next green check closes this issue.",
    "",
  ].join("\n");

if (import.meta.main) {
  const [result] = process.argv.slice(2);
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
  try {
    if (!result || !token || !repo) throw new GitHubError("Usage: bun scripts/registry-state.ts <result of the job verify>, with GH_TOKEN and GITHUB_REPOSITORY as in a job");
    await keepIssue({ ...client(token, root), repo, title: issueTitle, body: result === "success" ? undefined : issueBody(repo), assignee: owner });
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(workflowText(error.message));
    process.exitCode = 1;
  }
}
