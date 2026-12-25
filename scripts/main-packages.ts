import { client, field, type Get, GitHubError, pages, type Post, workflowText } from "./github.ts";
import { testedOnce } from "./mac-requests.ts";
import { endedTrainRuns, trainRunOn } from "./tested-trees.ts";

export const packageJobs = ["package macos-latest", "update drill macos-latest"] as const;
export const untestedAfter = 3 * 60 * 60 * 1000;
export const wholeAfter = 48 * 60 * 60 * 1000;

export type Watched = { readonly workflow: string; readonly jobs: readonly string[]; readonly title: string; readonly what: string; readonly whenRed: string; readonly whenUntested: string; readonly countedFrom: string };

export const macosPackages: Watched = {
  workflow: "release.yml",
  jobs: packageJobs,
  title: "macOS packages on main",
  what: "two macOS package jobs",
  whenRed: "Hold every PR that changes an input of the macOS packages (`scripts/package-inputs.ts`), except the fix.",
  whenUntested: "Merge a PR that changes an input of the macOS packages (`scripts/package-inputs.ts`) only when the two macOS package jobs of its train are green.",
  countedFrom: "2026-12-24T18:00:00Z",
};

export const macosTests: Watched = {
  workflow: "platform.yml",
  jobs: ["platform / platform macos-latest"],
  title: "macOS tests on main",
  what: "macOS tests",
  whenRed: "Hold every PR except the fix.",
  whenUntested: "Merge PRs as before, each train has the macOS tests.",
  countedFrom: "2026-12-25T06:00:00Z",
};

export type Job = { readonly name: string; readonly attempt: number; readonly started: number; readonly ended: number | null; readonly conclusion: string | null };
export type Run = { readonly url: string; readonly event: string; readonly jobsOfEveryAttempt: readonly Job[] };
export type Commit = { readonly sha: string; readonly landed: number; readonly runs: readonly Run[] };
export type OldestFirst<T> = readonly T[];

type Failure = { readonly name: string; readonly run: Run; readonly ended: number };
type Finding = { readonly commit: Commit; readonly tested: string | undefined; readonly since: OldestFirst<Commit> };
type Whole = { readonly url: string; readonly ended: number };
type Decision = { readonly name: "clear"; readonly tested: string | undefined } | ({ readonly name: "red"; readonly failures: readonly Failure[] } & Finding) | ({ readonly name: "untested" } & Finding);
export type State = Decision | { readonly name: "overdue"; readonly tested: string | undefined; readonly whole: Whole | undefined };

const failed: ReadonlySet<string | null> = new Set(["failure", "timed_out"]);

const latest = ({ jobsOfEveryAttempt }: Run, name: string): Job | undefined =>
  jobsOfEveryAttempt.filter((job) => job.name === name).reduce<Job | undefined>((newest, job) => (newest === undefined || job.attempt > newest.attempt ? job : newest), undefined);

const passedAll =
  ({ jobs }: Watched) =>
  (run: Run): boolean =>
    jobs.every((name) => latest(run, name)?.conclusion === "success");

const openFailures = (watched: Watched, { runs }: Commit): readonly Failure[] => {
  const passing = runs.filter(passedAll(watched));
  return runs.flatMap((run) =>
    watched.jobs.flatMap((name) =>
      run.jobsOfEveryAttempt
        .filter((job) => job.name === name && failed.has(job.conclusion) && !passing.some((pass) => (latest(pass, name)?.started ?? 0) > (job.ended ?? Infinity)))
        .map(({ ended }) => ({ name, run, ended: ended ?? Infinity })),
    ),
  );
};

const staysOpen =
  (watched: Watched, later: OldestFirst<Commit>) =>
  ({ name, ended }: Failure): boolean =>
    !later.some(({ runs }) => runs.some((pass) => passedAll(watched)(pass) && (pass.event !== "pull_request" || (latest(pass, name)?.started ?? 0) > ended)));

export const decide = (commits: OldestFirst<Commit>, now: number, watched = macosPackages): Decision => {
  const passed = passedAll(watched);
  const last = commits.findLastIndex(({ runs }) => runs.some(passed));
  const tested = commits[last]?.sha;
  for (const [index, commit] of commits.entries()) {
    const failures = index < last ? openFailures(watched, commit).filter(staysOpen(watched, commits.slice(index + 1))) : openFailures(watched, commit);
    if (failures.length > 0) return { name: "red", commit, failures, tested, since: commits.slice(last + 1) };
  }
  const since = commits.slice(last + 1);
  const [oldest] = since;
  return oldest !== undefined && now - oldest.landed > untestedAfter ? { name: "untested", commit: oldest, tested, since } : { name: "clear", tested };
};

