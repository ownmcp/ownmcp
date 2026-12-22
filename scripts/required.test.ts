import { describe, expect, test } from "bun:test";
import { type Get, GitHubError } from "./github.ts";
import { type Check, ci, headOf, type Job, report, verdict } from "./required.ts";

const [expected] = ci.shapes;
const split = ["ubuntu-latest", "macos-latest", "windows-latest", "desktop ubuntu-latest", "desktop macos-latest", "desktop windows-latest", "desktop sessions ubuntu-24.04", "workflow lint"];
const oneWindowsJob = ["platform ubuntu-latest", "platform macos-latest", "windows-latest", "desktop windows-latest", "desktop sessions ubuntu-24.04", "workflow lint"];
const linuxApart = ["check ubuntu-latest", "desktop ubuntu-latest", "platform macos-latest", "check windows-latest", "browser windows-latest", "desktop windows-latest", "desktop sessions ubuntu-24.04", "workflow lint"];
const succeeded = (names: readonly string[]): readonly Job[] => names.map((name) => ({ name, conclusion: "success" }));
const passing = succeeded(expected);

describe("the verdict of ci", () => {
  test("passes when every expected job succeeded", () => {
    expect(verdict(ci, passing)).toEqual({ state: "success", summary: "The 7 jobs of .github/workflows/ci.yml succeeded." });
  });

  test.each([
    ["a failed job", passing.map((job) => (job.name === "desktop windows-latest" ? { ...job, conclusion: "failure" } : job)), "desktop windows-latest ended with failure."],
    ["a cancelled job", passing.map((job) => (job.name === "workflow lint" ? { ...job, conclusion: "cancelled" } : job)), "workflow lint ended with cancelled."],
    ["a skipped job", passing.map((job) => (job.name === "platform macos-latest" ? { ...job, conclusion: "skipped" } : job)), "platform macos-latest ended with skipped."],
    ...["platform ubuntu-latest", "platform macos-latest"].map((missing) => [`a run without ${missing}`, passing.filter((job) => job.name !== missing), `${missing} did not run.`] as const),
    ["a skipped sessions job", passing.map((job) => (job.name === "desktop sessions ubuntu-24.04" ? { ...job, conclusion: "skipped" } : job)), "desktop sessions ubuntu-24.04 ended with skipped."],
    ["a missing sessions job", passing.filter((job) => job.name !== "desktop sessions ubuntu-24.04"), "desktop sessions ubuntu-24.04 did not run."],
    ["a repeated job", [...passing, { name: "platform ubuntu-latest", conclusion: "success" }], "platform ubuntu-latest ran 2 times."],
    ["a job that main does not expect", [...passing, { name: "required", conclusion: "success" }], "holds the job required, which the verdict does not expect."],
  ])("fails on %s", (_, jobs, message) => {
    const result = verdict(ci, jobs);
    expect(result.state).toBe("failure");
    expect(result.summary).toContain(message);
  });

  test.each(["check windows-latest", "browser windows-latest"])("fails when %s is missing or red", (name) => {
    expect(verdict(ci, passing.filter((job) => job.name !== name))).toEqual({ state: "failure", summary: `${name} did not run.` });
    expect(verdict(ci, passing.map((job) => (job.name === name ? { ...job, conclusion: "failure" } : job)))).toEqual({ state: "failure", summary: `${name} ended with failure.` });
  });

  test("passes a run with two Linux jobs in place of the platform job", () => {
    expect(verdict(ci, succeeded(linuxApart))).toEqual({ state: "success", summary: "The 8 jobs of .github/workflows/ci.yml succeeded." });
  });

  test.each(["check ubuntu-latest", "desktop ubuntu-latest"])("fails when %s is missing or red", (name) => {
    const jobs = succeeded(linuxApart);
    expect(verdict(ci, jobs.filter((job) => job.name !== name))).toEqual({ state: "failure", summary: `${name} did not run.` });
    expect(verdict(ci, jobs.map((job) => (job.name === name ? { ...job, conclusion: "failure" } : job)))).toEqual({ state: "failure", summary: `${name} ended with failure.` });
  });

  test.each([
    ["the Linux check job beside the platform job", [...passing, { name: "check ubuntu-latest", conclusion: "success" }], "check ubuntu-latest"],
    ["one Windows job in place of the check and browser jobs", succeeded(oneWindowsJob), "check windows-latest did not run. browser windows-latest did not run."],
    ["one Windows job beside the check and browser jobs", [...passing, { name: "windows-latest", conclusion: "success" }], "holds the job windows-latest, which the verdict does not expect."],
    ["the split check and desktop jobs", succeeded(split), "check ubuntu-latest did not run. platform macos-latest did not run."],
    ["a split desktop job beside the platform jobs", [...passing, { name: "desktop macos-latest", conclusion: "success" }], "holds the job desktop macos-latest, which the verdict does not expect."],
    ["a split check job in place of a platform job", succeeded(expected.map((name) => (name === "platform macos-latest" ? "macos-latest" : name))), "platform macos-latest did not run."],
  ])("fails %s", (_, jobs, message) => {
    const result = verdict(ci, jobs);
    expect(result.state).toBe("failure");
    expect(result.summary).toContain(message);
  });

  test("passes a run only on a complete shape", () => {
    const only: Check = { ...ci, shapes: [["a", "b"], ["a", "c"]] };
    expect(verdict(only, succeeded(["a"])).state).toBe("failure");
    expect(verdict(only, succeeded(["a", "b", "c"])).state).toBe("failure");
    expect(verdict(only, succeeded(["a", "c"])).state).toBe("success");
  });
});

