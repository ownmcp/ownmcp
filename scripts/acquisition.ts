import { client, field, type Get, GitHubError, pages, type Post, readEvent, workflowText } from "./github.ts";
import { stillWanted, withoutSurplus } from "./mac-requests.ts";
import { isTrain } from "./train-merges.ts";

export const acquisitionFailure = "The job was not acquired by Runner of type hosted even after multiple attempts";

const jobLimit = /^The job has exceeded the maximum execution time of /u;

const threeStalledFetches = (3 * 30 + 2 * 10) * 1000;

const attempts = 10;
const nightlyAttempts = 4;

const passed = new Set(["success", "skipped"]);

export type Run = { readonly id: number; readonly attempt: number };

export const runOf = (event: unknown): Run => {
  const run = field(event, "workflow_run");
  const id = field(run, "id");
  const attempt = field(run, "run_attempt");
  if (typeof id !== "number" || typeof attempt !== "number") throw new GitHubError("The event holds no workflow run with an id and attempt.");
  return { id, attempt };
};

const stoppedCheckout = (steps: readonly unknown[]): unknown => {
  const stopped = steps.find((step) => !passed.has(String(field(step, "conclusion"))));
  return String(field(stopped, "name")).startsWith("Run actions/checkout@") ? stopped : undefined;
};

const lasted = (step: unknown): number => Date.parse(String(field(step, "completed_at"))) - Date.parse(String(field(step, "started_at")));

type Loss = "unacquired" | "hung checkout";

const lossOf = async (get: Get, repo: string, job: unknown): Promise<Loss | undefined> => {
  const id = field(job, "id");
  const steps = field(job, "steps");
  const conclusion = field(job, "conclusion");
  if (!Array.isArray(steps) || typeof id !== "number") return undefined;
  const checkout = stoppedCheckout(steps);
  if (conclusion === "failure") return field(checkout, "conclusion") === "failure" && lasted(checkout) >= threeStalledFetches ? "hung checkout" : undefined;
  if (conclusion !== "cancelled" || (steps.length > 0 && checkout === undefined)) return undefined;
  const messages = (await pages(get, `repos/${repo}/check-runs/${id}/annotations?per_page=100`)).map((annotation) => String(field(annotation, "message")));
  if (steps.length === 0) return messages.includes(acquisitionFailure) ? "unacquired" : undefined;
  return messages.some((message) => jobLimit.test(message)) ? "hung checkout" : undefined;
};

const jobsOf = (get: Get, repo: string, { id, attempt }: Run): Promise<readonly unknown[]> => pages(get, `repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`, (body) => field(body, "jobs"));

const hungBefore = async (get: Get, repo: string, { id, attempt }: Run, hung: readonly unknown[]): Promise<boolean> => {
  if (hung.length === 0 || attempt === 1) return false;
  const names = new Set(hung.map((job) => field(job, "name")));
  const earlier = (await jobsOf(get, repo, { id, attempt: attempt - 1 })).filter((job) => names.has(field(job, "name")));
  return (await Promise.all(earlier.map((job) => lossOf(get, repo, job)))).includes("hung checkout");
};

const lostOnly = async (get: Get, repo: string, run: Run): Promise<boolean> => {
  const jobs = await jobsOf(get, repo, run);
  const unfinished = withoutSurplus(jobs.filter((job) => !passed.has(String(field(job, "conclusion")))));
  if (stillWanted(unfinished, jobs).length === 0) return false;
  const losses = await Promise.all(unfinished.map((job) => lossOf(get, repo, job)));
  if (losses.includes(undefined)) return false;
  return !(await hungBefore(get, repo, run, unfinished.filter((_, index) => losses[index] === "hung checkout")));
};

const nightlyWorkflows = [".github/workflows/platform.yml", ".github/workflows/release.yml"] as const;

const newestNightly = async (get: Get, repo: string, path: string): Promise<unknown> => {
  const runs = field((await get(`repos/${repo}/actions/workflows/${path.slice(path.lastIndexOf("/") + 1)}/runs?event=schedule&branch=main&per_page=1`)).body, "workflow_runs");
  return Array.isArray(runs) ? runs[0] : undefined;
};

const macWorkflows: ReadonlySet<unknown> = new Set(["platform", "release"]);

