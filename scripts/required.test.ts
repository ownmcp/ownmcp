import { describe, expect, test } from "bun:test";
import type { Get } from "./github.ts";
import { expectedJobs, type Job, report, runOf, verdict } from "./required.ts";

const passing: readonly Job[] = expectedJobs.map((name) => ({ name, conclusion: "success" }));

describe("the verdict of ci", () => {
  test("passes when every expected job succeeded", () => {
    expect(verdict(passing)).toEqual({ conclusion: "success", summary: "The 7 jobs of .github/workflows/ci.yml succeeded." });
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
    expect(result.conclusion).toBe("failure");
    expect(result.summary).toContain(message);
  });
});

const event = { action: "completed", workflow_run: { id: 47482122274, name: "ci", path: ".github/workflows/ci.yml", head_sha: "d3aee125873d5cfbc5fbfb848c99baacd774111b", event: "pull_request", conclusion: "success" } };

const jobsPage = (jobs: readonly Job[]) => ({ total_count: jobs.length, jobs: jobs.map(({ name, conclusion }, index) => ({ id: index + 1, run_id: 47482122274, run_attempt: 1, name, status: "completed", conclusion })) });

const github = (jobs: readonly Job[]) => {
  const posted: unknown[] = [];
  const get: Get = async (url) => {
    if (url !== "repos/ownmcp/ownmcp/actions/runs/47482122274/jobs?filter=latest&per_page=100") throw new Error(`unexpected request ${url}`);
    return { body: jobsPage(jobs), next: undefined };
  };
  const post = async (url: string, body: unknown) => {
    posted.push({ url, body });
    return { id: 1 };
  };
  return { get, post, posted };
};

describe("the report on the pull request head", () => {
  test("posts the check run required on the head commit", async () => {
    const { get, post, posted } = github(passing);
    await report({ get, post, repo: "ownmcp/ownmcp", run: runOf(event) });
    expect(posted).toEqual([
      {
        url: "repos/ownmcp/ownmcp/check-runs",
        body: { name: "required", head_sha: "d3aee125873d5cfbc5fbfb848c99baacd774111b", status: "completed", conclusion: "success", output: { title: "ci passed", summary: "The 7 jobs of .github/workflows/ci.yml succeeded." } },
      },
    ]);
  });

  test("fails a run of another workflow file with the name ci", async () => {
    const { get, post } = github(passing);
    const result = await report({ get, post, repo: "ownmcp/ownmcp", run: runOf({ workflow_run: { ...event.workflow_run, path: ".github/workflows/other.yml" } }) });
    expect(result).toEqual({ conclusion: "failure", summary: "The run came from .github/workflows/other.yml, not .github/workflows/ci.yml." });
  });

  test("refuses an event without a workflow run", () => {
    expect(() => runOf({ action: "completed" })).toThrow("holds no workflow run");
  });
});
