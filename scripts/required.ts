import { client, field, type Get, GitHubError, isObject, pages, type Post, readEvent, workflowText } from "./github.ts";

type Shape = readonly string[];
export type Check = { readonly workflow: string; readonly shapes: readonly [Shape, ...Shape[]] };

export const ci: Check = {
  workflow: ".github/workflows/ci.yml",
  shapes: [
    ["platform ubuntu-latest", "platform macos-latest", "check windows-latest", "browser windows-latest", "desktop windows-latest", "desktop sessions ubuntu-24.04", "workflow lint"],
    ["check ubuntu-latest", "desktop ubuntu-latest", "platform macos-latest", "check windows-latest", "browser windows-latest", "desktop windows-latest", "desktop sessions ubuntu-24.04", "workflow lint"],
  ],
};
export const dependencyReview: Check = { workflow: ".github/workflows/dependency-review.yml", shapes: [["dependency review"]] };

export type Job = { readonly name: string; readonly conclusion: string | null };
export type State = "success" | "failure" | "pending";
export type Verdict = { readonly state: State; readonly summary: string; readonly url?: string };

const judge = (workflow: string, required: Shape, jobs: readonly Job[]): Verdict => {
  const problems = [
    ...required.flatMap((name) => {
      const runs = jobs.filter((job) => job.name === name);
      const [only] = runs;
      if (only === undefined) return [`${name} did not run.`];
      if (runs.length > 1) return [`${name} ran ${runs.length} times.`];
      return only.conclusion === "success" ? [] : [`${name} ended with ${only.conclusion ?? "no conclusion"}.`];
    }),
    ...jobs.filter((job) => !required.includes(job.name)).map((job) => `${workflow} holds the job ${job.name}, which the verdict does not expect.`),
  ];
  return problems.length ? { state: "failure", summary: problems.join(" ") } : { state: "success", summary: `The ${required.length} jobs of ${workflow} succeeded.` };
};

export const verdict = ({ workflow, shapes }: Check, jobs: readonly Job[]): Verdict => {
  const judged = shapes.map((shape) => ({ matches: shape.filter((name) => jobs.some((job) => job.name === name)).length, result: judge(workflow, shape, jobs) }));
  return judged.find(({ result }) => result.state === "success")?.result ?? judged.reduce((closest, next) => (next.matches > closest.matches ? next : closest)).result;
};

export const headOf = (event: unknown): string => {
  const sha = field(field(event, "workflow_run"), "head_sha");
  if (typeof sha !== "string") throw new GitHubError("The event holds no workflow run with a head commit.");
  return sha;
};

type Run = { readonly id: number; readonly status: string; readonly conclusion: unknown; readonly event: string; readonly url: string; readonly branch: unknown; readonly repository: unknown };
type Listed = Job & { readonly id: number; readonly started: boolean };

const takenOver = /^Canceling since a higher priority waiting request for .+ exists$/u;

const runsOf = async (get: Get, repo: string, head: string, { workflow }: Check): Promise<readonly Run[]> => {
  const file = workflow.slice(workflow.lastIndexOf("/") + 1);
  const runs = (await pages(get, `repos/${repo}/actions/workflows/${file}/runs?head_sha=${head}&per_page=100`, (body) => field(body, "workflow_runs"))).flatMap((run) => {
    const id = field(run, "id");
    const status = field(run, "status");
    const event = field(run, "event");
    const url = field(run, "html_url");
    const branch = field(run, "head_branch");
    const repository = field(field(run, "head_repository"), "full_name");
    return typeof id === "number" && typeof status === "string" && typeof event === "string" && typeof url === "string" && field(run, "path") === workflow && field(run, "head_sha") === head ? [{ id, status, conclusion: field(run, "conclusion"), event, url, branch, repository }] : [];
  });
  return runs.toSorted((a, b) => b.id - a.id);
};

const jobsOf = async (get: Get, repo: string, run: number): Promise<readonly Listed[]> =>
  (await pages(get, `repos/${repo}/actions/runs/${run}/jobs?filter=latest&per_page=100`, (body) => field(body, "jobs"))).map((job): Listed => {
    const id = field(job, "id");
    const name = field(job, "name");
    const conclusion = field(job, "conclusion");
    const steps = field(job, "steps");
    if (typeof id !== "number" || typeof name !== "string" || (typeof conclusion !== "string" && conclusion !== null)) throw new GitHubError(`GitHub returned a job of run ${run} without an id, name or conclusion.`);
    return { id, name, conclusion, started: !Array.isArray(steps) || steps.length > 0 };
  });

const annotationsOf = (get: Get, repo: string, job: number): Promise<readonly unknown[]> =>
  pages(get, `repos/${repo}/check-runs/${job}/annotations?per_page=100`).catch((error: unknown) => {
    if (error instanceof GitHubError) return [];
    throw error;
  });

