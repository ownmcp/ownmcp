import { appendFile } from "node:fs/promises";
import { client, field, type Get, GitHubError, isObject, pages, type Post, readEvent, workflowText } from "./github.ts";
import { macRecorder, testedOnce } from "./mac-requests.ts";
import { inRepository, isMember, isTrain, type Members, readMembers } from "./train-merges.ts";

export type Check = { readonly workflow: string; readonly jobs: readonly string[] };

const macos = "platform macos-latest";
const recorderMacos = "recorder macos-latest";
const recorder: readonly string[] = ["recorder ubuntu-latest", "recorder windows-latest", recorderMacos];

export const ci: Check = {
  workflow: ".github/workflows/ci.yml",
  jobs: ["check ubuntu-latest", "browser ubuntu-latest", "desktop ubuntu-latest", macos, "check windows-latest", "browser windows-latest", "desktop windows-latest", "desktop sessions ubuntu-24.04", "workflow lint", "test:bridge-conformance"],
};
const inPlatform = `platform / ${macos}`;
export const platform: Check = { workflow: ".github/workflows/platform.yml", jobs: ["tested tree", inPlatform] };
export const dependencyReview: Check = { workflow: ".github/workflows/dependency-review.yml", jobs: ["dependency review"] };
const macosPackages: readonly string[] = ["package macos-latest", "update drill macos-latest"];
export const packages: Check = {
  workflow: ".github/workflows/release.yml",
  jobs: ["macOS package inputs", "package windows-latest", "package ubuntu-latest", "negative windows-latest", "negative ubuntu-latest", "update drill windows-latest", "update drill ubuntu-latest", ...macosPackages],
};

export type Job = { readonly name: string; readonly conclusion: string | null };
export type State = "success" | "failure" | "pending";

const hasRecorder = (jobs: readonly Job[]): boolean => jobs.some(({ name }) => recorder.includes(name));
const expectedIn = (jobs: readonly Job[]): { readonly ci: Check; readonly platform: Check } =>
  hasRecorder(jobs) ? { ci: { ...ci, jobs: [...ci.jobs, ...recorder] }, platform: { ...platform, jobs: [...platform.jobs, macRecorder] } } : { ci, platform };

export type Verdict = { readonly state: State; readonly summary: string; readonly url?: string };

