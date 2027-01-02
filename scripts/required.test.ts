import { describe, expect, test } from "bun:test";
import { field, type Get, GitHubError } from "./github.ts";
import { type Check, ci, dependencyReview, headOf, type Job, packages, platform, report, verdict } from "./required.ts";

const expected = ci.jobs;
const split = ["ubuntu-latest", "macos-latest", "windows-latest", "desktop ubuntu-latest", "desktop macos-latest", "desktop windows-latest", "desktop sessions ubuntu-24.04", "workflow lint"];
const oneWindowsJob = ["platform ubuntu-latest", "platform macos-latest", "windows-latest", "desktop windows-latest", "desktop sessions ubuntu-24.04", "workflow lint"];
const oneLinuxJob = ["platform ubuntu-latest", "platform macos-latest", "check windows-latest", "browser windows-latest", "desktop windows-latest", "desktop sessions ubuntu-24.04", "workflow lint"];
const succeeded = (names: readonly string[]): readonly Job[] => names.map((name) => ({ name, conclusion: "success" }));
const passing = succeeded(expected);

describe("the verdict of ci", () => {
  test("passes when every expected job succeeded", () => {
    expect(verdict(ci, passing)).toEqual({ state: "success", summary: "The 13 jobs of .github/workflows/ci.yml succeeded." });
  });

  test.each([
    ["a failed job", passing.map((job) => (job.name === "desktop windows-latest" ? { ...job, conclusion: "failure" } : job)), "desktop windows-latest ended with failure."],
    ["a cancelled job", passing.map((job) => (job.name === "workflow lint" ? { ...job, conclusion: "cancelled" } : job)), "workflow lint ended with cancelled."],
    ["a skipped job", passing.map((job) => (job.name === "platform macos-latest" ? { ...job, conclusion: "skipped" } : job)), "platform macos-latest ended with skipped."],
    ...["check ubuntu-latest", "desktop ubuntu-latest", "platform macos-latest"].map((missing) => [`a run without ${missing}`, passing.filter((job) => job.name !== missing), `${missing} did not run.`] as const),
    ["a skipped sessions job", passing.map((job) => (job.name === "desktop sessions ubuntu-24.04" ? { ...job, conclusion: "skipped" } : job)), "desktop sessions ubuntu-24.04 ended with skipped."],
    ["a missing sessions job", passing.filter((job) => job.name !== "desktop sessions ubuntu-24.04"), "desktop sessions ubuntu-24.04 did not run."],
    ["a repeated job", [...passing, { name: "check ubuntu-latest", conclusion: "success" }], "check ubuntu-latest ran 2 times."],
    ["a job that main does not expect", [...passing, { name: "required", conclusion: "success" }], "holds the job required, which the verdict does not expect."],
  ])("fails on %s", (_, jobs, message) => {
    const result = verdict(ci, jobs);
    expect(result.state).toBe("failure");
    expect(result.summary).toContain(message);
  });

  test.each(["check ubuntu-latest", "browser ubuntu-latest", "desktop ubuntu-latest", "check windows-latest", "browser windows-latest", "test:bridge-conformance"])("fails when %s is missing, red or skipped", (name) => {
    expect(verdict(ci, passing.filter((job) => job.name !== name))).toEqual({ state: "failure", summary: `${name} did not run.` });
    for (const conclusion of ["failure", "skipped"]) expect(verdict(ci, passing.map((job) => (job.name === name ? { ...job, conclusion } : job)))).toEqual({ state: "failure", summary: `${name} ended with ${conclusion}.` });
  });

  test.each([
    ["one Linux job in place of the check, browser and desktop jobs", succeeded(oneLinuxJob), "check ubuntu-latest did not run. browser ubuntu-latest did not run. desktop ubuntu-latest did not run."],
    ["one Linux job beside the check, browser and desktop jobs", [...passing, { name: "platform ubuntu-latest", conclusion: "success" }], "holds the job platform ubuntu-latest, which the verdict does not expect."],
    ["one Windows job in place of the check and browser jobs", succeeded(oneWindowsJob), "check windows-latest did not run. browser windows-latest did not run."],
    ["one Windows job beside the check and browser jobs", [...passing, { name: "windows-latest", conclusion: "success" }], "holds the job windows-latest, which the verdict does not expect."],
    ["the split check and desktop jobs", succeeded(split), "check ubuntu-latest did not run. browser ubuntu-latest did not run. recorder ubuntu-latest did not run. platform macos-latest did not run."],
    ["a split desktop job beside the platform jobs", [...passing, { name: "desktop macos-latest", conclusion: "success" }], "holds the job desktop macos-latest, which the verdict does not expect."],
    ["a split check job in place of a platform job", succeeded(expected.map((name) => (name === "platform macos-latest" ? "macos-latest" : name))), "platform macos-latest did not run."],
  ])("fails %s", (_, jobs, message) => {
    const result = verdict(ci, jobs);
    expect(result.state).toBe("failure");
    expect(result.summary).toContain(message);
  });
});

const head = "cf3d491018c5112192f5f4ba53c311c90213f064";
const runsUrl = (file: string) => `repos/ownmcp/ownmcp/actions/workflows/${file}/runs?head_sha=${head}&per_page=100`;

type Run = { readonly id: number; readonly status: string; readonly path?: string; readonly head_sha?: string } & { readonly [Key in "conclusion" | "event" | "branch" | "repository"]?: string | undefined };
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

