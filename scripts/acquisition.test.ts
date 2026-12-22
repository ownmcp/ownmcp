import { describe, expect, test } from "bun:test";
import { retry, runOf, type Verdict } from "./acquisition.ts";
import type { Get } from "./github.ts";

const annotation = (sha: string, annotation_level: string, message: string) => ({ path: ".github", blob_href: `https://github.com/ownmcp/ownmcp/blob/${sha}/.github`, start_line: 1, start_column: null, end_line: 1, end_column: null, annotation_level, title: "", message, raw_details: "" });

const capacity = "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.";

const annotations: Readonly<Record<number, readonly unknown[]>> = {
  147519094405: [annotation("8c8a292025d55f04ba2a92afab3d586248102a52", "failure", "The job was not acquired by Runner of type hosted even after multiple attempts"), annotation("8c8a292025d55f04ba2a92afab3d586248102a52", "notice", capacity)],
  147519094673: [annotation("8c8a292025d55f04ba2a92afab3d586248102a52", "failure", "The job was not acquired by Runner of type hosted even after multiple attempts"), annotation("8c8a292025d55f04ba2a92afab3d586248102a52", "notice", capacity)],
  147540070850: [annotation("b4889bbdf166e70040ebb7c6f5a76d5de75076f6", "failure", "Canceling since a higher priority waiting request for ci-118 exists")],
  147589131491: [annotation("6d461ff1994d1666278118936bf6d9df10412db3", "failure", "The run was canceled by @stickerdaniel."), annotation("6d461ff1994d1666278118936bf6d9df10412db3", "notice", capacity)],
};

type Job = readonly [id: number, name: string, conclusion: string, steps: number];

const passing: readonly Job[] = [
  [147519094002, "desktop ubuntu-latest", "success", 32],
  [147519094686, "workflow lint", "success", 8],
  [147519094715, "ubuntu-latest", "success", 20],
  [147519094763, "windows-latest", "success", 20],
  [147519095419, "desktop windows-latest", "success", 32],
];

type Run = { readonly attempt?: number; readonly now?: number; readonly event?: string; readonly from?: string; readonly pulls?: readonly string[]; readonly main?: string };

const head = "8c8a292025d55f04ba2a92afab3d586248102a52";
const other = "b4889bbdf166e70040ebb7c6f5a76d5de75076f6";

const github = (id: number, jobs: readonly Job[], { attempt = 1, now = attempt, event = "pull_request", from = "ownmcp/ownmcp", pulls = [head], main = other }: Run = {}) => {
  const posted: string[] = [];
  const get: Get = async (url) => {
    if (url === `repos/ownmcp/ownmcp/actions/runs/${id}`) return { body: { id, name: "ci", status: now === attempt ? "completed" : "in_progress", run_attempt: now, event, head_sha: head, head_repository: { full_name: from }, pull_requests: pulls.map((sha) => ({ number: 118, head: { sha } })) }, next: undefined };
    if (url === `repos/ownmcp/ownmcp/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`) {
      return { body: { total_count: jobs.length, jobs: jobs.map(([job, name, conclusion, steps]) => ({ id: job, run_id: id, run_attempt: attempt, name, status: "completed", conclusion, steps: Array.from({ length: steps }, (_, number) => ({ name: `step ${number + 1}`, number: number + 1 })) })) }, next: undefined };
    }
    if (url === "repos/ownmcp/ownmcp/git/ref/heads/main") return { body: { ref: "refs/heads/main", object: { type: "commit", sha: main } }, next: undefined };
    const check = Number(/^repos\/ownmcp\/ownmcp\/check-runs\/(\d+)\/annotations\?per_page=100$/u.exec(url)?.[1]);
    const list = annotations[check];
    if (list === undefined) throw new Error(`unexpected request ${url}`);
    return { body: list, next: undefined };
  };
  const post = async (url: string) => {
    posted.push(url);
    return {};
  };
  return { posted, run: () => retry({ get, post, repo: "ownmcp/ownmcp", run: { id, attempt } }) };
};