const head = "cf3d491018c5112192f5f4ba53c311c90213f064";
const runsUrl = (file: string) => `repos/ownmcp/ownmcp/actions/workflows/${file}/runs?head_sha=${head}&per_page=100`;

type Run = { readonly id: number; readonly status: string; readonly conclusion?: string; readonly path?: string; readonly head_sha?: string; readonly event?: string; readonly branch?: string; readonly repository?: string };
const runOf =
  (path: string) =>
  ({ id, status, conclusion = status === "completed" ? "success" : undefined, path: listed = path, head_sha = head, event = "pull_request", branch = event === "push" ? "main" : "feature", repository = "ownmcp/ownmcp" }: Run) => ({
    id,
    path: listed,
    head_sha,
    head_branch: branch,
    head_repository: { full_name: repository },
    status,
    conclusion: conclusion ?? null,
    event,
    run_attempt: 1,
    html_url: `https://github.com/ownmcp/ownmcp/actions/runs/${id}`,
  });
type Annotated = Job & { readonly annotations?: readonly unknown[] | null; readonly steps?: number };
const jobId = (run: number, index: number) => run * 100 + index + 1;
const jobsPage = (id: number, jobs: readonly Annotated[]) => ({ total_count: jobs.length, jobs: jobs.map(({ name, conclusion, steps = 0 }, index) => ({ id: jobId(id, index), run_id: id, run_attempt: 1, name, status: "completed", conclusion, steps: Array.from({ length: steps }, (_, step) => ({ name: `step ${step + 1}`, number: step + 1 })) })) });

const reviewed: readonly Job[] = [{ name: "dependency review", conclusion: "success" }];

const sessionsJob = ["desktop_sessions", "desktop sessions ubuntu-24.04"] as const;
const jobsBefore = [
  ["platform_linux", "platform ubuntu-latest"],
  ["platform_macos", "platform macos-latest"],
  ["check_windows", "check windows-latest"],
  ["browser_windows", "browser windows-latest"],
  ["desktop_windows", "desktop windows-latest"],
  ["workflow_lint", "workflow lint"],
] as const;
const workflowWith = (jobs: readonly (readonly [string, string])[]) =>
  `name: ci\n\non:\n  pull_request:\n  push:\n    branches: [main]\n\njobs:\n${jobs.map(([key, name]) => `  ${key}:\n    name: ${name}\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n`).join("")}`;
const ciBefore = workflowWith(jobsBefore);
const ciNow = workflowWith([...jobsBefore, sessionsJob]);
const ciSplit = workflowWith(split.map((name, index) => [`job_${index}`, name]));
const passingBefore = passing.filter((job) => job.name !== sessionsJob[1]);

const annotation = (level: string, message: string) => ({ path: ".github", blob_href: `https://github.com/ownmcp/ownmcp/blob/${head}/.github`, start_line: 1, start_column: null, end_line: 1, end_column: null, annotation_level: level, title: "", message, raw_details: "" });
const takenOver = annotation("failure", "Canceling since a higher priority waiting request for ci-245 exists");
const stopped = annotation("failure", "The operation was canceled.");
const cancelledBy = annotation("failure", "The run was canceled by @stickerdaniel.");
const capacity = annotation("notice", "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.");

