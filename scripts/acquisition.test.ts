import { describe, expect, test } from "bun:test";
import { acquisitionFailure, retry, retryAll, runOf, type Verdict } from "./acquisition.ts";
import { field, type Get } from "./github.ts";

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

type Train = { readonly branch: string; readonly repository?: string; readonly runs: readonly (readonly [name: string, status: string, conclusion?: string, attempt?: number])[]; readonly lost?: number };
type Run = { readonly attempt?: number; readonly now?: number; readonly event?: string; readonly from?: string; readonly pulls?: readonly string[]; readonly main?: string; readonly nightly?: number; readonly open?: readonly Train[] };

const head = "8c8a292025d55f04ba2a92afab3d586248102a52";
const other = "b4889bbdf166e70040ebb7c6f5a76d5de75076f6";

const github = (id: number, jobs: readonly Job[], { attempt = 1, now = attempt, event = "pull_request", from = "ownmcp/ownmcp", pulls = [head], main = other, nightly = id, open = [] }: Run = {}) => {
  const posted: string[] = [];
  const get: Get = async (url) => {
    if (url === `repos/ownmcp/ownmcp/actions/runs/${id}`) return { body: { id, name: "release", path: ".github/workflows/release.yml", status: now === attempt ? "completed" : "in_progress", run_attempt: now, event, head_sha: head, head_repository: { full_name: from }, pull_requests: pulls.map((sha) => ({ number: 118, head: { sha } })) }, next: undefined };
    if (url === `repos/ownmcp/ownmcp/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`) {
      return { body: { total_count: jobs.length, jobs: jobs.map(([job, name, conclusion, steps]) => ({ id: job, run_id: id, run_attempt: attempt, name, status: "completed", conclusion, steps: Array.from({ length: steps }, (_, number) => ({ name: `step ${number + 1}`, number: number + 1 })) })) }, next: undefined };
    }
    if (url === "repos/ownmcp/ownmcp/git/ref/heads/main") return { body: { ref: "refs/heads/main", object: { type: "commit", sha: main } }, next: undefined };
    if (url === "repos/ownmcp/ownmcp/actions/workflows/release.yml/runs?event=schedule&branch=main&per_page=1") return { body: { total_count: 1, workflow_runs: [{ id: nightly, status: "completed", run_attempt: attempt }] }, next: undefined };
    if (url === "repos/ownmcp/ownmcp/pulls?state=open&base=main&per_page=100") return { body: open.map(({ branch, repository = "ownmcp/ownmcp" }, index) => ({ number: index + 1, head: { ref: branch, sha: `head of ${branch}`, repo: { full_name: repository } } })), next: undefined };
    const listed = open.find(({ branch }) => url === `repos/ownmcp/ownmcp/actions/runs?head_sha=head of ${branch}&event=pull_request&per_page=100`);
    if (listed) return { body: { workflow_runs: listed.runs.map(([name, status, conclusion = "success", run_attempt = 1], index) => ({ id: 800 + index, name, status, conclusion, run_attempt })) }, next: undefined };
    const [, index, tried] = /^repos\/ownmcp\/ownmcp\/actions\/runs\/80(\d)\/attempts\/(\d+)\/jobs\?per_page=100$/u.exec(url) ?? [];
    const ofTrain = open.find(({ lost, runs }) => lost !== undefined && index !== undefined && (runs[Number(index)]?.[3] ?? 1) === Number(tried))?.lost;
    if (ofTrain !== undefined) return { body: { jobs: [{ id: 1, name: "check ubuntu-latest", conclusion: "success", steps: [{}] }, { id: ofTrain, name: "platform macos-latest", conclusion: "cancelled", steps: [] }] }, next: undefined };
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
    ["the newest nightly run", { event: "schedule", pulls: [], main: head }],
    ["the newest nightly run on an older commit of main", { event: "schedule", pulls: [] }],
    ["the third attempt of a nightly run", { event: "schedule", pulls: [], attempt: 3 }],
    ["a nightly run beside a train that only waits for its landing", { event: "schedule", pulls: [], open: [{ branch: "train/1", runs: [["platform", "completed"], ["release", "completed"], ["ci", "in_progress"], ["coherence", "in_progress"]] }] }],
    ["a nightly run beside a train that a person stopped", { event: "schedule", pulls: [], open: [{ branch: "train/1", runs: [["platform", "completed", "cancelled"]], lost: 147589131491 }] }],
    ["a nightly run beside a train that has no try left", { event: "schedule", pulls: [], open: [{ branch: "train/1", runs: [["platform", "completed", "cancelled", 10]], lost: 147519094673 }] }],
    ["a nightly run beside a pull request that is no train", { event: "schedule", pulls: [], open: [{ branch: "feat/one", runs: [["platform", "queued"]] }] }],
    ["a nightly run beside a train of a fork", { event: "schedule", pulls: [], open: [{ branch: "train/1", repository: "fork/ownmcp", runs: [["platform", "queued"]] }] }],
    ["a pull request beside a train that runs", { open: [{ branch: "train/1", runs: [["platform", "queued"]] }] }],
    ["a run that a person started on an older commit", { event: "workflow_dispatch", pulls: [] }],
    ["a run that a person started beside a train that only waits for its landing", { event: "workflow_dispatch", pulls: [], open: [{ branch: "train/1", runs: [["platform", "completed"], ["release", "completed"]] }] }],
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
    ["a nightly run after a newer one", { event: "schedule", pulls: [], main: head, nightly: 48078296799 }, "replaced"],
    ["the fourth attempt of a nightly run", { event: "schedule", pulls: [], attempt: 4 }, "given up"],
    ["a nightly run beside a train whose tests wait for a Mac", { event: "schedule", pulls: [], open: [{ branch: "feat/one", runs: [] }, { branch: "train/1", runs: [["platform", "queued"], ["release", "completed"]] }] }, "behind a train"],
    ["a nightly run beside a train that lost its Mac and is not started again yet", { event: "schedule", pulls: [], open: [{ branch: "train/1", runs: [["platform", "completed", "cancelled"], ["release", "completed"]], lost: 147519094673 }] }, "behind a train"],
    ["a nightly run beside a train that lost its Mac in the fifth attempt", { event: "schedule", pulls: [], open: [{ branch: "train/1", runs: [["platform", "completed", "cancelled", 5]], lost: 147519094673 }] }, "behind a train"],
    ["a run that a person started beside a train that runs", { event: "workflow_dispatch", pulls: [], open: [{ branch: "train/1", runs: [["platform", "queued"], ["release", "in_progress"]] }] }, "left to its starter"],
    ["a run that a person started beside a train that lost its Mac and is not started again yet", { event: "workflow_dispatch", pulls: [], open: [{ branch: "train/1", runs: [["platform", "completed", "cancelled"], ["release", "completed"]], lost: 147519094673 }] }, "left to its starter"],
    ["a nightly run beside a train whose packages run", { event: "schedule", pulls: [], open: [{ branch: "train/1", runs: [["platform", "completed"], ["release", "in_progress"]] }] }, "behind a train"],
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

describe("the look at the nightly run after another run", () => {
  type Listed = { readonly status?: string; readonly lost?: boolean; readonly attempt?: number; readonly file?: string };
  const nightly = 51399896296;
  const after = async (id: number, conclusion: string, { status = "completed", lost: noMac = true, attempt = 1, file = "release.yml" }: Listed = {}) => {
    const posted: string[] = [];
    const jobs = (own: boolean) => [own ? { id: 147519094673, name: "package macos-latest", conclusion: noMac ? "cancelled" : "failure", steps: noMac ? [] : [{}] } : { id: 147519094405, name: "platform macos-latest", conclusion, steps: conclusion === "cancelled" ? [] : [{}] }];
    const get: Get = async (url) => {
      const [, run, rest] = /^repos\/ownmcp\/ownmcp\/actions\/runs\/(\d+)(\/attempts\/\d+\/jobs\?per_page=100)?$/u.exec(url) ?? [];
      if (rest !== undefined && Number(run) === nightly && rest !== `/attempts/${attempt}/jobs?per_page=100`) throw new Error(`unexpected request ${url}`);
      if (rest !== undefined) return { body: { jobs: jobs(Number(run) === nightly) }, next: undefined };
      if (run !== undefined) return { body: { id: Number(run), path: `.github/workflows/${file}`, run_attempt: Number(run) === nightly ? attempt : 1, event: Number(run) === nightly ? "schedule" : "pull_request", head_sha: head, head_repository: { full_name: "ownmcp/ownmcp" }, pull_requests: [{ head: { sha: head } }] }, next: undefined };
      if (url.includes("event=schedule")) return { body: { workflow_runs: url.includes(`/workflows/${file}/`) ? [{ id: nightly, status, run_attempt: attempt }] : [] }, next: undefined };
      if (url.includes("/pulls?")) return { body: [], next: undefined };
      return { body: annotations[Number(/check-runs\/(\d+)\/annotations/u.exec(url)?.[1])] ?? [], next: undefined };
    };
    const results = await retryAll({ get, repo: "ownmcp/ownmcp", post: async (url) => posted.push(url) }, { id, attempt: 1 });
    return { posted, verdicts: results.map(({ run, verdict }) => [run.id, verdict]) };
  };

  test.each(["platform.yml", "release.yml"])("reruns the nightly run of %s when a train has ended", async (file) => {
    expect(await after(7, "success", { file })).toEqual({ posted: rerun(nightly), verdicts: [[7, "kept"], [nightly, "rerun"]] });
  });

  test("reruns the third attempt of the nightly run, and leaves the fourth alone", async () => {
    expect((await after(7, "success", { attempt: 3 })).posted).toEqual(rerun(nightly));
    expect(await after(7, "success", { attempt: 4 })).toEqual({ posted: [], verdicts: [[7, "kept"], [nightly, "given up"]] });
  });

  test("leaves the Mac to a train that runs again", async () => {
    expect(await after(7, "cancelled")).toEqual({ posted: rerun(7), verdicts: [[7, "rerun"]] });
  });

  test("reads the nightly run once when it is the run of the event", async () => {
    expect(await after(nightly, "cancelled")).toEqual({ posted: rerun(nightly), verdicts: [[nightly, "rerun"]] });
    expect(await after(nightly, "failure", { lost: false })).toEqual({ posted: [], verdicts: [[nightly, "kept"]] });
  });

  test("leaves a nightly run alone that has not ended", async () => {
    expect(await after(7, "success", { status: "in_progress" })).toEqual({ posted: [], verdicts: [[7, "kept"]] });
  });

  test("leaves a nightly run alone that is red", async () => {
    expect(await after(7, "success", { lost: false })).toEqual({ posted: [], verdicts: [[7, "kept"], [nightly, "kept"]] });
  });
});

describe("the retry of run 52249355556, whose Mac test was red and then lost its Mac", () => {
  const id = 52249355556;
  const notes: Readonly<Record<number, readonly string[]>> = {
    161576946006: [acquisitionFailure, capacity],
    161576946121: ["Process completed with exit code 1.", capacity],
    161576946341: ["Process completed with exit code 1.", "The job platform / platform macos-latest has the test.", capacity],
    161589006647: [acquisitionFailure, capacity],
    161589008205: [],
    161589008774: [],
  };

  const retried = async (attempt: 1 | 2, stoppedNow?: number) => {
    const { jobs }: { readonly jobs: readonly { readonly id: number; readonly started_at: string; readonly completed_at: string }[] } = await Bun.file(new URL(`fixtures/lost-macs/attempt-${attempt}.json`, import.meta.url)).json();
    const listed = jobs.map((job) => (job.id === stoppedNow ? { ...job, completed_at: "2026-12-28T08:10:00Z" } : job));
    const posted: string[] = [];
    const get: Get = async (url) => {
      if (url === `repos/ownmcp/ownmcp/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`) return { body: { total_count: listed.length, jobs: listed }, next: undefined };
      if (url === `repos/ownmcp/ownmcp/actions/runs/${id}`) return { body: { id, name: "platform", status: "completed", run_attempt: attempt, event: "pull_request", head_sha: head, head_repository: { full_name: "ownmcp/ownmcp" }, pull_requests: [{ head: { sha: head } }] }, next: undefined };
      const check = Number(/^repos\/ownmcp\/ownmcp\/check-runs\/(\d+)\/annotations\?per_page=100$/u.exec(url)?.[1]);
      const messages = check === stoppedNow ? ["The run was canceled by @stickerdaniel."] : notes[check];
      if (messages === undefined) throw new Error(`unexpected request ${url}`);
      return { body: messages.map((message) => ({ message })), next: undefined };
    };
    const verdict = await retry({ get, post: async (url) => posted.push(url), repo: "ownmcp/ownmcp", run: { id, attempt } });
    return { posted, verdict };
  };

  test("leaves the first attempt alone, which has a red test", async () => {
    expect(await retried(1)).toEqual({ posted: [], verdict: "kept" });
  });

  test("starts the second attempt again, which has no test", async () => {
    expect(await retried(2)).toEqual({ posted: rerun(id), verdict: "rerun" });
  });

  test("leaves the second attempt alone when a person stopped one of its Macs", async () => {
    expect(await retried(2, 161589008774)).toEqual({ posted: [], verdict: "kept" });
  });
});

describe("the retry of run 52344266491, whose workflow lint hung in git fetch until its time limit", () => {
  type Step = { readonly name: string; readonly conclusion: string; readonly started_at?: string; readonly completed_at?: string };
  type Job = { readonly id: number; readonly name: string; readonly conclusion: string; readonly steps: readonly Step[] };
  const id = 52344266491;
  const lint = 161895213297;
  const desktop = 161895213354;
  const timedOut = ["The job has exceeded the maximum execution time of 5m0s", "The operation was canceled."];
  const recorded = async (): Promise<readonly Job[]> => (await Bun.file(new URL("fixtures/hung-checkout/attempt-1.json", import.meta.url)).json()).jobs;
  const withLint = (jobs: readonly Job[], change: Partial<Job>): readonly Job[] => jobs.map((job) => (job.id === lint ? { ...job, ...change } : job));

  const retried = async (attempts: readonly (readonly Job[])[], notes: Readonly<Record<number, readonly string[]>> = {}) => {
    const attempt = attempts.length;
    const posted: string[] = [];
    const get: Get = async (url) => {
      const listed = /\/attempts\/(\d+)\/jobs\?per_page=100$/u.exec(url)?.[1];
      if (listed !== undefined) return { body: { jobs: attempts[Number(listed) - 1] }, next: undefined };
      if (url === `repos/ownmcp/ownmcp/actions/runs/${id}`) return { body: { id, status: "completed", run_attempt: attempt, event: "pull_request", head_sha: head, head_repository: { full_name: "ownmcp/ownmcp" }, pull_requests: [{ head: { sha: head } }] }, next: undefined };
      const check = Number(/\/check-runs\/(\d+)\/annotations\?per_page=100$/u.exec(url)?.[1]);
      return { body: (notes[check] ?? timedOut).map((message) => ({ message })), next: undefined };
    };
    const verdict = await retry({ get, post: async (url) => posted.push(url), repo: "ownmcp/ownmcp", run: { id, attempt } });
    return { posted, verdict };
  };

  const restarted = { posted: rerun(id), verdict: "rerun" as const };
  const left = { posted: [] as string[], verdict: "kept" as const };

  test("starts the hung job again", async () => {
    expect(await retried([await recorded()])).toEqual(restarted);
  });

  test("starts it again beside a job that no runner acquired", async () => {
    const jobs = (await recorded()).map((job) => (job.id === desktop ? { ...job, conclusion: "cancelled", steps: [] } : job));
    expect(await retried([jobs], { [desktop]: [acquisitionFailure] })).toEqual(restarted);
  });

  test("leaves a job alone that hung in two attempts in a row", async () => {
    const jobs = await recorded();
    expect(await retried([jobs, jobs])).toEqual(left);
  });

  test("starts it again when the attempt before lost it to another reason", async () => {
    const jobs = await recorded();
    const lost = withLint(jobs, { id: 1, steps: [] });
    expect(await retried([lost, jobs], { 1: [acquisitionFailure] })).toEqual(restarted);
  });

  describe("whose checkout failed by itself", () => {
    const after = (seconds: number) => new Date(Date.parse("2026-12-28T17:09:25Z") + seconds * 1000).toISOString();
    const failed = async (seconds: number, stopped = "Run actions/checkout@"): Promise<readonly Job[]> => {
      const jobs = await recorded();
      const steps = (jobs.find((job) => job.id === lint)?.steps ?? []).map((step) => (step.name.startsWith(stopped) ? { ...step, conclusion: "failure", started_at: after(0), completed_at: after(seconds) } : step.conclusion === "cancelled" ? { ...step, conclusion: "success" } : step));
      return withLint(jobs, { conclusion: "failure", steps });
    };

    test.each([
      ["at its limit of three minutes", 180],
      ["after git gave up three stalled transfers", 121],
    ])("starts again %s", async (_, seconds) => {
      expect(await retried([await failed(seconds)])).toEqual(restarted);
    });

    test("stays when the attempt before hung until the job limit", async () => {
      expect(await retried([withLint(await recorded(), { id: 1 }), await failed(180)])).toEqual(left);
    });

    test("stays when git asked three times for a missing commit", async () => {
      expect(await retried([await failed(40)])).toEqual(left);
    });

    test("stays when a later step failed after three minutes", async () => {
      expect(await retried([await failed(180, "Verify the action lock")])).toEqual(left);
    });
  });

  test("leaves it alone when a person cancelled it in its checkout", async () => {
    expect(await retried([await recorded()], { [lint]: ["The run was canceled by @stickerdaniel."] })).toEqual(left);
  });

  test("leaves it alone when a later step reached the time limit", async () => {
    const jobs = await recorded();
    const steps = (jobs.find((job) => job.id === lint)?.steps ?? []).map((step) => (step.name.startsWith("Run actions/checkout@") ? { ...step, conclusion: "success" } : step.name === "Verify the action lock" ? { ...step, conclusion: "cancelled" } : step));
    expect(await retried([withLint(jobs, { steps })])).toEqual(left);
  });

  test("leaves it alone beside a red job", async () => {
    const jobs = (await recorded()).map((job) => (job.id === desktop ? { ...job, conclusion: "failure" } : job));
    expect(await retried([jobs], { [desktop]: ["Process completed with exit code 1."] })).toEqual(left);
  });
});

test.each<[string, string, boolean]>([
  ["failure", "feat/one", true],
  ["cancelled", "feat/one", true],
  ["success", "feat/one", false],
  ["success", "train/1", true],
  ["success", "main", false],
])("a run that ends with %s on %s starts the retry: %p", async (conclusion, head_branch, expected) => {
  const parsed: unknown = Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/retry.yml", import.meta.url)).text());
  const condition = String(field(field(field(parsed, "jobs"), "rerun"), "if"));
  const evaluate = new Function("github", "contains", "fromJSON", "startsWith", `return (${condition});`);
  expect(evaluate({ event: { workflow_run: { conclusion, head_branch } } }, (list: readonly string[], item: string) => list.includes(item), JSON.parse, (text: string, start: string) => text.startsWith(start))).toBe(expected);
});
