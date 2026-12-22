import { client, field, type Get, GitHubError, pages, type Post, readEvent, workflowText } from "./github.ts";

export const acquisitionFailure = "The job was not acquired by Runner of type hosted even after multiple attempts";

const attempts = 10;

const passed = new Set(["success", "skipped"]);

export type Run = { readonly id: number; readonly attempt: number };

export const runOf = (event: unknown): Run => {
  const run = field(event, "workflow_run");
  const id = field(run, "id");
  const attempt = field(run, "run_attempt");
  if (typeof id !== "number" || typeof attempt !== "number") throw new GitHubError("The event holds no workflow run with an id and attempt.");
  return { id, attempt };
};

const unacquired = async (get: Get, repo: string, job: unknown): Promise<boolean> => {
  const id = field(job, "id");
  const steps = field(job, "steps");
  if (field(job, "conclusion") !== "cancelled" || !Array.isArray(steps) || steps.length > 0 || typeof id !== "number") return false;
  const annotations = await pages(get, `repos/${repo}/check-runs/${id}/annotations?per_page=100`);
  return annotations.some((annotation) => field(annotation, "message") === acquisitionFailure);
};

const wanted = async (get: Get, repo: string, run: unknown): Promise<boolean> => {
  const event = field(run, "event");
  const head = field(run, "head_sha");
  if (event === "workflow_dispatch") return true;
  if (event !== "pull_request") return field(field((await get(`repos/${repo}/git/ref/heads/main`)).body, "object"), "sha") === head;
  const open = field(run, "pull_requests");
  return field(field(run, "head_repository"), "full_name") !== repo || (Array.isArray(open) && open.some((pull) => field(field(pull, "head"), "sha") === head));
};

export type Verdict = "rerun" | "kept" | "rerun already" | "replaced" | "given up";

export const retry = async ({ get, post, repo, run }: { readonly get: Get; readonly post: Post; readonly repo: string; readonly run: Run }): Promise<Verdict> => {
  const jobs = await pages(get, `repos/${repo}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100`, (body) => field(body, "jobs"));
  const unfinished = jobs.filter((job) => !passed.has(String(field(job, "conclusion"))));
  if (unfinished.length === 0) return "kept";
  const verdicts = await Promise.all(unfinished.map((job) => unacquired(get, repo, job)));
  if (!verdicts.every(Boolean)) return "kept";
  const { body: current } = await get(`repos/${repo}/actions/runs/${run.id}`);
  if (field(current, "run_attempt") !== run.attempt) return "rerun already";
  if (!(await wanted(get, repo, current))) return "replaced";
  if (run.attempt >= attempts) return "given up";
  await post(`repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`, {});
  return "rerun";
};

const outcome: Readonly<Record<Verdict, (id: number) => string>> = {
  rerun: (id) => `Run ${id} lost only jobs that no hosted runner acquired; its failed jobs run again.`,
  kept: (id) => `Run ${id} failed for another reason; it stays as it is.`,
  "rerun already": (id) => `Run ${id} lost only jobs that no hosted runner acquired, and a newer attempt already runs.`,
  replaced: (id) => `Run ${id} lost only jobs that no hosted runner acquired, and its commit is no longer the head of main or of an open pull request.`,
  "given up": (id) => `Run ${id} lost only jobs that no hosted runner acquired, and it had ${attempts} attempts.`,
};

if (import.meta.main) {
  try {
    const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
    if (!token || !repo) throw new GitHubError("Set GH_TOKEN and GITHUB_REPOSITORY, as a workflow_run job does.");
    const { get, post } = client(token, root);
    const run = runOf(readEvent());
    console.log(outcome[await retry({ get, post, repo, run })](run.id));
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(workflowText(error.message));
    process.exit(1);
  }
}
