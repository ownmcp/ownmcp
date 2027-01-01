import { client, GitHubError, keepIssue, workflowText } from "./github.ts";

export const owner = "stickerdaniel";
type Issue = { readonly title: string; readonly body: (repo: string) => string };

const registry: Issue = {
  title: "The public recipe registry",
  body: (repo) =>
    [
      "The last check of https://registry.ownmcp.dev/1/ is red.",
      "",
      "Every device refuses the registry 14 days after the last renewal. Installed integrations keep running, and new ones cannot be installed.",
      "",
      `1. Open the [last run](https://github.com/${repo}/actions/workflows/registry-state.yml) and read which step is red.`,
      "2. Open the [last renewal](https://github.com/ownmcp-integrations/registry/actions/workflows/refresh.yml). If it is red, start a new run with **Run workflow** on `main`. Leave **Re-run jobs** alone, since it takes the old commit with the old tools.",
      `3. Follow [Repairs](https://github.com/${repo}/blob/main/release/registry/README.md#repairs) if the renewal stays red.`,
      "",
      "The next green check closes this issue.",
      "",
    ].join("\n"),
};

const updates: Issue = {
  title: "The public update feed",
  body: (repo) =>
    [
      "The last check of https://ownmcp.dev/updates/ is red. Either a new device could not read an update package, or `timestamp.json` is older than three days, or another file of the feed ends within 120 days, or the check itself did not finish.",
      "",
      "Every app refuses the feed 14 days after the last refresh. Installed apps keep running, and they get no update.",
      "",
      `1. Open the [last run](https://github.com/${repo}/actions/workflows/registry-state.yml) and read which step of \`updates verify\` is red.`,
      `2. Open the [last refresh](https://github.com/${repo}/actions/workflows/refresh.yml). If it is red, start a new run with **Run workflow** on \`main\`.`,
      `3. Follow [When the feed is red](https://github.com/${repo}/blob/main/release/README.md#when-the-feed-is-red) if the check stays red.`,
      "",
      "The next green check closes this issue.",
      "",
    ].join("\n"),
};

export const issues: ReadonlyMap<string, Issue> = new Map([
  ["registry", registry],
  ["updates", updates],
]);

if (import.meta.main) {
  const [line = "", result] = process.argv.slice(2);
  const issue = issues.get(line);
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
  try {
    if (issue === undefined || !result || !token || !repo) throw new GitHubError("Usage: bun scripts/registry-state.ts <registry|updates> <result of its check>, with GH_TOKEN and GITHUB_REPOSITORY as in a job");
    await keepIssue({ ...client(token, root), repo, title: issue.title, body: result === "success" ? undefined : issue.body(repo), assignee: owner });
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(workflowText(error.message));
    process.exitCode = 1;
  }
}
