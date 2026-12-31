import { appendFile } from "node:fs/promises";
import { client, field, type Get, GitHubError, pages, type Post, readEvent, workflowText } from "./github.ts";
import { stillWanted, withoutSurplus } from "./mac-requests.ts";
import { isTrain } from "./train-merges.ts";

export const acquisitionFailure = "The job was not acquired by Runner of type hosted even after multiple attempts";

const lostMachine = "The hosted runner lost communication with the server.";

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

const stoppedMidway = (steps: readonly unknown[]): boolean => steps.some((step) => field(step, "status") === "in_progress") && steps.every((step) => field(step, "status") !== "completed" || passed.has(String(field(step, "conclusion"))));

type Loss = "unacquired" | "hung checkout" | "lost machine";
export type Lost = { readonly id: number; readonly name: string; readonly loss: Loss };

const lossOf = async (get: Get, repo: string, job: unknown): Promise<Loss | undefined> => {
  const id = field(job, "id");
  const steps = field(job, "steps");
  const conclusion = field(job, "conclusion");
  if (!Array.isArray(steps) || typeof id !== "number") return undefined;
  const checkout = stoppedCheckout(steps);
  const messagesOf = async () => (await pages(get, `repos/${repo}/check-runs/${id}/annotations?per_page=100`)).map((annotation) => String(field(annotation, "message")));
  if (conclusion === "failure" && stoppedMidway(steps)) return (await messagesOf()).some((message) => message.startsWith(lostMachine)) ? "lost machine" : undefined;
  if (conclusion === "failure") return field(checkout, "conclusion") === "failure" && lasted(checkout) >= threeStalledFetches ? "hung checkout" : undefined;
  if (conclusion !== "cancelled" || (steps.length > 0 && checkout === undefined)) return undefined;
  const messages = await messagesOf();
  if (steps.length === 0) return messages.includes(acquisitionFailure) ? "unacquired" : undefined;
  return messages.some((message) => jobLimit.test(message)) ? "hung checkout" : undefined;
};

const jobsOf = (get: Get, repo: string, { id, attempt }: Run): Promise<readonly unknown[]> => pages(get, `repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`, (body) => field(body, "jobs"));

const lostBefore = async (get: Get, repo: string, { id, attempt }: Run, { name, loss }: Lost): Promise<boolean> => {
  const before = Array.from({ length: attempt - 1 }, (_, index) => index + 1);
  const looked = loss === "unacquired" ? [] : loss === "hung checkout" ? before.slice(-1) : before;
  for (const earlier of looked) {
    const same = (await jobsOf(get, repo, { id, attempt: earlier })).filter((job) => field(job, "name") === name);
    if ((await Promise.all(same.map((job) => lossOf(get, repo, job)))).includes(loss)) return true;
  }
  return false;
};