const superseded = async (get: Get, repo: string, run: Run): Promise<boolean> => {
  if (run.conclusion !== "cancelled") return false;
  const lost = (await jobsOf(get, repo, run.id)).filter((job) => job.conclusion !== "success");
  if (lost.length === 0 || lost.some((job) => job.conclusion !== "cancelled" || job.started)) return false;
  const reasons = await Promise.all(lost.map((job) => annotationsOf(get, repo, job.id)));
  return reasons.every((annotations) => annotations.some((annotation) => takenOver.test(String(field(annotation, "message")))));
};

const latestRun = async (get: Get, repo: string, head: string, check: Check): Promise<Run | undefined> => {
  const runs = await runsOf(get, repo, head, check);
  for (const run of runs) if (!(await superseded(get, repo, run))) return run;
  return runs[0];
};

const evaluateRun = async (get: Get, repo: string, check: Check, run: Run | undefined): Promise<Verdict> => {
  if (run === undefined) return { state: "pending", summary: `${check.workflow} has no run on this commit yet.` };
  if (run.status !== "completed") return { state: "pending", summary: `${check.workflow} run ${run.id} is ${run.status}.`, url: run.url };
  return { ...verdict(check, await jobsOf(get, repo, run.id)), url: run.url };
};

const jobNames = (workflow: unknown): readonly string[] => {
  const jobs = field(workflow, "jobs");
  if (!isObject(jobs)) throw new GitHubError("The workflow holds no jobs.");
  return Object.entries(jobs).map(([key, job]) => {
    const name = field(job, "name") ?? key;
    if (typeof name !== "string" || name.includes("${{")) throw new GitHubError(`The job ${key} has no static name.`);
    return name;
  });
};

const committed = async (get: Get, repo: string, { workflow }: Check, head: string): Promise<Check> => {
  const content = field((await get(`repos/${repo}/contents/${workflow}?ref=${head}`)).body, "content");
  if (typeof content !== "string") throw new GitHubError(`GitHub returned no content for ${workflow} at ${head}.`);
  return { workflow, shapes: [jobNames(Bun.YAML.parse(Buffer.from(content, "base64").toString("utf8")))] };
};

const landed = async (get: Get, repo: string, head: string, branch: string): Promise<boolean> => {
  const status = field((await get(`repos/${repo}/compare/${head}...${branch}?per_page=1`)).body, "status");
  return status === "identical" || status === "ahead";
};

export const evaluateHead = async ({ get, repo, head, defaultBranch }: { readonly get: Get; readonly repo: string; readonly head: string; readonly defaultBranch: string }): Promise<Verdict> => {
  const ciRun = await latestRun(get, repo, head, ci);
  const pushed = ciRun?.event === "push" && ciRun.branch === defaultBranch && ciRun.repository === repo && (await landed(get, repo, head, defaultBranch));
  const ciVerdict = await evaluateRun(get, repo, pushed ? await committed(get, repo, ci, head) : ci, ciRun);
  if (ciVerdict.state !== "success" || ciRun?.event !== "pull_request") return ciVerdict;
  const review = await evaluateRun(get, repo, dependencyReview, await latestRun(get, repo, head, dependencyReview));
  return review.state === "success" ? { ...ciVerdict, summary: `${ci.workflow} and ${dependencyReview.workflow} succeeded.` } : review;
};

const descriptionLimit = 140;

export const report = async ({ get, post, repo, head, defaultBranch }: { readonly get: Get; readonly post: Post; readonly repo: string; readonly head: string; readonly defaultBranch: string }): Promise<Verdict> => {
  const result = await evaluateHead({ get, repo, head, defaultBranch });
  const description = result.summary.length > descriptionLimit ? `${result.summary.slice(0, descriptionLimit - 3)}...` : result.summary;
  await post(`repos/${repo}/statuses/${head}`, { state: result.state, context: "required", description, ...(result.url ? { target_url: result.url } : {}) });
  return result;
};

if (import.meta.main) {
  try {
    const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
    if (!token || !repo) throw new GitHubError("Set GH_TOKEN and GITHUB_REPOSITORY, as a workflow_run job does.");
    const { get, post } = client(token, root);
    const event = readEvent();
    const defaultBranch = field(field(event, "repository"), "default_branch");
    if (typeof defaultBranch !== "string") throw new GitHubError("The event names no default branch.");
    const result = await report({ get, post, repo, head: headOf(event), defaultBranch });
    console.log(`required: ${result.state}: ${workflowText(result.summary)}`);
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(workflowText(error.message));
    process.exit(1);
  }
}