const rerun = (id: number) => [`repos/ownmcp/ownmcp/actions/runs/${id}/rerun-failed-jobs`];

describe("the retry of a run that lost jobs before a runner took them", () => {
  test("reruns the failed jobs when no hosted runner acquired either macOS job", async () => {
    const { posted, run } = github(48078296798, [...passing, [147519094405, "desktop macos-latest", "cancelled", 0], [147519094673, "macos-latest", "cancelled", 0]]);
    expect(await run()).toBe("rerun");
    expect(posted).toEqual(rerun(48078296798));
  });

  test("leaves the run alone when a person reran it while the retry waited for a runner", async () => {
    const { posted, run } = github(48584460171, [...passing, [147519094673, "platform macos-latest", "cancelled", 0]], { now: 2 });
    expect(await run()).toBe("rerun already");
    expect(posted).toEqual([]);
  });

  const lost: readonly Job[] = [...passing, [147519094673, "platform macos-latest", "cancelled", 0]];

  test.each<[string, Run]>([
    ["the ninth attempt", { attempt: 9 }],
    ["a pull request from a fork", { from: "contributor/ownmcp", pulls: [] }],
    ["the newest commit of main", { event: "push", pulls: [], main: head }],
    ["the nightly run on the newest commit of main", { event: "schedule", pulls: [], main: head }],
    ["a run that a person started on an older commit", { event: "workflow_dispatch", pulls: [] }],
  ])("reruns %s", async (_, state) => {
    const { posted, run } = github(48078296798, lost, state);
    expect(await run()).toBe("rerun");
    expect(posted).toEqual(rerun(48078296798));
  });

  test.each<[string, Run, Verdict]>([
    ["the tenth attempt", { attempt: 10 }, "given up"],
    ["a merged pull request", { pulls: [] }, "replaced"],
    ["an older head of an open pull request", { pulls: [other] }, "replaced"],
    ["an older commit of main", { event: "push", pulls: [] }, "replaced"],
    ["the nightly run on an older commit of main", { event: "schedule", pulls: [] }, "replaced"],
  ])("leaves %s alone", async (_, state, verdict) => {
    const { posted, run } = github(48078296798, lost, state);
    expect(await run()).toBe(verdict);
    expect(posted).toEqual([]);
  });

  test("leaves a later attempt alone when a job that ran is red", async () => {
    const { posted, run } = github(48078296798, [...passing.slice(1), [147519094002, "desktop ubuntu-latest", "failure", 32], [147519094673, "platform macos-latest", "cancelled", 0]], { attempt: 4 });
    expect(await run()).toBe("kept");
    expect(posted).toEqual([]);
  });

  test.each<[string, Job]>([
    ["a newer run in the same concurrency group superseded", [147540070850, "macos-latest", "cancelled", 0]],
    ["a person cancelled", [147589131491, "macos-latest", "cancelled", 0]],
  ])("leaves the run alone when %s a job", async (_, cancelled) => {
    const { posted, run } = github(48084186220, [...passing, cancelled]);
    expect(await run()).toBe("kept");
    expect(posted).toEqual([]);
  });

  test("leaves the run alone when another job failed beside the unacquired one", async () => {
    const { posted, run } = github(48078296798, [...passing.map((job): Job => (job[1] === "windows-latest" ? [job[0], job[1], "failure", job[3]] : job)), [147519094673, "macos-latest", "cancelled", 0]]);
    expect(await run()).toBe("kept");
    expect(posted).toEqual([]);
  });

  test("leaves a cancelled job with steps alone, since a runner took it", async () => {
    const { posted, run } = github(48078296798, [...passing, [147519094673, "macos-latest", "cancelled", 3]]);
    expect(await run()).toBe("kept");
    expect(posted).toEqual([]);
  });

  test("reads the run and attempt of the workflow run event", () => {
    expect(runOf({ action: "completed", workflow_run: { id: 48078296798, run_attempt: 1, conclusion: "failure" } })).toEqual({ id: 48078296798, attempt: 1 });
    expect(() => runOf({ action: "completed" })).toThrow("holds no workflow run");
  });
});