const lostIn = async (get: Get, repo: string, run: Run): Promise<readonly Lost[] | undefined> => {
  const jobs = await jobsOf(get, repo, run);
  const unfinished = withoutSurplus(jobs.filter((job) => !passed.has(String(field(job, "conclusion")))));
  if (stillWanted(unfinished, jobs).length === 0) return undefined;
  const lost: Lost[] = [];
  for (const [index, loss] of (await Promise.all(unfinished.map((job) => lossOf(get, repo, job)))).entries()) {
    if (loss === undefined) return undefined;
    lost.push({ id: Number(field(unfinished[index], "id")), name: String(field(unfinished[index], "name")), loss });
  }
  return (await Promise.all(lost.map((job) => lostBefore(get, repo, run, job)))).includes(true) ? undefined : lost;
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
    return field(run, "conclusion") !== "success" && typeof id === "number" && typeof attempt === "number" && attempt < attempts && (await lostIn(get, repo, { id, attempt })) !== undefined;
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

const judge = async ({ get, repo, run }: Omit<Depot, "post"> & { readonly run: Run }): Promise<Exclude<Verdict, "kept">> => {
  const { body: current } = await get(`repos/${repo}/actions/runs/${run.id}`);
  if (field(current, "run_attempt") !== run.attempt) return "rerun already";
  if (!(await wanted(get, repo, current))) return "replaced";
  const event = field(current, "event");
  const nightly = event === "schedule";
  if (run.attempt >= (nightly ? nightlyAttempts : attempts)) return "given up";
  if ((nightly || event === "workflow_dispatch") && (await trainRuns(get, repo))) return nightly ? "behind a train" : "left to its starter";
  return "rerun";
};

export type Result = { readonly run: Run; readonly verdict: Verdict; readonly lost: readonly Lost[] };

export const retry = async ({ get, post, repo, run }: Depot & { readonly run: Run }): Promise<Result> => {
  const lost = await lostIn(get, repo, run);
  if (lost === undefined) return { run, verdict: "kept", lost: [] };
  const verdict = await judge({ get, repo, run });
  if (verdict === "rerun") await post(`repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`, {});
  return { run, verdict, lost };
};

export const retryAll = async (depot: Depot, run: Run, report: (result: Result) => Promise<void>): Promise<void> => {
  const first = await retry({ ...depot, run });
  await report(first);
  if (first.verdict === "rerun") return;
  const nightly = await Promise.allSettled(
    nightlyWorkflows.map(async (path) => {
      const newest = await newestNightly(depot.get, depot.repo, path);
      const [id, attempt] = [field(newest, "id"), field(newest, "run_attempt")];
      if (typeof id !== "number" || typeof attempt !== "number" || id === run.id || field(newest, "status") !== "completed") return;
      await report(await retry({ ...depot, run: { id, attempt } }));
    }),
  );
  const refused = nightly.find((ended) => ended.status === "rejected");
  if (refused !== undefined) throw refused.reason;
};

const lostJobs = "jobs that had no hosted runner, hung in their checkout or lost their machine";

const outcome: Readonly<Record<Verdict, (run: Run) => string>> = {
  rerun: ({ id }) => `Run ${id} lost only ${lostJobs}; its failed jobs run again.`,
  kept: ({ id }) => `Run ${id} failed for another reason, or a job hung in its checkout twice in a row or lost its machine twice; it stays as it is.`,
  "rerun already": ({ id }) => `Run ${id} lost only ${lostJobs}, and a newer attempt already runs.`,
  replaced: ({ id }) => `Run ${id} lost only ${lostJobs}, and a newer commit or a newer nightly run has replaced it.`,
  "given up": ({ id, attempt }) => `Run ${id} lost only ${lostJobs}, and it had ${attempt} attempts.`,
  "behind a train": ({ id }) => `Run ${id} lost only ${lostJobs}; it waits until no open train runs.`,
  "left to its starter": ({ id }) => `Run ${id} was started by hand and lost only ${lostJobs}. An open train needs the runners, so start its failed jobs again by hand after the train.`,
};

const said: Readonly<Record<Loss, string>> = { unacquired: "got no hosted runner", "hung checkout": "hung in its checkout", "lost machine": "lost its machine" };

const linkText = (name: string): string => name.replace(/\s+/gu, " ").replace(/[\\`*_~[\]<>&!|]/gu, String.raw`\$&`);

export const summaryOf = (repo: string, { run: { id, attempt }, verdict, lost }: Result): string =>
  (verdict === "rerun" ? lost : [])
    .map(({ id: job, name, loss }) => `- [${linkText(name)}](https://github.com/${repo}/actions/runs/${id}/job/${job}) ${said[loss]} in attempt ${attempt} and [runs again](https://github.com/${repo}/actions/runs/${id}).\n`)
    .join("");

if (import.meta.main) {
  try {
    const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root, GITHUB_STEP_SUMMARY: summary } = process.env;
    if (!token || !repo) throw new GitHubError("Set GH_TOKEN and GITHUB_REPOSITORY, as a workflow_run job does.");
    const { get, post } = client(token, root);
    await retryAll({ get, post, repo }, runOf(readEvent()), async (result) => {
      console.log(outcome[result.verdict](result.run));
      if (summary) await appendFile(summary, summaryOf(repo, result));
    });
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(workflowText(error.message));
    process.exit(1);
  }
}
