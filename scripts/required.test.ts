import { describe, expect, test } from "bun:test";
import type { Get } from "./github.ts";
import { expectedJobs, headOf, type Job, maxPosts, report, verdict } from "./required.ts";

const passing: readonly Job[] = expectedJobs.map((name) => ({ name, conclusion: "success" }));

describe("the verdict of ci", () => {
  test("passes when every expected job succeeded", () => {
    expect(verdict(passing)).toEqual({ state: "success", summary: "The 7 jobs of .github/workflows/ci.yml succeeded." });
  });

  test.each([
    ["a failed job", passing.map((job) => (job.name === "windows-latest" ? { ...job, conclusion: "failure" } : job)), "windows-latest ended with failure."],
    ["a cancelled job", passing.map((job) => (job.name === "workflow lint" ? { ...job, conclusion: "cancelled" } : job)), "workflow lint ended with cancelled."],
    ["a skipped job", passing.map((job) => (job.name === "macos-latest" ? { ...job, conclusion: "skipped" } : job)), "macos-latest ended with skipped."],
    ["a missing job", passing.filter((job) => job.name !== "desktop macos-latest"), "desktop macos-latest did not run."],
    ["a repeated job", [...passing, { name: "ubuntu-latest", conclusion: "success" }], "ubuntu-latest ran 2 times."],
    ["a job that main does not expect", [...passing, { name: "required", conclusion: "success" }], "holds the job required, which main does not expect."],
  ])("fails on %s", (_, jobs, message) => {
    const result = verdict(jobs);
    expect(result.state).toBe("failure");
    expect(result.summary).toContain(message);
  });
});

const head = "cf3d491018c5112192f5f4ba53c311c90213f064";
const runsUrl = `repos/ownmcp/ownmcp/actions/workflows/ci.yml/runs?head_sha=${head}&per_page=100`;

type Run = { readonly id: number; readonly status: string; readonly path?: string; readonly head_sha?: string };
const runOf = ({ id, status, path = ".github/workflows/ci.yml", head_sha = head }: Run) => ({ id, name: "ci", path, head_sha, status, conclusion: status === "completed" ? "success" : null, event: "pull_request", run_attempt: 1, html_url: `https://github.com/ownmcp/ownmcp/actions/runs/${id}` });
const jobsPage = (id: number, jobs: readonly Job[]) => ({ total_count: jobs.length, jobs: jobs.map(({ name, conclusion }, index) => ({ id: index + 1, run_id: id, run_attempt: 1, name, status: "completed", conclusion })) });

const github = (runs: readonly Run[], jobs: Readonly<Record<number, readonly Job[]>> = {}, later: readonly (readonly Run[])[] = []) => {
  const posted: unknown[] = [];
  let reads = 0;
  const get: Get = async (url) => {
    if (url === runsUrl) {
      const current = [runs, ...later][Math.min(reads++, later.length)] ?? runs;
      return { body: { total_count: current.length, workflow_runs: current.map(runOf) }, next: undefined };
    }
    const id = Number(/^repos\/ownmcp\/ownmcp\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=100$/u.exec(url)?.[1]);
    const list = jobs[id];
    if (list === undefined) throw new Error(`unexpected request ${url}`);
    return { body: jobsPage(id, list), next: undefined };
  };
  const post = async (url: string, body: unknown) => {
    posted.push({ url, body });
    return { id: 1 };
  };
  return { posted, run: () => report({ get, post, repo: "ownmcp/ownmcp", head }) };
};

const status = (state: string, description: string, id?: number) => ({
  url: `repos/ownmcp/ownmcp/statuses/${head}`,
  body: { state, context: "required", description, ...(id ? { target_url: `https://github.com/ownmcp/ownmcp/actions/runs/${id}` } : {}) },
});

describe("the status required on the head commit", () => {
  test("passes the head when the latest run of ci passed", async () => {
    const { posted, run } = github([{ id: 47484612816, status: "completed" }], { 47484612816: passing });
    await run();
    expect(posted).toEqual([status("success", "The 7 jobs of .github/workflows/ci.yml succeeded.", 47484612816)]);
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
    expect(posted).toEqual([status("success", "The 7 jobs of .github/workflows/ci.yml succeeded.", 2)]);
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

  test("posts again when ci changes while it posts", async () => {
    const { posted, run } = github([{ id: 1, status: "in_progress" }], { 1: passing }, [[{ id: 1, status: "completed" }]]);
    await run();
    expect(posted).toEqual([status("pending", ".github/workflows/ci.yml run 1 is in_progress.", 1), status("success", "The 7 jobs of .github/workflows/ci.yml succeeded.", 1)]);
  });

  test("stops after a bounded number of posts while ci keeps changing", async () => {
    const flips = Array.from({ length: maxPosts }, (_, index) => [{ id: 1, status: index % 2 ? "queued" : "in_progress" }]);
    const { posted, run } = github([{ id: 1, status: "queued" }], {}, flips);
    await expect(run()).rejects.toThrow(`after each of ${maxPosts} posts`);
    expect(posted).toHaveLength(maxPosts);
  });

  test("reads the head commit of the workflow run event", () => {
    expect(headOf({ action: "completed", workflow_run: { id: 47484612816, path: ".github/workflows/ci.yml", head_sha: head } })).toBe(head);
    expect(() => headOf({ action: "completed" })).toThrow("holds no workflow run");
  });
});
