import { describe, expect, test } from "bun:test";
import type { Get } from "./github.ts";
import { type Check, ci, headOf, type Job, report, verdict } from "./required.ts";

const [split, merged] = ci.shapes as readonly [readonly string[], readonly string[]];
const succeeded = (names: readonly string[]): readonly Job[] => names.map((name) => ({ name, conclusion: "success" }));
const passing = succeeded(split);

describe("the verdict of ci", () => {
  test("passes when every expected job succeeded", () => {
    expect(verdict(ci, passing)).toEqual({ state: "success", summary: "The 8 jobs of .github/workflows/ci.yml succeeded." });
  });

  test.each([
    ["a failed job", passing.map((job) => (job.name === "windows-latest" ? { ...job, conclusion: "failure" } : job)), "windows-latest ended with failure."],
    ["a cancelled job", passing.map((job) => (job.name === "workflow lint" ? { ...job, conclusion: "cancelled" } : job)), "workflow lint ended with cancelled."],
    ["a skipped job", passing.map((job) => (job.name === "macos-latest" ? { ...job, conclusion: "skipped" } : job)), "macos-latest ended with skipped."],
    ["a missing job", passing.filter((job) => job.name !== "desktop macos-latest"), "desktop macos-latest did not run."],
    ["a skipped sessions job", passing.map((job) => (job.name === "desktop sessions ubuntu-24.04" ? { ...job, conclusion: "skipped" } : job)), "desktop sessions ubuntu-24.04 ended with skipped."],
    ["a missing sessions job", passing.filter((job) => job.name !== "desktop sessions ubuntu-24.04"), "desktop sessions ubuntu-24.04 did not run."],
    ["a repeated job", [...passing, { name: "ubuntu-latest", conclusion: "success" }], "ubuntu-latest ran 2 times."],
    ["a job that main does not expect", [...passing, { name: "required", conclusion: "success" }], "holds the job required, which the verdict does not expect."],
  ])("fails on %s", (_, jobs, message) => {
    const result = verdict(ci, jobs);
    expect(result.state).toBe("failure");
    expect(result.summary).toContain(message);
  });

  test("passes a run that holds the merged platform jobs", () => {
    expect(verdict(ci, succeeded(merged))).toEqual({ state: "success", summary: "The 6 jobs of .github/workflows/ci.yml succeeded." });
  });

  test.each([
    ["the split shape without its desktop jobs", passing.filter((job) => !job.name.startsWith("desktop ubuntu") && !job.name.startsWith("desktop macos")), "desktop ubuntu-latest did not run. desktop macos-latest did not run."],
    ["the merged shape with a split desktop job", [...succeeded(merged), { name: "desktop macos-latest", conclusion: "success" }], "holds the job desktop macos-latest, which the verdict does not expect."],
    ["a mix of the two shapes", succeeded(merged.map((name) => (name === "platform macos-latest" ? "macos-latest" : name))), "which the verdict does not expect."],
    ...["platform ubuntu-latest", "platform macos-latest"].map((missing) => [`the merged shape without ${missing}`, succeeded(merged.filter((name) => name !== missing)), `${missing} did not run.`] as const),
    ["a skipped merged job", succeeded(merged).map((job) => (job.name === "platform macos-latest" ? { ...job, conclusion: "skipped" } : job)), "platform macos-latest ended with skipped."],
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

type Run = { readonly id: number; readonly status: string; readonly path?: string; readonly head_sha?: string; readonly event?: string; readonly branch?: string; readonly repository?: string };
const runOf =
  (path: string) =>
  ({ id, status, path: listed = path, head_sha = head, event = "pull_request", branch = event === "push" ? "main" : "feature", repository = "ownmcp/ownmcp" }: Run) => ({
    id,
    path: listed,
    head_sha,
    head_branch: branch,
    head_repository: { full_name: repository },
    status,
    conclusion: status === "completed" ? "success" : null,
    event,
    run_attempt: 1,
    html_url: `https://github.com/ownmcp/ownmcp/actions/runs/${id}`,
  });
const jobsPage = (id: number, jobs: readonly Job[]) => ({ total_count: jobs.length, jobs: jobs.map(({ name, conclusion }, index) => ({ id: index + 1, run_id: id, run_attempt: 1, name, status: "completed", conclusion })) });

const reviewed: readonly Job[] = [{ name: "dependency review", conclusion: "success" }];

const sessionsJob = ["desktop_sessions", "desktop sessions ubuntu-24.04"] as const;
const jobsBefore = [
  ["check_linux", "ubuntu-latest"],
  ["check_macos", "macos-latest"],
  ["check_windows", "windows-latest"],
  ["desktop_linux", "desktop ubuntu-latest"],
  ["desktop_macos", "desktop macos-latest"],
  ["desktop_windows", "desktop windows-latest"],
  ["workflow_lint", "workflow lint"],
] as const;
const workflowWith = (jobs: readonly (readonly [string, string])[]) =>
  `name: ci\n\non:\n  pull_request:\n  push:\n    branches: [main]\n\njobs:\n${jobs.map(([key, name]) => `  ${key}:\n    name: ${name}\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n`).join("")}`;
const ciBefore = workflowWith(jobsBefore);
const ciNow = workflowWith([...jobsBefore, sessionsJob]);
const passingBefore = passing.filter((job) => job.name !== sessionsJob[1]);

const github = (runs: readonly Run[], jobs: Readonly<Record<number, readonly Job[]>> = {}, reviews: readonly Run[] = [{ id: 9, status: "completed" }], committedCi?: string, onMain = "ahead") => {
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

  test("passes a push to main on ci alone", async () => {
    const { posted, run } = github([{ id: 6, status: "completed", event: "push" }], { 6: passing }, [], ciNow);
    await run();
    expect(posted).toEqual([status("success", "The 8 jobs of .github/workflows/ci.yml succeeded.", 6)]);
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

  const skippedAll = (jobs: readonly Job[]): readonly Job[] => jobs.map((job) => ({ ...job, conclusion: "skipped" }));

  test.each([
    ["passed", passing, status("success", bothPassed, 20)],
    ["failed", passing.map((job) => (job.name === "windows-latest" ? { ...job, conclusion: "failure" } : job)), status("failure", "windows-latest ended with failure.", 20)],
  ])("keeps the verdict of a run that %s when a newer run on the head skipped every job", async (_, jobs, expected) => {
    const { posted, run } = github(
      [
        { id: 21, status: "completed" },
        { id: 20, status: "completed" },
      ],
      { 20: jobs, 21: skippedAll(passing) },
    );
    await run();
    expect(posted).toEqual([expected]);
  });

  test("fails a newer run that skipped one job, whatever an older run did", async () => {
    const { posted, run } = github(
      [
        { id: 23, status: "completed" },
        { id: 22, status: "completed" },
      ],
      { 22: passing, 23: passing.map((job) => (job.name === "macos-latest" ? { ...job, conclusion: "skipped" } : job)) },
    );
    await run();
    expect(posted).toEqual([status("failure", "macos-latest ended with skipped.", 23)]);
  });

  test("keeps the head pending when every run on it skipped every job", async () => {
    const { posted, run } = github([{ id: 24, status: "completed" }], { 24: skippedAll(passing) });
    await run();
    expect(posted).toEqual([status("pending", ".github/workflows/ci.yml has no run on this commit yet.")]);
  });

  test("keeps the verdict of a dependency review that ran when a newer one skipped its job", async () => {
    const { posted, run } = github(
      [{ id: 25, status: "completed" }],
      { 25: passing, 9: [{ name: "dependency review", conclusion: "failure" }], 10: skippedAll(reviewed) },
      [
        { id: 9, status: "completed" },
        { id: 10, status: "completed" },
      ],
    );
    await run();
    expect(posted).toEqual([status("failure", "dependency review ended with failure.", 9)]);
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
    expect(posted).toEqual([status("success", "The 7 jobs of .github/workflows/ci.yml succeeded.", 11)]);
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
    expect(posted).toEqual([status("success", "The 7 jobs of .github/workflows/ci.yml succeeded.", 15)]);
  });

  test.each(["behind", "diverged"])("judges a push named main by the jobs main expects when main is %s", async (onMain) => {
    const { posted, run } = github([{ id: 16, status: "completed", event: "push" }], { 16: passingBefore }, [], ciBefore, onMain);
    await run();
    expect(posted).toEqual([status("failure", "desktop sessions ubuntu-24.04 did not run.", 16)]);
  });

  test("judges an older main commit by its own ci.yml, not by the merged shape", async () => {
    const { posted, run } = github([{ id: 17, status: "completed", event: "push" }], { 17: succeeded(merged) }, [], ciNow);
    await run();
    const [{ body }] = posted as [{ body: { state: string } }];
    expect(body.state).toBe("failure");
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