const time = (value: unknown): number => {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  if (Number.isNaN(parsed)) throw new GitHubError(`GitHub returned ${String(value)} in place of a time.`);
  return parsed;
};

const text = (value: unknown, what: string): string => {
  if (typeof value !== "string") throw new GitHubError(`GitHub returned no ${what}.`);
  return value;
};

const id = (value: unknown, what: string): number => {
  if (typeof value !== "number") throw new GitHubError(`GitHub returned no ${what}.`);
  return value;
};

type Source = { readonly get: Get; readonly repo: string; readonly branch: string; readonly now: number; readonly watched: Watched };

const readRun = async ({ get, repo }: Source, run: unknown): Promise<Run> => {
  const jobs = await pages(get, `repos/${repo}/actions/runs/${id(field(run, "id"), "run id")}/jobs?filter=all&per_page=100`, (body) => field(body, "jobs"));
  return {
    url: text(field(run, "html_url"), "run link"),
    event: text(field(run, "event"), "event of a run"),
    jobsOfEveryAttempt: [...Map.groupBy(jobs, (job) => field(job, "run_attempt")).values()].flatMap(testedOnce).map((job): Job => {
      const conclusion = field(job, "conclusion") ?? null;
      return {
        name: text(field(job, "name"), "job name"),
        attempt: id(field(job, "run_attempt"), "attempt of a job"),
        started: time(field(job, "started_at")),
        ended: field(job, "completed_at") === null ? null : time(field(job, "completed_at")),
        conclusion: conclusion === null ? null : text(conclusion, "conclusion of a job"),
      };
    }),
  };
};

const runsUrl = ({ repo, watched }: Source): string => `repos/${repo}/actions/workflows/${watched.workflow}/runs`;

const readCommit = async (source: Source, listed: unknown, trains: Promise<readonly unknown[]>): Promise<Commit> => {
  const sha = text(field(listed, "sha"), "commit");
  const runs = (await pages(source.get, `${runsUrl(source)}?head_sha=${sha}&per_page=100`, (body) => field(body, "workflow_runs"))).filter((run) => field(run, "event") !== "pull_request");
  const tree = text(field(field(field(listed, "commit"), "tree"), "sha"), "tree");
  const train = await trainRunOn({ ...source, ...source.watched }, tree, trains);
  if (train !== undefined) runs.push(train);
  return { sha, landed: time(field(field(field(listed, "commit"), "committer"), "date")), runs: await Promise.all(runs.map((run) => readRun(source, run))) };
};

const searchLimit = 1000;

const firstPushed = async (source: Source): Promise<string | undefined> => {
  const url = `${runsUrl(source)}?event=push&branch=${source.branch}&per_page=1`;
  const count = id(field((await source.get(url)).body, "total_count"), "number of runs");
  if (count === 0) return undefined;
  const oldest = field((await source.get(`${url}&page=${Math.min(count, searchLimit)}`)).body, "workflow_runs");
  return text(field(Array.isArray(oldest) ? oldest[0] : undefined, "head_sha"), "commit of the oldest run");
};

const wholeEvents = ["schedule", "workflow_dispatch"] as const;

const newestRuns = async (source: Source, filter: string): Promise<readonly unknown[]> => {
  const listed = await Promise.all(wholeEvents.map(async (event) => field((await source.get(`${runsUrl(source)}?event=${event}&branch=${source.branch}&${filter}`)).body, "workflow_runs")));
  return listed.flatMap((runs): readonly unknown[] => (Array.isArray(runs) ? runs : []));
};

const lastWhole = async (source: Source): Promise<Whole | undefined> => {
  const runs = await Promise.all((await newestRuns(source, "status=success&per_page=1")).map((run) => readRun(source, run)));
  const whole = runs.filter(passedAll(source.watched)).map((run) => ({ url: run.url, ended: Math.max(...source.watched.jobs.map((name) => latest(run, name)?.ended ?? 0)) }));
  return whole.toSorted((a, b) => b.ended - a.ended)[0];
};

const wholeRuns = async (source: Source, read: OldestFirst<Commit>): Promise<OldestFirst<Commit>> => {
  const others = Map.groupBy(await newestRuns(source, "per_page=10"), (run) => text(field(run, "head_sha"), "commit of a run"));
  for (const { sha } of read) others.delete(sha);
  const commits = await Promise.all([...others].map(async ([sha, runs]): Promise<Commit> => ({ sha, landed: time(field(field(runs[0], "head_commit"), "timestamp")), runs: await Promise.all(runs.map((run) => readRun(source, run))) })));
  return [...commits, ...read].toSorted((a, b) => a.landed - b.landed);
};