const conclude = (jobs: readonly Job[], name: string, conclusion: string) => jobs.map((job) => (job.name === name ? { ...job, conclusion } : job));
const recorder = ["recorder ubuntu-latest", "recorder macos-latest", "recorder windows-latest"];
const leftToTrain = conclude(conclude(passing, "platform macos-latest", "skipped"), "recorder macos-latest", "skipped");
const inPlatform = "platform / platform macos-latest";
const ranApart = [...succeeded(platform.jobs), ...expected.filter((name) => !platform.jobs.includes(`platform / ${name}`)).map((name) => ({ name: `platform / ${name}`, conclusion: "skipped" }))];
const cacheJob = "platform / caches / platform macos-latest";
const testedBefore: readonly Job[] = [{ name: "tested tree", conclusion: "success" }, { name: "platform", conclusion: "skipped" }];

const sessionsJob = ["desktop_sessions", "desktop sessions ubuntu-24.04"] as const;
const jobsBefore = [
  ["check_linux", "check ubuntu-latest"],
  ["browser_linux", "browser ubuntu-latest"],
  ["desktop_linux", "desktop ubuntu-latest"],
  ["platform_macos", "platform macos-latest"],
  ["check_windows", "check windows-latest"],
  ["browser_windows", "browser windows-latest"],
  ["desktop_windows", "desktop windows-latest"],
  ["workflow_lint", "workflow lint"],
  ["bridge_conformance", "test:bridge-conformance"],
] as const;
const workflowWith = (jobs: readonly (readonly [string, string])[]) =>
  `name: ci\n\non:\n  pull_request:\n  push:\n    branches: [main]\n\njobs:\n${jobs.map(([key, name]) => `  ${key}:\n    name: ${name}\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n`).join("")}`;
const ciBefore = workflowWith(jobsBefore);
const ciWithoutRecorder = workflowWith([...jobsBefore, sessionsJob]);
const ciNow = workflowWith([...jobsBefore, sessionsJob, ["recorder_linux", "recorder ubuntu-latest"], ["recorder_windows", "recorder windows-latest"], ["recorder_macos", "recorder macos-latest"]]);
const ciSplit = workflowWith(split.map((name, index) => [`job_${index}`, name]));
const passingBefore = passing.filter(({ name }) => name !== sessionsJob[1] && !recorder.includes(name));

const annotation = (level: string, message: string) => ({ path: ".github", blob_href: `https://github.com/ownmcp/ownmcp/blob/${head}/.github`, start_line: 1, start_column: null, end_line: 1, end_column: null, annotation_level: level, title: "", message, raw_details: "" });
const takenOver = annotation("failure", "Canceling since a higher priority waiting request for ci-245 exists");
const stopped = annotation("failure", "The operation was canceled.");
const cancelledBy = annotation("failure", "The run was canceled by @stickerdaniel.");
const capacity = annotation("notice", "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.");