const github = (runs: readonly Run[], jobs: Readonly<Record<number, readonly Annotated[]>> = {}, reviews: readonly Run[] = [{ id: 9, status: "completed" }], committedCi?: string, onMain = "ahead") => {
  const posted: unknown[] = [];
  const listed: Readonly<Record<string, readonly unknown[]>> = {
    [runsUrl("ci.yml")]: runs.map(runOf(".github/workflows/ci.yml")),
    [runsUrl("dependency-review.yml")]: reviews.map(runOf(".github/workflows/dependency-review.yml")),
  };
  const get: Get = async (url) => {
    const workflowRuns = listed[url];
    if (workflowRuns !== undefined) return { body: { total_count: workflowRuns.length, workflow_runs: workflowRuns }, next: undefined };
    if (url === `repos/ownmcp/ownmcp/compare/${head}...main?per_page=1`) return { body: { status: onMain, ahead_by: onMain === "ahead" ? 4 : 0, behind_by: onMain === "ahead" ? 0 : 1 }, next: undefined };
    if (committedCi !== undefined && url === `repos/ownmcp/ownmcp/contents/.github/workflows/ci.yml?ref=${head}`) {
      return { body: { type: "file", encoding: "base64", path: ".github/workflows/ci.yml", content: Buffer.from(committedCi).toString("base64").replace(/(.{60})/gu, "$1\n") }, next: undefined };
    }
    const check = Number(/^repos\/ownmcp\/ownmcp\/check-runs\/(\d+)\/annotations\?per_page=100$/u.exec(url)?.[1]);
    const notes = Object.entries(jobs).flatMap(([run, list]) => list.flatMap((job, index) => (jobId(Number(run), index) === check && job.annotations !== undefined ? [job.annotations] : [])))[0];
    if (notes === null) throw new GitHubError(`GitHub answered 503 for GET ${url}.`);
    if (notes !== undefined) return { body: notes, next: undefined };
    const id = Number(/^repos\/ownmcp\/ownmcp\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=100$/u.exec(url)?.[1]);
    const list = id === 9 && jobs[id] === undefined ? reviewed : jobs[id];
    if (list === undefined) throw new Error(`unexpected request ${url}`);
    return { body: jobsPage(id, list), next: undefined };
  };
  const post = async (url: string, body: unknown) => {
    posted.push({ url, body });
    return { id: 1 };
  };
  return { posted, run: () => report({ get, post, repo: "ownmcp/ownmcp", head, defaultBranch: "main" }) };
};

const status = (state: string, description: string, id?: number) => ({
  url: `repos/ownmcp/ownmcp/statuses/${head}`,
  body: { state, context: "required", description, ...(id ? { target_url: `https://github.com/ownmcp/ownmcp/actions/runs/${id}` } : {}) },
});

const bothPassed = ".github/workflows/ci.yml and .github/workflows/dependency-review.yml succeeded.";