export const readCommits = async (source: Source): Promise<OldestFirst<Commit>> => {
  const first = await firstPushed(source);
  const newestFirst: Commit[] = [];
  if (first === undefined) return newestFirst;
  const trains = endedTrainRuns({ ...source, ...source.watched });
  for (let next: string | undefined = `repos/${source.repo}/commits?sha=${source.branch}&per_page=100`; next !== undefined; ) {
    const page = await source.get(next);
    if (!Array.isArray(page.body)) throw new GitHubError(`GitHub returned no commits for ${source.branch}.`);
    for (const listed of page.body) {
      const commit = await readCommit(source, listed, trains);
      newestFirst.push(commit);
      if (commit.runs.some(passedAll(source.watched)) || commit.sha === first) return wholeRuns(source, newestFirst.toReversed());
    }
    next = page.next;
  }
  throw new GitHubError(`${source.branch} does not contain ${first}, the commit of its oldest release run.`);
};

const command = (repo: string, { workflow }: Watched): readonly string[] => ["Full run on the newest commit:", "", "```sh", `gh workflow run ${workflow} --repo ${repo} --ref main`, "```", ""];

export const issueBody = (state: Exclude<State, { readonly name: "clear" }>, repo: string, watched = macosPackages): string => {
  const link = (sha: string) => `[${sha.slice(0, 8)}](https://github.com/${repo}/commit/${sha})`;
  if (state.name === "overdue") {
    const last = state.whole === undefined ? "No full run has been green yet." : `The last one ended at ${new Date(state.whole.ended).toISOString()}: ${state.whole.url}`;
    return [`**No green full run** for more than 48 hours. ${last}`, "", `The nightly run of \`${watched.workflow}\` got no Mac, or GitHub did not start it. Merge PRs as before.`, "", ...command(repo, watched)].join("\n");
  }
  const heading =
    state.name === "red"
      ? [`**Red** since ${link(state.commit.sha)}.`, "", ...state.failures.map(({ name, run }) => `- \`${name}\` failed: ${run.url}`)]
      : [`**Untested** since ${link(state.commit.sha)}. More than 3 hours have passed without a full result of the ${watched.what}.`, "", ...state.commit.runs.map(({ url }) => `- ${url}`)];
  return [
    ...heading,
    "",
    state.tested === undefined ? "No commit has a full result yet." : `Last tested commit: ${link(state.tested)}.`,
    "",
    "Commits after it, oldest first:",
    "",
    ...(state.since.length === 0 ? ["- none"] : state.since.map(({ sha }) => `- ${link(sha)}`)),
    "",
    state.name === "red" ? watched.whenRed : watched.whenUntested,
    "",
    ...command(repo, watched),
  ].join("\n");
};

export const report = async ({ patch, post, countedFrom, ...source }: Source & { readonly post: Post; readonly patch: Post; readonly countedFrom: number }): Promise<State> => {
  const [commits, whole] = await Promise.all([readCommits(source), lastWhole(source)]);
  const decided = decide(commits, source.now, source.watched);
  const state: State = decided.name === "clear" && commits.length > 0 && source.now - Math.max(whole?.ended ?? 0, countedFrom) > wholeAfter ? { name: "overdue", tested: decided.tested, whole } : decided;
  const { get, repo, watched } = source;
  const open = (await pages(get, `repos/${repo}/issues?state=open&creator=${encodeURIComponent("github-actions[bot]")}&per_page=100`)).find((issue) => field(issue, "title") === watched.title && field(issue, "pull_request") === undefined);
  const url = open === undefined ? undefined : `repos/${repo}/issues/${id(field(open, "number"), "issue number")}`;
  if (state.name === "clear") {
    if (url !== undefined) await patch(url, { state: "closed", state_reason: "completed" });
    return state;
  }
  const body = issueBody(state, repo, watched);
  if (url === undefined) await post(`repos/${repo}/issues`, { title: watched.title, body });
  else if (field(open, "body") !== body) await patch(url, { body });
  return state;
};

if (import.meta.main) {
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root } = process.env;
  for (const watched of [macosPackages, macosTests]) {
    try {
      if (!token || !repo) throw new GitHubError("Set GH_TOKEN and GITHUB_REPOSITORY, as a job does.");
      const state = await report({ ...client(token, root), repo, branch: "main", now: Date.now(), countedFrom: Date.parse(watched.countedFrom), watched });
      console.log(workflowText(`${watched.title}: ${state.name}${"commit" in state ? ` since ${state.commit.sha}` : ""}, last tested commit: ${state.tested ?? "none"}`));
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      console.error(workflowText(`${watched.title}: ${error.message}`));
      process.exitCode = 1;
    }
  }
}