const github = (runs: readonly Run[], jobs: Readonly<Record<number, readonly Annotated[]>> = {}, reviews: readonly Run[] = [{ id: 9, status: "completed" }], committedCi?: string, onMain = "ahead", platforms: readonly Run[] = []) => {
  const posted: unknown[] = [];
  const listed: Readonly<Record<string, readonly unknown[]>> = {
    [runsUrl("ci.yml")]: runs.map(runOf(".github/workflows/ci.yml")),
    [runsUrl("dependency-review.yml")]: reviews.map(runOf(".github/workflows/dependency-review.yml")),
    [runsUrl("platform.yml")]: platforms.map(runOf(platform.workflow)),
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
  return { posted, run: () => report({ get, post, repo: "ownmcp/ownmcp", defaultBranch: "main", members: async (train) => Promise.reject(new Error(`unexpected train ${train}`)) }, head) };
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
    expect(posted).toEqual([status("success", "The 13 jobs of .github/workflows/ci.yml succeeded.", 6)]);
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
    expect(posted).toEqual([status("success", "The 9 jobs of .github/workflows/ci.yml succeeded.", 11)]);
  });

  test("fails a main commit whose run lacks a job of its own ci.yml", async () => {
    const { posted, run } = github([{ id: 12, status: "completed", event: "push" }], { 12: passingBefore }, [], ciWithoutRecorder);
    await run();
    expect(posted).toEqual([status("failure", "desktop sessions ubuntu-24.04 did not run.", 12)]);
  });

  test.each([
    ["a pull request", {}],
    ["a push to another branch", { event: "push", branch: "feature" }],
    ["a push from another repository", { event: "push", repository: "fork/ownmcp" }],
  ])("judges %s by the jobs main expects", async (_, run13) => {
    const { posted, run } = github([{ id: 13, status: "completed", ...run13 }], { 13: passing.filter(({ name }) => name !== sessionsJob[1]) });
    await run();
    expect(posted).toEqual([status("failure", "desktop sessions ubuntu-24.04 did not run.", 13)]);
  });

  test.each<[string, readonly Job[], string, string]>([
    ["passes a main commit after macOS passed in its own workflow", ranApart, "success", "The 13 jobs of .github/workflows/ci.yml succeeded."],
    ["passes a main commit whose tree a train had tested", testedBefore, "success", "The 13 jobs of .github/workflows/ci.yml succeeded."],
    ["passes a main commit whose Mac filled the caches after a tested tree", [...testedBefore, ...succeeded([cacheJob]), { name: "platform / caches / recorder macos-latest", conclusion: "skipped" }], "success", "The 13 jobs of .github/workflows/ci.yml succeeded."],
    ["fails a main commit whose Mac could not fill the caches", [...testedBefore, { name: cacheJob, conclusion: "failure" }], "failure", `.github/workflows/platform.yml holds the job ${cacheJob}, which the verdict does not expect.`],
    ["fails a main commit whose Mac filled the caches without a tested tree", succeeded(["tested tree", cacheJob]), "failure", `${inPlatform} did not run. platform / recorder macos-latest did not run.`],
    ["fails a main commit with a red Mac in its own workflow", conclude(ranApart, inPlatform, "failure"), "failure", `${inPlatform} ended with failure.`],
    ["fails a main commit whose macOS workflow was cancelled", conclude(testedBefore, "platform", "cancelled"), "failure", `${inPlatform} did not run. platform / recorder macos-latest did not run. .github/workflows/platform.yml holds the job ...`],
    ["fails a main commit whose recorder on macOS is red", conclude(ranApart, "platform / recorder macos-latest", "failure"), "failure", "platform / recorder macos-latest ended with failure."],
    ["fails a main commit whose recorder on macOS is missing", ranApart.filter(({ name }) => name !== "platform / recorder macos-latest"), "failure", "platform / recorder macos-latest did not run."],
    ["fails a main commit whose question for a tested tree is red", conclude(testedBefore, "tested tree", "failure"), "failure", "tested tree ended with failure."],
  ])("%s", async (_, jobs, state, summary) => {
    const { posted, run } = github([{ id: 18, status: "completed", event: "push" }], { 18: leftToTrain, 19: jobs }, [], ciNow, "ahead", [{ id: 19, status: "completed", event: "push" }]);
    await run();
    expect(posted).toMatchObject([{ body: { state, description: summary } }]);
  });

  test("asks an older main commit for no recorder after main adds one", async () => {
    const before = (jobs: readonly Job[]) => jobs.filter(({ name }) => !name.includes("recorder"));
    const { posted, run } = github([{ id: 18, status: "completed", event: "push" }], { 18: before(leftToTrain), 19: before(ranApart) }, [], ciWithoutRecorder, "ahead", [{ id: 19, status: "completed", event: "push" }]);
    await run();
    expect(posted).toEqual([status("success", "The 10 jobs of .github/workflows/ci.yml succeeded.", 18)]);
  });

  test("judges a main commit by its push while the nightly run of the same commit runs", async () => {
    const { posted, run } = github([{ id: 18, status: "completed", event: "push" }], { 18: leftToTrain, 19: ranApart }, [], ciNow, "ahead", [
      { id: 20, status: "in_progress", event: "schedule", branch: "main" },
      { id: 19, status: "completed", event: "push" },
    ]);
    await run();
    expect(posted).toMatchObject([{ body: { state: "success" } }]);
  });

  test("keeps a main commit pending until macOS has a run", async () => {
    const { posted, run } = github([{ id: 18, status: "completed", event: "push" }], { 18: leftToTrain }, [], ciNow);
    await run();
    expect(posted).toEqual([status("pending", ".github/workflows/platform.yml has no run on this commit yet.")]);
  });

  test.each(["identical", "ahead"])("judges a commit by its own ci.yml when main is %s", async (onMain) => {
    const { posted, run } = github([{ id: 15, status: "completed", event: "push" }], { 15: passingBefore }, [], ciBefore, onMain);
    await run();
    expect(posted).toEqual([status("success", "The 9 jobs of .github/workflows/ci.yml succeeded.", 15)]);
  });

  test.each(["behind", "diverged"])("judges a push named main by the jobs main expects when main is %s", async (onMain) => {
    const { posted, run } = github([{ id: 16, status: "completed", event: "push" }], { 16: passing.filter(({ name }) => name !== sessionsJob[1]) }, [], ciBefore, onMain);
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

describe("the status required on a head that leaves macOS to a train", () => {
  const member = "1f0c7de06a3b4c5d8e9f00112233445566778899";
  const other = "2a1b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
  const oldHead = "3b2c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e";
  const train = "4c3d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f";
  const newerTrain = "5d4e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70";

  type Result = { readonly status?: string; readonly conclusion?: string; readonly event?: string; readonly branch?: string; readonly repository?: string; readonly jobs?: readonly Job[] };
  type Commit = { readonly [Key in "ci" | "twin" | "review" | "release" | "platform" | "platformTwin"]?: Result | undefined };
  type Pull = { readonly number: number; readonly head: string; readonly branch: string; readonly repository?: string };

  const waiting: Commit = { ci: { jobs: leftToTrain }, review: { jobs: reviewed } };
  const packaged = succeeded(packages.jobs);
  const tested = (changes: Commit = {}): Commit => ({ ci: { branch: "train/1", jobs: passing }, review: { branch: "train/1", jobs: reviewed }, release: { branch: "train/1", jobs: packaged }, ...changes });
  const openTrain: Pull = { number: 440, head: train, branch: "train/1" };

  type Status = { readonly context: string; readonly state: string; readonly description: string; readonly target_url: string; readonly creator: { readonly login: string; readonly type: string } };

  const evaluate = async (commits: Readonly<Record<string, Commit>>, pulls: readonly Pull[], held: Readonly<Record<string, readonly string[] | undefined>>, on = member, statuses: Readonly<Record<string, readonly Status[]>> = {}, asked: string[] = [], emptyAnswers: Readonly<Record<string, number>> = {}) => {
    const files = [["ci.yml", "ci"], ["ci.yml", "twin"], ["dependency-review.yml", "review"], ["release.yml", "release"], ["platform.yml", "platform"], ["platform.yml", "platformTwin"]] as const;
    const runs = Object.entries(commits).flatMap(([sha, commit]) => files.flatMap(([file, key]) => (commit[key] ? [{ sha, file, result: commit[key] }] : [])));
    const get: Get = async (url) => {
      asked.push(url);
      const status = /^repos\/ownmcp\/ownmcp\/commits\/([0-9a-f]{40})\/statuses\?per_page=100$/u.exec(url)?.[1];
      if (status !== undefined) return { body: statuses[status] ?? [], next: undefined };
      if (url === "repos/ownmcp/ownmcp/pulls?state=open&base=main&per_page=100") {
        return { body: pulls.map(({ number, head: sha, branch, repository = "ownmcp/ownmcp" }) => ({ number, state: "open", draft: true, head: { ref: branch, sha, repo: { full_name: repository } }, base: { ref: "main" } })), next: undefined };
      }
      const [, file, sha] = /^repos\/ownmcp\/ownmcp\/actions\/workflows\/([a-z-]+\.yml)\/runs\?head_sha=([0-9a-f]{40})&per_page=100$/u.exec(url) ?? [];
      if (file !== undefined) {
        const answered = asked.filter((earlier) => earlier === url).length;
        if (answered <= (emptyAnswers[sha ?? ""] ?? 0)) return { body: { total_count: 0, workflow_runs: [] }, next: undefined };
        const listed = runs.flatMap(({ result: { status = "completed", conclusion, event, branch, repository }, ...run }, index) =>
          run.file === file && run.sha === sha ? [runOf(`.github/workflows/${file}`)({ id: index + 1, status, conclusion, event, branch, repository, head_sha: sha })] : [],
        );
        return { body: { total_count: listed.length, workflow_runs: listed }, next: undefined };
      }
      if (/^repos\/ownmcp\/ownmcp\/check-runs\/\d+\/annotations\?per_page=100$/u.test(url)) return { body: [takenOver], next: undefined };
      const id = Number(/^repos\/ownmcp\/ownmcp\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=100$/u.exec(url)?.[1]);
      const jobs = runs[id - 1]?.result.jobs;
      if (jobs === undefined) throw new Error(`unexpected request ${url}`);
      return { body: jobsPage(id, jobs), next: undefined };
    };
    const posted: { readonly url: string; readonly body: unknown }[] = [];
    const post = async (url: string, body: unknown) => posted.push({ url, body });
    const { state, summary } = await report({ get, post, repo: "ownmcp/ownmcp", defaultBranch: "main", members: async (sha) => held[sha] }, on);
    expect(posted).toMatchObject([{ url: `repos/ownmcp/ownmcp/statuses/${on}`, body: { state, context: "required" } }]);
    return { state, summary };
  };

  const green = { [member]: waiting, [other]: waiting, [train]: tested() };
  const holdsBoth = { [train]: [member, other] };

  test("passes each head that a green train holds", async () => {
    for (const head of [member, other]) expect(await evaluate(green, [openTrain], holdsBoth, head)).toEqual({ state: "success", summary: "Train #440: ci, dependency review and release succeeded on 2 pull requests." });
  });

  const status = (state: string, context = "required", creator = { login: "github-actions[bot]", type: "Bot" }): Status => ({ context, state, creator, description: "ci, dependency review and release succeeded on 2 pull requests.", target_url: "https://github.com/ownmcp/ownmcp/actions/runs/3" });

  test("takes the verdict that the train already has", async () => {
    const asked: string[] = [];
    expect(await evaluate(green, [openTrain], holdsBoth, member, { [train]: [status("success", "changelog"), status("success"), status("pending")] }, asked)).toEqual({ state: "success", summary: "Train #440: ci, dependency review and release succeeded on 2 pull requests." });
    expect(asked).toHaveLength(6);
  });

  test.each([
    ["the train got a new head after its verdict", newerTrain, { [newerTrain]: [member, other] }, { [newerTrain]: tested({ ci: { branch: "train/1", status: "in_progress" } }) }, "Train #440: .github/workflows/ci.yml run 8 is in_progress."],
    ["the new head of the train lacks it", newerTrain, { [newerTrain]: [other] }, {}, "This head waits for a train."],
    ["the train with the verdict never held it", train, { [train]: [other] }, {}, "This head waits for a train."],
  ] as const)("keeps the head pending when %s", async (_, head, held, commits, summary) => {
    expect(await evaluate({ ...green, ...commits }, [{ ...openTrain, head }], { ...holdsBoth, ...held }, member, { [train]: [status("success")] })).toEqual({ state: "pending", summary });
  });

  test.each<[string, readonly Status[]]>([
    ["is pending", [status("pending")]],
    ["is red", [status("failure")]],
    ["was green before it turned red", [status("failure"), status("success")]],
    ["was green before it started again", [status("pending"), status("success")]],
    ["is green in another context", [status("success", "changelog")]],
    ["is green by the hand of a person", [status("success", "required", { login: "stickerdaniel", type: "User" })]],
    ["is green by the hand of a person after a red verdict", [status("success", "required", { login: "stickerdaniel", type: "User" }), status("failure")]],
    ["is green by another app", [status("success", "required", { login: "other[bot]", type: "Bot" })]],
  ])("judges the train itself when its status %s", async (_, earlier) => {
    const red = tested({ ci: { branch: "train/1", jobs: conclude(passing, "check ubuntu-latest", "failure") } });
    expect(await evaluate({ ...green, [train]: red }, [openTrain], holdsBoth, member, { [train]: earlier })).toEqual({ state: "failure", summary: "Train #440: check ubuntu-latest ended with failure." });
    expect((await evaluate(green, [openTrain], holdsBoth, member, { [train]: earlier })).state).toBe("success");
  });

  test("passes the train itself", async () => {
    expect((await evaluate(green, [openTrain], holdsBoth, train)).state).toBe("success");
  });

  test.each([
    ["passes the head on the run that a cancelled twin without a Mac took over from", "cancelled", "success"],
    ["fails the head on a newer run without a Mac that is red", "failure", "failure"],
  ])("%s", async (_, conclusion, state) => {
    const twin = { conclusion, jobs: leftToTrain.map((job) => (job.conclusion === "skipped" ? job : { ...job, conclusion })) };
    expect((await evaluate({ ...green, [member]: { ...waiting, twin } }, [openTrain], holdsBoth)).state).toBe(state as "failure");
  });

  test("passes the members of a train that changes no input of the macOS packages", async () => {
    const unchanged = conclude(conclude(packaged, "package macos-latest", "skipped"), "update drill macos-latest", "skipped");
    expect((await evaluate({ ...green, [train]: tested({ release: { branch: "train/1", jobs: unchanged } }) }, [openTrain], holdsBoth)).state).toBe("success");
  });

  test("passes the others after one member landed or got a new head", async () => {
    expect((await evaluate({ ...green, [oldHead]: waiting }, [openTrain], { [train]: [oldHead, member] })).state).toBe("success");
  });

  test.each([
    ["no train is open", [], holdsBoth],
    ["the open train holds other heads only", [openTrain], { [train]: [other, oldHead] }],
    ["the train is not made of clean merges alone", [openTrain], { [train]: undefined }],
    ["the train is on a branch without the prefix", [{ ...openTrain, branch: "feat/train/1" }], holdsBoth],
    ["the train is in a fork", [{ ...openTrain, repository: "fork/ownmcp" }], holdsBoth],
  ] as const)("keeps the head pending while %s", async (_, pulls, held) => {
    expect(await evaluate(green, pulls, held)).toEqual({ state: "pending", summary: "This head waits for a train." });
  });

  test.each<[string, Commit, string, string]>([
    ["a red Mac", { ci: { branch: "train/1", jobs: conclude(passing, "platform macos-latest", "failure") } }, "failure", "Train #440: platform macos-latest ended with failure."],
    ["a lost Mac", { ci: { branch: "train/1", jobs: conclude(passing, "platform macos-latest", "cancelled") } }, "failure", "Train #440: platform macos-latest ended with cancelled."],
    ["a skipped Mac and no other run of it", { ci: { branch: "train/1", jobs: leftToTrain } }, "pending", "Train #440: .github/workflows/platform.yml has no run on this commit yet."],
    ["a red Linux job", { ci: { branch: "train/1", jobs: conclude(passing, "check ubuntu-latest", "failure") } }, "failure", "Train #440: check ubuntu-latest ended with failure."],
    ["a red dependency review", { review: { branch: "train/1", jobs: [{ name: "dependency review", conclusion: "failure" }] } }, "failure", "Train #440: dependency review ended with failure."],
    ["red packages", { release: { branch: "train/1", conclusion: "failure", jobs: conclude(packaged, "package macos-latest", "failure") } }, "failure", "Train #440: package macos-latest ended with failure."],
    ["a lost package", { release: { branch: "train/1", jobs: conclude(packaged, "package macos-latest", "cancelled") } }, "failure", "Train #440: package macos-latest ended with cancelled."],
    ["a skipped negative job", { release: { branch: "train/1", jobs: conclude(packaged, "negative ubuntu-latest", "skipped") } }, "failure", "Train #440: negative ubuntu-latest ended with skipped."],
    ["packages without Windows", { release: { branch: "train/1", jobs: conclude(packaged, "package windows-latest", "skipped") } }, "failure", "Train #440: package windows-latest ended with skipped."],
    ["a red update drill on Windows", { release: { branch: "train/1", jobs: conclude(packaged, "update drill windows-latest", "failure") } }, "failure", "Train #440: update drill windows-latest ended with failure."],
    ["a skipped update drill on Linux", { release: { branch: "train/1", jobs: conclude(packaged, "update drill ubuntu-latest", "skipped") } }, "failure", "Train #440: update drill ubuntu-latest ended with skipped."],
    ["packages without the update drill on Windows", { release: { branch: "train/1", jobs: packaged.filter(({ name }) => name !== "update drill windows-latest") } }, "failure", "Train #440: update drill windows-latest did not run."],
    ["packages that lack a job", { release: { branch: "train/1", jobs: packaged.filter(({ name }) => name !== "negative ubuntu-latest") } }, "failure", "Train #440: negative ubuntu-latest did not run."],
    ["packages that still run", { release: { branch: "train/1", status: "in_progress" } }, "pending", "Train #440: .github/workflows/release.yml run 5 is in_progress."],
    ["no run of the packages", { release: undefined }, "pending", "Train #440: .github/workflows/release.yml has no run on this commit yet."],
    ["packages of a manual run only", { release: { branch: "train/1", event: "workflow_dispatch" } }, "pending", "Train #440: .github/workflows/release.yml has no run on this commit yet."],
    ["a ci run that still runs", { ci: { branch: "train/1", status: "in_progress" } }, "pending", "Train #440: .github/workflows/ci.yml run 3 is in_progress."],
  ])("holds the head back on a train with %s", async (_, changes, state, summary) => {
    expect(await evaluate({ [member]: waiting, [train]: tested(changes) }, [openTrain], { [train]: [member] })).toEqual({ state: state as "failure", summary });
  });

  const macRecorder = "platform / recorder macos-latest";
  const onMac = [...ranApart, { name: "platform 2 / recorder macos-latest", conclusion: "skipped" }];
  const onTrain = (jobs: readonly Job[], apart: readonly Job[]) => evaluate({ [member]: waiting, [train]: tested({ ci: { branch: "train/1", jobs }, platform: { branch: "train/1", jobs: apart } }) }, [openTrain], { [train]: [member] });

  test("passes a train whose recorder ran on each system", async () => {
    expect((await onTrain(leftToTrain, onMac)).state).toBe("success");
  });

  type Red = [name: string, jobs: readonly Job[], apart: readonly Job[], problem: string];
  test.each<Red>([
    ...recorder.map((name): Red => [`without ${name}`, leftToTrain.filter((job) => job.name !== name), onMac, `${name} did not run.`]),
    ...recorder.map((name): Red => [`with ${name} alone`, leftToTrain.filter((job) => job.name === name || !recorder.includes(job.name)), onMac, recorder.filter((other) => other !== name).map((other) => `${other} did not run.`).join(" ")]),
    ["without a recorder", leftToTrain.filter(({ name }) => !recorder.includes(name)), onMac, recorder.map((name) => `${name} did not run.`).join(" ")],
    ...recorder.filter((name) => !name.includes("macos")).flatMap((name) => ["skipped", "failure", "cancelled"].map((conclusion): Red => [`whose ${name} ended with ${conclusion}`, conclude(leftToTrain, name, conclusion), onMac, `${name} ended with ${conclusion}.`])),
    ...["skipped", "failure", "cancelled"].map((conclusion): Red => [`whose recorder on macOS ended with ${conclusion}`, leftToTrain, conclude(onMac, macRecorder, conclusion), `${macRecorder} ended with ${conclusion}.`]),
    ["whose recorder on macOS is missing", leftToTrain, onMac.filter(({ name }) => name !== macRecorder), `${macRecorder} did not run.`],
    ["with a fourth recorder job", [...leftToTrain, { name: "recorder windows-11-arm", conclusion: "success" }], onMac, ".github/workflows/ci.yml holds the job recorder windows-11-arm, which the verdict does not expect."],
  ])("fails a train %s", async (_, jobs, apart, problem) => {
    expect(await onTrain(jobs, apart)).toEqual({ state: "failure", summary: `Train #440: ${problem}` });
  });

  test.each([
    ["no pull request", {}],
    ["another train only", { [other]: { ci: { branch: "train/0", jobs: passing } } }],
    ["a push only", { [other]: { ci: { event: "push", branch: "feature", jobs: passing } } }],
  ])("refuses a train with a commit that was the head of %s", async (_, commits) => {
    expect(await evaluate({ [member]: waiting, [train]: tested(), ...commits }, [openTrain], holdsBoth)).toEqual({ state: "failure", summary: `Train #440: The train holds ${other}, which was never the head of a pull request.` });
  });

  test.each([
    ["passes", 1, "success", "Train #440: ci, dependency review and release succeeded on 2 pull requests."],
    ["refuses", 2, "failure", `Train #440: The train holds ${other}, which was never the head of a pull request.`],
  ])("%s a train when GitHub lists no run of one of its commits %d times", async (_, times, state, summary) => {
    const asked: string[] = [];
    expect(await evaluate(green, [openTrain], holdsBoth, member, {}, asked, { [other]: times })).toEqual({ state: state as "failure", summary });
    expect(asked.filter((url) => url.includes(other))).toHaveLength(2);
  });

  test("asks once about a commit that was the head of another train only", async () => {
    const asked: string[] = [];
    await evaluate({ ...green, [other]: { ci: { branch: "train/0", jobs: passing } } }, [openTrain], holdsBoth, member, {}, asked);
    expect(asked.filter((url) => url.includes(other))).toHaveLength(1);
  });

  test.each([[undefined], [[]]])("fails a train that holds %p itself", async (held) => {
    expect(await evaluate(green, [openTrain], { [train]: held }, train)).toEqual({ state: "failure", summary: "The train is not made of clean merges alone." });
  });

  test.each([
    ["red", "failure", openTrain.number + 1],
    ["green", "success", openTrain.number - 1],
  ])("judges the newest train that holds the head, here the %s one", async (_, state, number) => {
    const red = tested({ ci: { branch: "train/2", jobs: conclude(passing, "platform macos-latest", "failure") } });
    const pulls = [{ number, head: newerTrain, branch: "train/2" }, openTrain];
    expect((await evaluate({ ...green, [newerTrain]: red }, pulls, { ...holdsBoth, [newerTrain]: [member] })).state).toBe(state as "failure");
  });

  test.each<[string, Commit, string]>([
    ["its own Linux job is red", { ...waiting, ci: { jobs: conclude(leftToTrain, "check ubuntu-latest", "failure") } }, "check ubuntu-latest ended with failure."],
    ["its own Linux job is skipped beside the Mac", { ...waiting, ci: { jobs: conclude(leftToTrain, "check ubuntu-latest", "skipped") } }, "check ubuntu-latest ended with skipped."],
    ["its own Mac was red", { ...waiting, ci: { jobs: conclude(passing, "platform macos-latest", "failure") } }, "platform macos-latest ended with failure."],
    ["its own Mac was lost", { ...waiting, ci: { jobs: conclude(passing, "platform macos-latest", "cancelled") } }, "platform macos-latest ended with cancelled."],
    ["its Mac is listed twice", { ...waiting, ci: { jobs: [...leftToTrain, { name: "platform macos-latest", conclusion: "skipped" }] } }, "platform macos-latest ran 2 times."],
    ["its dependency review is red", { ...waiting, review: { jobs: [{ name: "dependency review", conclusion: "failure" }] } }, "dependency review ended with failure."],
  ])("fails the head on a green train when %s", async (_, commit, summary) => {
    expect(await evaluate({ ...green, [member]: commit }, [openTrain], holdsBoth)).toEqual({ state: "failure", summary });
  });

  const apart = (jobs: readonly Job[], changes: Result = {}): Commit => tested({ ci: { branch: "train/1", jobs: leftToTrain }, platform: { branch: "train/1", jobs, ...changes } });

  test("passes the members of a train whose Mac has its own workflow", async () => {
    expect(await evaluate({ ...green, [train]: apart(ranApart) }, [openTrain], holdsBoth)).toEqual({ state: "success", summary: "Train #440: ci, dependency review and release succeeded on 2 pull requests." });
  });

  test("judges the run of the Mac that a cancelled twin took over from", async () => {
    const platformTwin = { branch: "train/1", conclusion: "cancelled", jobs: [{ name: "tested tree", conclusion: "cancelled" }, { name: "platform", conclusion: "skipped" }] };
    expect((await evaluate({ ...green, [train]: { ...apart(ranApart), platformTwin } }, [openTrain], holdsBoth)).state).toBe("success");
  });

  test.each<[string, Commit, string, string]>([
    ["is red", apart(conclude(ranApart, inPlatform, "failure")), "failure", `${inPlatform} ended with failure.`],
    ["got no runner", apart(conclude(ranApart, inPlatform, "cancelled")), "failure", `${inPlatform} ended with cancelled.`],
    ["was skipped", apart(conclude(ranApart, inPlatform, "skipped")), "failure", `${inPlatform} ended with skipped.`],
    ["filled the caches alone", apart([...testedBefore, ...succeeded([cacheJob])]), "failure", `${inPlatform} did not run. platform / recorder macos-latest did not run. .github/workflows/platform.yml holds the job platform, which the verdict does not expect.`],
    ["was left out as on main", apart(testedBefore), "failure", `${inPlatform} did not run. platform / recorder macos-latest did not run. .github/workflows/platform.yml holds the job platform, which the verdict does not expect.`],
    ["ran beside a red comparison of the tree", apart(conclude(ranApart, "tested tree", "failure")), "failure", "tested tree ended with failure."],
    ["ran beside a job that it should skip", apart(conclude(ranApart, "platform / workflow lint", "success")), "failure", ".github/workflows/platform.yml holds the job platform / workflow lint, which the verdict does not expect."],
    ["still runs", apart(ranApart, { status: "in_progress" }), "pending", ".github/workflows/platform.yml run 8 is in_progress."],
  ])("holds the head back when the Mac in its own workflow %s", async (_, commit, state, summary) => {
    expect(await evaluate({ ...green, [train]: commit }, [openTrain], holdsBoth)).toEqual({ state: state as "failure", summary: `Train #440: ${summary}` });
  });

  const byHand = (changes: Result = {}): Result => ({ branch: "train/1", event: "workflow_dispatch", jobs: ranApart, ...changes });

  test.each<[string, Commit, string]>([
    ["fails the head after a green run by hand on a train with an old main", { ...apart(conclude(testedBefore, "tested tree", "failure")), platformTwin: byHand() }, "failure"],
    ["keeps the head pending on a run by hand alone", { ...tested({ ci: { branch: "train/1", jobs: leftToTrain } }), platformTwin: byHand() }, "pending"],
    ["passes the head while a run by hand runs", { ...apart(ranApart), platformTwin: byHand({ status: "in_progress" }) }, "success"],
  ])("%s", async (_, commit, state) => {
    expect((await evaluate({ ...green, [train]: commit }, [openTrain], holdsBoth)).state).toBe(state as "failure");
  });

  test("fails a train that is red on Linux beside a green Mac", async () => {
    expect((await evaluate({ ...green, [train]: { ...apart(ranApart), ci: { branch: "train/1", jobs: conclude(leftToTrain, "check ubuntu-latest", "failure") } } }, [openTrain], holdsBoth)).state).toBe("failure");
  });

  const skippedAll = passing.map((job) => ({ ...job, conclusion: "skipped" }));
  const untested = (changes: Result = {}): Commit => ({ ...waiting, ci: { branch: "member/log", jobs: skippedAll, ...changes } });

  test.each<[string, readonly Pull[], string, string]>([
    ["passes", [openTrain], "success", "Train #440: ci, dependency review and release succeeded on 2 pull requests."],
    ["holds back", [], "pending", "This head waits for a train."],
  ])("%s a member without own tests on the trains %j", async (_, pulls, state, summary) => {
    expect(await evaluate({ ...green, [member]: untested() }, pulls, holdsBoth)).toEqual({ state: state as "failure", summary });
  });

  test.each<[string, Commit]>([
    ["is on another branch", untested({ branch: "fix/log" })],
    ["is in a fork", untested({ repository: "fork/ownmcp" })],
    ["ran one job", untested({ jobs: conclude(skippedAll, "workflow lint", "success") })],
    ["has a red job", untested({ jobs: conclude(skippedAll, "check ubuntu-latest", "failure") })],
    ["lacks a job", untested({ jobs: skippedAll.slice(1) })],
    ["has one more job", untested({ jobs: [...skippedAll, { name: "check", conclusion: "skipped" }] })],
    ["has no jobs", untested({ jobs: [] })],
    ["has a red dependency review", { ...untested(), review: { jobs: [{ name: "dependency review", conclusion: "failure" }] } }],
    ["has a skipped dependency review", { ...untested(), review: { jobs: [{ name: "dependency review", conclusion: "skipped" }] } }],
  ])("fails a head with skipped tests on a green train when it %s", async (_, commit) => {
    expect((await evaluate({ ...green, [member]: commit }, [openTrain], holdsBoth)).state).toBe("failure");
  });

  test("counts a member whose branch starts with a capital letter, as GitHub does", async () => {
    expect((await evaluate({ ...green, [member]: untested({ branch: "Member/log" }) }, [openTrain], holdsBoth)).state).toBe("success");
  });

  test("fails a train that skipped its own tests", async () => {
    expect((await evaluate({ ...green, [member]: untested(), [train]: tested({ ci: { branch: "train/1", jobs: skippedAll } }) }, [openTrain], holdsBoth)).state).toBe("failure");
  });

  test("judges the newest run of a head that left the members", async () => {
    const moved = { ...untested(), twin: { branch: "fix/log", jobs: conclude(leftToTrain, "check ubuntu-latest", "failure") } };
    expect((await evaluate({ ...green, [member]: moved }, [openTrain], holdsBoth)).state).toBe("failure");
  });

  test("passes a head whose own run tested macOS without a train", async () => {
    expect(await evaluate({ [member]: { ...waiting, ci: { jobs: passing } } }, [], {})).toEqual({ state: "success", summary: bothPassed });
  });
});

describe("the moments of the verdict", () => {
  const verdictWorkflow = async (): Promise<unknown> => Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/required.yml", import.meta.url)).text());

  test("hears the start, each new try and the end of each workflow that the verdict reads", async () => {
    const names = await Promise.all([ci, dependencyReview, packages, platform].map(async ({ workflow }) => field(Bun.YAML.parse(await Bun.file(new URL(`../${workflow}`, import.meta.url)).text()), "name")));
    const heard = field(field(await verdictWorkflow(), "on"), "workflow_run");
    expect(field(heard, "workflows")).toEqual(expect.arrayContaining(names));
    expect(field(heard, "types")).toEqual(["requested", "in_progress", "completed"]);
  });

  test("gives each member of a train its own verdict", async () => {
    const members = field(field(await verdictWorkflow(), "jobs"), "members");
    const wanted = new Function("needs", `return (${String(field(members, "if"))});`);
    expect(["[\"a\"]", "[]", ""].map((listed) => wanted({ required: { outputs: { members: listed } } }))).toEqual([true, false, false]);
    expect(field(field(members, "env"), "MEMBER")).toBe("${{ matrix.member }}");
  });

  type Moment = { readonly name: string; readonly action?: string; readonly event?: string; readonly branch?: string; readonly attempt?: number };
  test.each<[string, Moment, boolean]>([
    ["the end of macOS on a train", { name: "platform", branch: "train/1" }, true],
    ["the end of macOS on main", { name: "platform", event: "push", branch: "main" }, true],
    ["the end of macOS on another pull request", { name: "platform" }, false],
    ["the end of a nightly run of macOS", { name: "platform", event: "schedule", branch: "main" }, false],
    ["the second try of macOS on a train", { name: "platform", branch: "train/1", action: "in_progress", attempt: 2 }, true],
    ["the first try of macOS on a train", { name: "platform", branch: "train/1", action: "in_progress" }, false],
    ["the end of the packages on a train", { name: "release", branch: "train/1" }, true],
    ["the end of the packages on another pull request", { name: "release" }, false],
    ["the end of ci on a pull request", { name: "ci" }, true],
    ["the end of ci on main", { name: "ci", event: "push", branch: "main" }, true],
    ["the start of ci", { name: "ci", action: "requested" }, true],
    ["the start of macOS on a train", { name: "platform", branch: "train/1", action: "requested" }, false],
  ])("%s starts it: %j", async (_, { name, action = "completed", event = "pull_request", branch = "fix/log", attempt = 1 }, expected) => {
    const condition = String(field(field(field(await verdictWorkflow(), "jobs"), "required"), "if"));
    const github = { event: { action, repository: { default_branch: "main" }, workflow_run: { name, event, head_branch: branch, run_attempt: attempt } } };
    expect(new Function("github", "startsWith", `return (${condition});`)(github, (text: string, start: string) => text.startsWith(start))).toBe(expected);
  });
});
