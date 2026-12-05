import { client, field, type Get, GitHubError, pages, type Post, readEvent } from "./github.ts";

export const workflow = ".github/workflows/ci.yml";
export const expectedJobs: readonly string[] = ["ubuntu-latest", "macos-latest", "windows-latest", "desktop ubuntu-latest", "desktop macos-latest", "desktop windows-latest", "workflow lint"];

export type Job = { readonly name: string; readonly conclusion: string | null };
export type Verdict = { readonly conclusion: "success" | "failure"; readonly summary: string };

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
  return problems.length ? { conclusion: "failure", summary: problems.join("\n") } : { conclusion: "success", summary: `The ${expectedJobs.length} jobs of ${workflow} succeeded.` };
};

export type Run = { readonly id: number; readonly path: string; readonly headSha: string };

export const runOf = (event: unknown): Run => {
  const run = field(event, "workflow_run");
  const id = field(run, "id");
  const path = field(run, "path");
  const headSha = field(run, "head_sha");
  if (typeof id !== "number" || typeof path !== "string" || typeof headSha !== "string") throw new GitHubError("The event holds no workflow run with an id, a path and a head commit.");
  return { id, path, headSha };
};

export const report = async ({ get, post, repo, run }: { readonly get: Get; readonly post: Post; readonly repo: string; readonly run: Run }): Promise<Verdict> => {
  const jobs = (await pages(get, `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, (body) => field(body, "jobs"))).map((job): Job => {
    const name = field(job, "name");
    const conclusion = field(job, "conclusion");
    if (typeof name !== "string" || (typeof conclusion !== "string" && conclusion !== null)) throw new GitHubError(`GitHub returned a job of run ${run.id} without a name or conclusion.`);
    return { name, conclusion };
  });
  const result = run.path === workflow ? verdict(jobs) : { conclusion: "failure" as const, summary: `The run came from ${run.path}, not ${workflow}.` };
  await post(`repos/${repo}/check-runs`, { name: "required", head_sha: run.headSha, status: "completed", conclusion: result.conclusion, output: { title: result.conclusion === "success" ? "ci passed" : "ci failed", summary: result.summary } });
  return result;
};

if (import.meta.main) {
  try {
    const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
    if (!token || !repo) throw new GitHubError("Set GH_TOKEN and GITHUB_REPOSITORY, as a workflow_run job does.");
    const { get, post } = client(token, root);
    const result = await report({ get, post, repo, run: runOf(readEvent()) });
    console.log(`required: ${result.conclusion}\n${result.summary}`);
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