describe("the status required on the head commit", () => {
  test("passes the head when the latest run of ci passed", async () => {
    const { posted, run } = github([{ id: 47484612816, status: "completed" }], { 47484612816: passing });
    await run();
    expect(posted).toEqual([status("success", bothPassed, 47484612816)]);
  });

  test("judges the latest run of the head, not an older one that finished later", async () => {
    const { posted, run } = github(
      [
        { id: 2, status: "completed" },
        { id: 1, status: "completed" },
      ],
      { 1: passing.map((job) => ({ ...job, conclusion: "cancelled" })), 2: passing },
    );
    await run();
    expect(posted).toEqual([status("success", bothPassed, 2)]);
  });

  const twin = 49780130388;
  const original = 49780129575;
  const cancelled = (notes: (index: number) => readonly unknown[] | null): readonly Annotated[] => expected.map((name, index) => ({ name, conclusion: "cancelled", annotations: notes(index) }));
  const twins = (jobs: readonly Annotated[], status = "completed") =>
    github(
      [
        { id: twin, status: "completed", conclusion: "cancelled" },
        { id: original, status },
      ],
      { [twin]: jobs, [original]: passing },
    );

  test("judges the run that a twin on the same head took over from, not the cancelled twin", async () => {
    const { posted, run } = twins(cancelled((index) => (index % 2 ? [takenOver, stopped] : [takenOver, capacity])));
    await run();
    expect(posted).toEqual([status("success", bothPassed, original)]);
  });

  test("judges the dependency review that a twin on the same head took over from", async () => {
    const [review, reviewTwin] = [49780129765, 49780130336];
    const { posted, run } = github(
      [{ id: original, status: "completed" }],
      { [original]: passing, [review]: reviewed, [reviewTwin]: [{ name: "dependency review", conclusion: "cancelled", annotations: [annotation("failure", "Canceling since a higher priority waiting request for dependency review-245 exists")] }] },
      [
        { id: reviewTwin, status: "completed", conclusion: "cancelled" },
        { id: review, status: "completed" },
      ],
    );
    await run();
    expect(posted).toEqual([status("success", bothPassed, original)]);
  });

  test("keeps the head pending while the run that a twin took over from still runs", async () => {
    const { posted, run } = twins(cancelled(() => [takenOver]), "in_progress");
    await run();
    expect(posted).toEqual([status("pending", `.github/workflows/ci.yml run ${original} is in_progress.`, original)]);
  });

  test.each([
    ["a person cancelled the latest run", cancelled(() => [cancelledBy, stopped])],
    ["a person cancelled one job of the latest run", cancelled((index) => (index === 0 ? [cancelledBy] : [takenOver]))],
    ["GitHub cancelled the latest run without a takeover", cancelled(() => [stopped])],
    ["GitHub withheld the annotations of the latest run", cancelled((index) => (index === 0 ? null : [takenOver]))],
    ["a job of the latest run ran steps before a twin took over", cancelled(() => [takenOver]).map((job, index) => (index === 0 ? { ...job, steps: 3 } : job))],
    ["a job of the latest run failed before a twin took over", cancelled(() => [takenOver]).map((job, index) => (index === 0 ? { name: job.name, conclusion: "failure" } : job))],
  ])("fails the head when %s", async (_, jobs) => {
    const { posted, run } = twins(jobs);
    await run();
    const [{ body }] = posted as [{ body: { state: string; target_url: string } }];
    expect(body).toMatchObject({ state: "failure", target_url: `https://github.com/ownmcp/ownmcp/actions/runs/${twin}` });
  });

  test("fails the head when a newer run took over its only run", async () => {
    const { posted, run } = github([{ id: twin, status: "completed", conclusion: "cancelled" }], { [twin]: cancelled(() => [takenOver]) });
    await run();
    const [{ body }] = posted as [{ body: { state: string } }];
    expect(body.state).toBe("failure");
  });

  test("passes a push to main on ci alone", async () => {
    const { posted, run } = github([{ id: 6, status: "completed", event: "push" }], { 6: passing }, [], ciNow);
    await run();
    expect(posted).toEqual([status("success", "The 7 jobs of .github/workflows/ci.yml succeeded.", 6)]);
  });

  test("keeps a pull request head pending until dependency review runs on it", async () => {
    const { posted, run } = github([{ id: 7, status: "completed" }], { 7: passing }, []);
    await run();
    expect(posted).toEqual([status("pending", ".github/workflows/dependency-review.yml has no run on this commit yet.")]);
  });

  test.each([
    ["failed", [{ name: "dependency review", conclusion: "failure" }], "dependency review ended with failure."],
    ["missing", [], "dependency review did not run."],
  ])("fails a pull request head whose dependency review %s", async (_, review, message) => {
    const { posted, run } = github([{ id: 8, status: "completed" }], { 8: passing, 9: review });
    await run();
    expect(posted).toEqual([status("failure", message, 9)]);
  });

  test("judges the latest dependency review of the head", async () => {
    const { posted, run } = github(
      [{ id: 8, status: "completed" }],
      { 8: passing, 9: [{ name: "dependency review", conclusion: "failure" }], 10: reviewed },
      [
        { id: 9, status: "completed" },
        { id: 10, status: "completed" },
      ],
    );
    await run();
    expect(posted).toEqual([status("success", bothPassed, 8)]);
  });

  test("keeps the head pending while its latest run of ci runs", async () => {
    const { posted, run } = github(
      [
        { id: 1, status: "completed" },
        { id: 2, status: "in_progress" },
      ],
      { 1: passing },
    );
    await run();
    expect(posted).toEqual([status("pending", ".github/workflows/ci.yml run 2 is in_progress.", 2)]);
  });

  test("keeps the head pending before ci starts on it", async () => {
    const { posted, run } = github([]);
    await run();
    expect(posted).toEqual([status("pending", ".github/workflows/ci.yml has no run on this commit yet.")]);
  });

  test("ignores a run of another workflow file or another commit", async () => {
    const { posted, run } = github([
      { id: 3, status: "completed", path: ".github/workflows/other.yml" },
      { id: 4, status: "completed", head_sha: "older" },
    ]);
    await run();
    expect(posted).toEqual([status("pending", ".github/workflows/ci.yml has no run on this commit yet.")]);
  });

  test("shortens a long failure to the length GitHub accepts", async () => {
    const { posted, run } = github([{ id: 5, status: "completed" }], { 5: passing.map((job) => ({ ...job, conclusion: "failure" })) });
    await run();
    const [{ body }] = posted as [{ body: { state: string; description: string } }];
    expect(body.state).toBe("failure");
    expect(body.description).toHaveLength(140);
  });

  test("judges an older main commit by the jobs of its own ci.yml after main adds a job", async () => {
    const { posted, run } = github([{ id: 11, status: "completed", event: "push" }], { 11: passingBefore }, [], ciBefore);
    await run();
    expect(posted).toEqual([status("success", "The 6 jobs of .github/workflows/ci.yml succeeded.", 11)]);
  });

  test("fails a main commit whose run lacks a job of its own ci.yml", async () => {
    const { posted, run } = github([{ id: 12, status: "completed", event: "push" }], { 12: passingBefore }, [], ciNow);
    await run();
    expect(posted).toEqual([status("failure", "desktop sessions ubuntu-24.04 did not run.", 12)]);
  });

  test.each([
    ["a pull request", {}],
    ["a push to another branch", { event: "push", branch: "feature" }],
    ["a push from another repository", { event: "push", repository: "fork/ownmcp" }],
  ])("judges %s by the jobs main expects", async (_, run13) => {
    const { posted, run } = github([{ id: 13, status: "completed", ...run13 }], { 13: passingBefore });
    await run();
    expect(posted).toEqual([status("failure", "desktop sessions ubuntu-24.04 did not run.", 13)]);
  });

  test.each(["identical", "ahead"])("judges a commit by its own ci.yml when main is %s", async (onMain) => {
    const { posted, run } = github([{ id: 15, status: "completed", event: "push" }], { 15: passingBefore }, [], ciBefore, onMain);
    await run();
    expect(posted).toEqual([status("success", "The 6 jobs of .github/workflows/ci.yml succeeded.", 15)]);
  });

  test.each(["behind", "diverged"])("judges a push named main by the jobs main expects when main is %s", async (onMain) => {
    const { posted, run } = github([{ id: 16, status: "completed", event: "push" }], { 16: passingBefore }, [], ciBefore, onMain);
    await run();
    expect(posted).toEqual([status("failure", "desktop sessions ubuntu-24.04 did not run.", 16)]);
  });

  test.each([
    ["passes", "its split jobs", "success", succeeded(split)],
    ["fails", "the platform jobs", "failure", passing],
  ])("%s a main commit with a split ci.yml that ran %s", async (_, __, state, jobs) => {
    const { posted, run } = github([{ id: 17, status: "completed", event: "push" }], { 17: jobs }, [], ciSplit);
    await run();
    const [{ body }] = posted as [{ body: { state: string } }];
    expect(body.state).toBe(state);
  });

  test("refuses a main commit whose ci.yml names a job with an expression", async () => {
    const { run } = github([{ id: 14, status: "completed", event: "push" }], { 14: passing }, [], workflowWith([["check", "${{ matrix.os }}"]]));
    await expect(run()).rejects.toThrow("The job check has no static name.");
  });

  test("reads the head commit of the workflow run event", () => {
    expect(headOf({ action: "completed", workflow_run: { id: 47484612816, path: ".github/workflows/ci.yml", head_sha: head } })).toBe(head);
    expect(() => headOf({ action: "completed" })).toThrow("holds no workflow run");
  });
});
