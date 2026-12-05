import { client, field, type Get, GitHubError, pages, type Post, readEvent, workflowText } from "./github.ts";

export const workflow = ".github/workflows/ci.yml";
export const expectedJobs: readonly string[] = ["ubuntu-latest", "macos-latest", "windows-latest", "desktop ubuntu-latest", "desktop macos-latest", "desktop windows-latest", "workflow lint"];

export type Job = { readonly name: string; readonly conclusion: string | null };
export type State = "success" | "failure" | "pending";
export type Verdict = { readonly state: State; readonly summary: string; readonly url?: string };

export const verdict = (jobs: readonly Job[]): Verdict => {
  const problems = [
    ...expectedJobs.flatMap((name) => {
      const runs = jobs.filter((job) => job.name === name);
      const [only] = runs;
      if (only === undefined) return [`${name} did not run.`];
      if (runs.length > 1) return [`${name} ran ${runs.length} times.`];
      return only.conclusion === "success" ? [] : [`${name} ended with ${only.conclusion ?? "no conclusion"}.`];
    }),
    ...jobs.filter((job) => !expectedJobs.includes(job.name)).map((job) => `${workflow} holds the job ${job.name}, which main does not expect.`),
  ];
  return problems.length ? { state: "failure", summary: problems.join(" ") } : { state: "success", summary: `The ${expectedJobs.length} jobs of ${workflow} succeeded.` };
};

export const headOf = (event: unknown): string => {
  const sha = field(field(event, "workflow_run"), "head_sha");
  if (typeof sha !== "string") throw new GitHubError("The event holds no workflow run with a head commit.");
  return sha;
};

type CiRun = { readonly id: number; readonly status: string; readonly url: string };

const latestRun = async (get: Get, repo: string, head: string): Promise<CiRun | undefined> => {
  const runs = (await pages(get, `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${head}&per_page=100`, (body) => field(body, "workflow_runs"))).flatMap((run) => {
    const id = field(run, "id");
    const status = field(run, "status");
    const url = field(run, "html_url");
    return typeof id === "number" && typeof status === "string" && typeof url === "string" && field(run, "path") === workflow && field(run, "head_sha") === head ? [{ id, status, url }] : [];
  });
  return runs.toSorted((a, b) => b.id - a.id)[0];
};

export const evaluateHead = async ({ get, repo, head }: { readonly get: Get; readonly repo: string; readonly head: string }): Promise<Verdict> => {
  const run = await latestRun(get, repo, head);
  if (run === undefined) return { state: "pending", summary: `${workflow} has no run on this commit yet.` };
  if (run.status !== "completed") return { state: "pending", summary: `${workflow} run ${run.id} is ${run.status}.`, url: run.url };
  const jobs = (await pages(get, `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, (body) => field(body, "jobs"))).map((job): Job => {
    const name = field(job, "name");
    const conclusion = field(job, "conclusion");
    if (typeof name !== "string" || (typeof conclusion !== "string" && conclusion !== null)) throw new GitHubError(`GitHub returned a job of run ${run.id} without a name or conclusion.`);
    return { name, conclusion };
  });
  return { ...verdict(jobs), url: run.url };
};

const descriptionLimit = 140;
export const maxPosts = 5;

const sameVerdict = (a: Verdict, b: Verdict) => a.state === b.state && a.summary === b.summary && a.url === b.url;

export const report = async ({ get, post, repo, head }: { readonly get: Get; readonly post: Post; readonly repo: string; readonly head: string }): Promise<Verdict> => {
  let result = await evaluateHead({ get, repo, head });
  for (let posts = 1; ; posts++) {
    const description = result.summary.length > descriptionLimit ? `${result.summary.slice(0, descriptionLimit - 3)}...` : result.summary;
    await post(`repos/${repo}/statuses/${head}`, { state: result.state, context: "required", description, ...(result.url ? { target_url: result.url } : {}) });
    const now = await evaluateHead({ get, repo, head });
    if (sameVerdict(now, result)) return result;
    if (posts === maxPosts) throw new GitHubError(`ci changed on ${head} after each of ${maxPosts} posts. The next ci event reports it.`);
    result = now;
  }
};

if (import.meta.main) {
  try {
    const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
    if (!token || !repo) throw new GitHubError("Set GH_TOKEN and GITHUB_REPOSITORY, as a workflow_run job does.");
    const { get, post } = client(token, root);
    const result = await report({ get, post, repo, head: headOf(readEvent()) });
    console.log(`required: ${result.state}: ${workflowText(result.summary)}`);
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(workflowText(error.message));
    process.exit(1);
  }
}