const trainRuns = async (get: Get, repo: string): Promise<boolean> => {
  const pulls = (await pages(get, `repos/${repo}/pulls?state=open&base=main&per_page=100`)).map((pull) => field(pull, "head"));
  const heads = pulls.filter((head) => isTrain(repo, field(head, "ref"), field(field(head, "repo"), "full_name"))).map((head) => String(field(head, "sha")));
  const runs = await Promise.all(heads.map((head) => pages(get, `repos/${repo}/actions/runs?head_sha=${head}&event=pull_request&per_page=100`, (body) => field(body, "workflow_runs"))));
  const waits = async (run: unknown): Promise<boolean> => {
    const [id, attempt] = [field(run, "id"), field(run, "run_attempt")];
    if (field(run, "status") !== "completed") return true;
    return field(run, "conclusion") !== "success" && typeof id === "number" && typeof attempt === "number" && attempt < attempts && lostOnly(get, repo, { id, attempt });
  };
  return (await Promise.all(runs.flat().filter((run) => macWorkflows.has(field(run, "name"))).map(waits))).some(Boolean);
};

const wanted = async (get: Get, repo: string, run: unknown): Promise<boolean> => {
  const event = field(run, "event");
  const head = field(run, "head_sha");
  if (event === "workflow_dispatch") return true;
  if (event === "schedule") return field(await newestNightly(get, repo, String(field(run, "path"))), "id") === field(run, "id");
  if (event !== "pull_request") return field(field((await get(`repos/${repo}/git/ref/heads/main`)).body, "object"), "sha") === head;
  const open = field(run, "pull_requests");
  return field(field(run, "head_repository"), "full_name") !== repo || (Array.isArray(open) && open.some((pull) => field(field(pull, "head"), "sha") === head));
};

export type Verdict = "rerun" | "kept" | "rerun already" | "replaced" | "given up" | "behind a train" | "left to its starter";

type Depot = { readonly get: Get; readonly post: Post; readonly repo: string };

export const retry = async ({ get, post, repo, run }: Depot & { readonly run: Run }): Promise<Verdict> => {
  if (!(await lostOnly(get, repo, run))) return "kept";
  const { body: current } = await get(`repos/${repo}/actions/runs/${run.id}`);
  if (field(current, "run_attempt") !== run.attempt) return "rerun already";
  if (!(await wanted(get, repo, current))) return "replaced";
  const event = field(current, "event");
  const nightly = event === "schedule";
  if (run.attempt >= (nightly ? nightlyAttempts : attempts)) return "given up";
  if ((nightly || event === "workflow_dispatch") && (await trainRuns(get, repo))) return nightly ? "behind a train" : "left to its starter";
  await post(`repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`, {});
  return "rerun";
};

export type Result = { readonly run: Run; readonly verdict: Verdict };

export const retryAll = async (depot: Depot, run: Run): Promise<readonly Result[]> => {
  const first: Result = { run, verdict: await retry({ ...depot, run }) };
  if (first.verdict === "rerun") return [first];
  const nightly = await Promise.all(
    nightlyWorkflows.map(async (path): Promise<readonly Result[]> => {
      const newest = await newestNightly(depot.get, depot.repo, path);
      const [id, attempt] = [field(newest, "id"), field(newest, "run_attempt")];
      if (typeof id !== "number" || typeof attempt !== "number" || id === run.id || field(newest, "status") !== "completed") return [];
      return [{ run: { id, attempt }, verdict: await retry({ ...depot, run: { id, attempt } }) }];
    }),
  );
  return [first, ...nightly.flat()];
};

const outcome: Readonly<Record<Verdict, (run: Run) => string>> = {
  rerun: ({ id }) => `Run ${id} lost only jobs that had no hosted runner or hung in their checkout; its failed jobs run again.`,
  kept: ({ id }) => `Run ${id} failed for another reason, or a job hung in its checkout twice in a row; it stays as it is.`,
  "rerun already": ({ id }) => `Run ${id} lost only jobs that had no hosted runner or hung in their checkout, and a newer attempt already runs.`,
  replaced: ({ id }) => `Run ${id} lost only jobs that had no hosted runner or hung in their checkout, and a newer commit or a newer nightly run has replaced it.`,
  "given up": ({ id, attempt }) => `Run ${id} lost only jobs that had no hosted runner or hung in their checkout, and it had ${attempt} attempts.`,
  "behind a train": ({ id }) => `Run ${id} lost only jobs that had no hosted runner or hung in their checkout; it waits until no open train runs.`,
  "left to its starter": ({ id }) => `Run ${id} was started by hand and lost only jobs that had no hosted runner or hung in their checkout. An open train needs the runners, so start its failed jobs again by hand after the train.`,
};

if (import.meta.main) {
  try {
    const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
    if (!token || !repo) throw new GitHubError("Set GH_TOKEN and GITHUB_REPOSITORY, as a workflow_run job does.");
    const { get, post } = client(token, root);
    for (const { run, verdict } of await retryAll({ get, post, repo }, runOf(readEvent()))) console.log(outcome[verdict](run));
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(workflowText(error.message));
    process.exit(1);
  }
}
