import { $ } from "bun";
import { client, field, type Get, GitHubError, pages } from "./github.ts";
import { testedOnce } from "./mac-requests.ts";
import { isTrain } from "./train-merges.ts";

const ended: ReadonlySet<unknown> = new Set(["success", "skipped"]);
const searched = 2 * 24 * 60 * 60 * 1000;
export const cacheRequest = "Ask main to fill the caches";

type Source = { readonly get: Get; readonly repo: string; readonly workflow: string; readonly now: number };
type Tested = Source & { readonly branch: string; readonly jobs: readonly string[] };

export const endedTrainRuns = async ({ get, repo, workflow, now }: Source): Promise<readonly unknown[]> => {
  const since = new Date(now - searched).toISOString().slice(0, 19);
  const runs = await Promise.all(["success", "failure", "cancelled"].map((status) => pages(get, `repos/${repo}/actions/workflows/${workflow}/runs?event=pull_request&status=${status}&created=%3E%3D${since}Z&per_page=100`, (body) => field(body, "workflow_runs"))));
  return runs.flat().filter((run) => isTrain(repo, field(run, "head_branch"), field(field(run, "head_repository"), "full_name")));
};

export const trainRunOn = async ({ get, repo, branch, jobs, ...source }: Tested, tree: string, runs = endedTrainRuns({ get, repo, ...source })): Promise<unknown> => {
  for (const run of await runs) {
    if (field(field(run, "head_commit"), "tree_id") !== tree) continue;
    const [owner, from] = [repo.split("/")[0], String(field(run, "head_branch"))];
    const pulls = await pages(get, `repos/${repo}/pulls?state=all&base=${branch}&head=${owner}:${encodeURIComponent(from)}&per_page=100`);
    if (!pulls.some((pull) => field(field(pull, "head"), "sha") === field(run, "head_sha") && field(field(pull, "base"), "ref") === branch)) continue;
    const asksForCaches = (job: unknown) => {
      const steps = field(job, "steps");
      return Array.isArray(steps) && steps.some((step) => field(step, "name") === cacheRequest && field(step, "conclusion") === "success");
    };
    const listed = testedOnce(await pages(get, `repos/${repo}/actions/runs/${String(field(run, "id"))}/jobs?filter=latest&per_page=100`, (body) => field(body, "jobs")));
    const passed = (name: string) => {
      const [job, ...more] = listed.filter((listedJob) => field(listedJob, "name") === name);
      return more.length === 0 && field(job, "conclusion") === "success" && !asksForCaches(job);
    };
    if (jobs.every(passed) && listed.every((job) => ended.has(field(job, "conclusion")))) return run;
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
