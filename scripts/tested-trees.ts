import { $ } from "bun";
import { client, field, type Get, GitHubError, pages } from "./github.ts";
import { isTrain } from "./train-merges.ts";

const searched = 2 * 24 * 60 * 60 * 1000;

export type Tested = { readonly get: Get; readonly repo: string; readonly branch: string; readonly workflow: string; readonly jobs: readonly string[]; readonly now: number };

export const trainRunOn = async ({ get, repo, branch, workflow, jobs, now }: Tested, tree: string): Promise<unknown> => {
  const since = new Date(now - searched).toISOString().slice(0, 19);
  const runs = await pages(get, `repos/${repo}/actions/workflows/${workflow}/runs?event=pull_request&status=success&created=%3E%3D${since}Z&per_page=100`, (body) => field(body, "workflow_runs"));
  for (const run of runs) {
    if (field(run, "conclusion") !== "success" || field(field(run, "head_commit"), "tree_id") !== tree || !isTrain(repo, field(run, "head_branch"), field(field(run, "head_repository"), "full_name"))) continue;
    const [owner, from] = [repo.split("/")[0], String(field(run, "head_branch"))];
    const pulls = await pages(get, `repos/${repo}/pulls?state=all&base=${branch}&head=${owner}:${encodeURIComponent(from)}&per_page=100`);
    if (!pulls.some((pull) => field(field(pull, "head"), "sha") === field(run, "head_sha") && field(field(pull, "base"), "ref") === branch)) continue;
    const listed = await pages(get, `repos/${repo}/actions/runs/${String(field(run, "id"))}/jobs?filter=latest&per_page=100`, (body) => field(body, "jobs"));
    const passed = (name: string) => {
      const [job, ...more] = listed.filter((listedJob) => field(listedJob, "name") === name);
      return more.length === 0 && field(job, "conclusion") === "success";
    };
    if (jobs.every(passed)) return run;
  }
  return undefined;
};

if (import.meta.main) {
  const [workflow, ...jobs] = Bun.argv.slice(2);
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
  if (!workflow || jobs.length === 0 || !token || !repo) throw new Error("Usage: GH_TOKEN=<token> GITHUB_REPOSITORY=<owner>/<name> bun scripts/tested-trees.ts <workflow file> <job> ...");
  const tree = (await $`git rev-parse HEAD^{tree}`.text()).trim();
  const run = await trainRunOn({ get: client(token, root).get, repo, branch: "main", workflow, jobs, now: Date.now() }, tree).catch((error: unknown) => {
    if (!(error instanceof GitHubError)) throw error;
    console.error(error.message);
  });
  console.error(run === undefined ? `No train has tested the tree ${tree}.` : `${String(field(run, "html_url"))} has tested the tree ${tree}.`);
  console.log(`macos=${run === undefined}`);
}