export const verdict = ({ workflow, jobs: required }: Check, jobs: readonly Job[]): Verdict => {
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

export const headOf = (event: unknown): string => {
  const sha = field(field(event, "workflow_run"), "head_sha");
  if (typeof sha !== "string") throw new GitHubError("The event holds no workflow run with a head commit.");
  return sha;
};

type Run = { readonly id: number; readonly status: string; readonly conclusion: unknown; readonly event: string; readonly url: string; readonly branch: unknown; readonly repository: unknown };
type Listed = Job & { readonly id: number; readonly started: boolean };

const takenOver = /^Canceling since a higher priority waiting request for .+ exists$/u;

const runsOf = async (get: Get, repo: string, head: string, workflow: string): Promise<readonly Run[]> => {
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

const jobsOf = async (get: Get, repo: string, run: number, judged = (jobs: readonly unknown[]): readonly unknown[] => jobs): Promise<readonly Listed[]> =>
  judged(await pages(get, `repos/${repo}/actions/runs/${run}/jobs?filter=latest&per_page=100`, (body) => field(body, "jobs"))).map((job): Listed => {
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

const skipped = ({ conclusion }: Job): boolean => conclusion === "skipped";
const skippedMacos = (job: Job): boolean => (job.name === macos || job.name === recorderMacos) && skipped(job);

const superseded = async (get: Get, repo: string, run: Run): Promise<boolean> => {
  if (run.conclusion !== "cancelled") return false;
  const lost = (await jobsOf(get, repo, run.id)).filter((job) => job.conclusion !== "success" && !skipped(job));
  if (lost.length === 0 || lost.some((job) => job.conclusion !== "cancelled" || job.started)) return false;
  const reasons = await Promise.all(lost.map((job) => annotationsOf(get, repo, job.id)));
  return reasons.every((annotations) => annotations.some((annotation) => takenOver.test(String(field(annotation, "message")))));
};

const latestRun = async (get: Get, repo: string, head: string, { workflow }: Check, event?: string): Promise<Run | undefined> => {
  const runs = (await runsOf(get, repo, head, workflow)).filter((run) => event === undefined || run.event === event);
  for (const run of runs) if (!(await superseded(get, repo, run))) return run;
  return runs[0];
};

const completedJobs = async (get: Get, repo: string, run: Run | undefined): Promise<readonly Job[]> => (run?.status === "completed" ? jobsOf(get, repo, run.id, testedOnce) : []);

const evaluateRun = (workflow: string, run: Run | undefined, completed: (run: Run) => Verdict): Verdict => {
  if (run === undefined) return { state: "pending", summary: `${workflow} has no run on this commit yet.` };
  if (run.status !== "completed") return { state: "pending", summary: `${workflow} run ${run.id} is ${run.status}.`, url: run.url };
  return { ...completed(run), url: run.url };
};

const evaluateCheck = async (get: Get, repo: string, head: string, check: Check): Promise<Verdict> => {
  const run = await latestRun(get, repo, head, check);
  const jobs = await completedJobs(get, repo, run);
  return evaluateRun(check.workflow, run, () => verdict(check, jobs));
};

const besidesPlatform = (job: Job, { jobs }: Check): boolean => /^platform( [23]$|( [23])? \/ )/u.test(job.name) && !jobs.includes(job.name) && skipped(job);

const passedOn = (job: Job): Job => ({ ...job, conclusion: "success" });

const evaluatePlatform = async (get: Get, repo: string, head: string, event: "pull_request" | "push", expected: Check): Promise<Verdict> => {
  const run = await latestRun(get, repo, head, expected, event);
  const called = expected.jobs.filter((name) => name.startsWith("platform / ")).map((name) => ({ name, conclusion: "success" }));
  const jobs = (await completedJobs(get, repo, run)).filter((job) => !besidesPlatform(job, expected)).flatMap((job) => (event === "push" && skipped(job) && job.name === "platform" ? called : [job]));
  return evaluateRun(expected.workflow, run, () => verdict(expected, jobs));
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
  return { workflow, jobs: jobNames(Bun.YAML.parse(Buffer.from(content, "base64").toString("utf8"))) };
};

const landed = async (get: Get, repo: string, head: string, branch: string): Promise<boolean> => {
  const status = field((await get(`repos/${repo}/compare/${head}...${branch}?per_page=1`)).body, "status");
  return status === "identical" || status === "ahead";
};

export type Source = { readonly get: Get; readonly repo: string; readonly defaultBranch: string; readonly members: Members };
type Train = { readonly number: number; readonly head: string };

const newestTrain = async ({ get, repo, defaultBranch, members }: Source, member: string): Promise<Train | undefined> => {
  const trains = (await pages(get, `repos/${repo}/pulls?state=open&base=${defaultBranch}&per_page=100`)).flatMap((pull): readonly Train[] => {
    const number = field(pull, "number");
    const from = field(pull, "head");
    const head = field(from, "sha");
    return typeof number === "number" && typeof head === "string" && isTrain(repo, field(from, "ref"), field(field(from, "repo"), "full_name")) ? [{ number, head }] : [];
  });
  for (const train of trains.toSorted((a, b) => b.number - a.number)) if ((await members(train.head))?.includes(member)) return train;
  return undefined;
};

const wasPullRequestHead = async (get: Get, repo: string, commit: string): Promise<boolean> => {
  const read = () => runsOf(get, repo, commit, ci.workflow);
  const first = await read();
  const runs = first.length > 0 ? first : await read();
  return runs.some(({ event, branch, repository }) => event === "pull_request" && !isTrain(repo, branch, repository));
};

const evaluateTrain = async ({ get, repo, members }: Source, head: string): Promise<Verdict> => {
  const ciRun = await latestRun(get, repo, head, ci);
  const ciJobs = await completedJobs(get, repo, ciRun);
  const expected = expectedIn(ciJobs);
  const tested = evaluateRun(ci.workflow, ciRun, () => verdict(expected.ci, ciJobs.map((job) => (skippedMacos(job) ? passedOn(job) : job))));
  if (tested.state !== "success") return tested;
  if (ciJobs.some(skippedMacos)) {
    const apart = await evaluatePlatform(get, repo, head, "pull_request", expected.platform);
    if (apart.state !== "success") return apart;
  }
  const review = await evaluateCheck(get, repo, head, dependencyReview);
  if (review.state !== "success") return review;
  const held = await members(head);
  if (held === undefined || held.length === 0) return { state: "failure", summary: "The train is not made of clean merges alone." };
  for (const member of held) if (!(await wasPullRequestHead(get, repo, member))) return { state: "failure", summary: `The train holds ${member}, which was never the head of a pull request.` };
  const run = (await runsOf(get, repo, head, packages.workflow)).find(({ event }) => event === "pull_request");
  const jobs = (await completedJobs(get, repo, run)).map((job) => (skipped(job) && macosPackages.includes(job.name) ? { ...job, conclusion: "success" } : job));
  const packaged = evaluateRun(packages.workflow, run, () => verdict(packages, jobs));
  return packaged.state === "success" ? { ...tested, summary: `ci, dependency review and release succeeded on ${held.length} pull requests.` } : packaged;
};

export const evaluateOwn = async (source: Source, head: string): Promise<{ readonly verdict: Verdict; readonly waits: boolean }> => {
  const { get, repo, defaultBranch } = source;
  const ciRun = await latestRun(get, repo, head, ci);
  const pull = ciRun?.event === "pull_request";
  if (pull && isTrain(repo, ciRun.branch, ciRun.repository)) return { verdict: await evaluateTrain(source, head), waits: false };
  const pushed = ciRun?.event === "push" && ciRun.branch === defaultBranch && ciRun.repository === repo && (await landed(get, repo, head, defaultBranch));
  const jobs = await completedJobs(get, repo, ciRun);
  const expected = expectedIn(jobs);
  const check = pushed ? await committed(get, repo, ci, head) : expected.ci;
  const left = pull && isMember(repo, ciRun.branch, ciRun.repository) && jobs.every(skipped) ? skipped : skippedMacos;
  const waits = pull && jobs.some(left);
  const apart = pushed && jobs.some(skippedMacos);
  const ciVerdict = evaluateRun(ci.workflow, ciRun, () => verdict(check, waits || apart ? jobs.map((job) => (left(job) ? passedOn(job) : job)) : jobs));
  if (ciVerdict.state === "success" && apart) {
    const mac = await evaluatePlatform(get, repo, head, "push", expected.platform);
    return { verdict: mac.state === "success" ? ciVerdict : mac, waits: false };
  }
  if (ciVerdict.state !== "success" || !pull) return { verdict: ciVerdict, waits: false };
  const review = await evaluateCheck(get, repo, head, dependencyReview);
  if (review.state !== "success") return { verdict: review, waits: false };
  return { verdict: { ...ciVerdict, summary: `${ci.workflow} and ${dependencyReview.workflow} succeeded.` }, waits };
};

const verdictAuthor = "github-actions[bot]";

const passedBefore = async ({ get, repo }: Source, head: string): Promise<Verdict | undefined> => {
  const { body: newestFirst } = await get(`repos/${repo}/commits/${head}/statuses?per_page=100`);
  const latest: unknown = Array.isArray(newestFirst) ? newestFirst.find((status) => field(status, "context") === "required") : undefined;
  if (field(latest, "state") !== "success" || field(field(latest, "creator"), "login") !== verdictAuthor) return undefined;
  const url = field(latest, "target_url");
  return { state: "success", summary: String(field(latest, "description")), ...(typeof url === "string" ? { url } : {}) };
};

export const evaluateHead = async (source: Source, head: string): Promise<Verdict> => {
  const { verdict: own, waits } = await evaluateOwn(source, head);
  if (own.state !== "success" || !waits) return own;
  const train = await newestTrain(source, head);
  if (train === undefined) return { state: "pending", summary: "This head waits for a train." };
  const result = (await passedBefore(source, train.head)) ?? (await evaluateTrain(source, train.head));
  return { ...result, summary: `Train #${train.number}: ${result.summary}` };
};

const descriptionLimit = 140;

export const report = async (source: Source & { readonly post: Post }, head: string): Promise<Verdict> => {
  const result = await evaluateHead(source, head);
  const description = result.summary.length > descriptionLimit ? `${result.summary.slice(0, descriptionLimit - 3)}...` : result.summary;
  await source.post(`repos/${source.repo}/statuses/${head}`, { state: result.state, context: "required", description, ...(result.url ? { target_url: result.url } : {}) });
  return result;
};

const trainOf = (event: unknown, repo: string): boolean => {
  const run = field(event, "workflow_run");
  return isTrain(repo, field(run, "head_branch"), field(field(run, "head_repository"), "full_name"));
};

if (import.meta.main) {
  try {
    const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root, GITHUB_SERVER_URL: server = "https://github.com", GITHUB_OUTPUT: output, MEMBER: member } = process.env;
    if (!token || !repo) throw new GitHubError("Set GH_TOKEN and GITHUB_REPOSITORY, as a workflow_run job does.");
    const { get, post } = client(token, root);
    const event = readEvent();
    const defaultBranch = field(field(event, "repository"), "default_branch");
    if (typeof defaultBranch !== "string") throw new GitHubError("The event names no default branch.");
    const head = member || headOf(event);
    await inRepository(async (folder) => {
      const members = readMembers(folder, `${server}/${repo}`, defaultBranch);
      const result = await report({ get, post, repo, defaultBranch, members }, head);
      console.log(`required: ${result.state}: ${workflowText(result.summary)}`);
      if (output && !member && result.state !== "pending" && trainOf(event, repo)) await appendFile(output, `members=${JSON.stringify((await members(head)) ?? [])}\n`);
    });
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    console.error(workflowText(error.message));
    process.exit(1);
  }
}
