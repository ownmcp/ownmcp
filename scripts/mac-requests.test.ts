import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { acquisitionFailure, retry } from "./acquisition.ts";
import { field, type Get } from "./github.ts";
import { decide, macosTests, readCommits } from "./main-packages.ts";
import { ci, dependencyReview, packages, platform, report } from "./required.ts";
import { cacheRequest, trainRunOn } from "./tested-trees.ts";

type Step = readonly [name: string, conclusion: string];
type Listed = { readonly name: string; readonly conclusion: string; readonly started?: string; readonly attempt?: number; readonly completed?: string; readonly steps?: readonly Step[] };

const before = "2026-12-24T19:24:13Z";
const attemptStart = "2026-12-24T20:11:01Z";
const after = "2026-12-24T20:13:03Z";
const [first, second, third] = ["platform / platform macos-latest", "platform 2 / platform macos-latest", "platform 3 / platform macos-latest"] as const;

const setUp: Step = ["Set up job", "success"];
const done: Step = ["Complete job", "success"];
const leaves = (conclusion: string): Step => ["Leave the test to the first Mac", conclusion];

const tester = (name: string, conclusion = "success", started = after): Listed => ({ name, conclusion, started, steps: [setUp, leaves("success"), ["Run actions/checkout", "success"], ["Test the shell", conclusion], ["Record the tested candidate", "success"], done] });
const left = (name: string, record = "skipped", leave = leaves("failure")): Listed => ({ name, conclusion: "failure", started: after, steps: [setUp, leave, ["Run actions/checkout", "skipped"], ["Test the shell", "skipped"], ["Record the tested candidate", record], done] });
const lost = (name: string): Listed => ({ name, conclusion: "cancelled", started: attemptStart, steps: [] });
type Noted = Listed & { readonly notes?: readonly string[] };
const lostBefore = (name: string): Noted => ({ ...lost(name), completed: before, notes: [] });
const stopped = (name: string): Noted => ({ ...lost(name), notes: ["The run was canceled by @stickerdaniel."] });

const succeeded = (names: readonly string[]): readonly Listed[] => names.map((name) => ({ name, conclusion: "success", started: before }));
const besides: readonly Listed[] = ["platform", "platform 2", "platform 3"].map((call) => ({ name: `${call} / check ubuntu-latest`, conclusion: "skipped" }));

const jobsPage = (jobs: readonly Listed[]) => ({
  total_count: jobs.length,
  jobs: jobs.map(({ name, conclusion, started = after, attempt = 2, completed = "2026-12-24T21:03:03Z", steps = [setUp, done] }, index) => ({ id: index + 1, run_attempt: attempt, name, status: "completed", conclusion, started_at: started, completed_at: completed, steps: steps.map(([step, result], number) => ({ name: step, status: "completed", conclusion: result, number: number + 1 })) })),
});

const skipped = (names: readonly string[]): readonly Listed[] => names.map((name) => ({ name, conclusion: "skipped" }));

describe("the verdict on a train that asked for several Macs", () => {
  const train = "4c3d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f";
  const member = "1f0c7de06a3b4c5d8e9f00112233445566778899";

  const judged = async (requests: readonly Listed[], event = "pull_request") => {
    const jobs = [
      [ci.workflow, ci.shapes[0].map((name) => (name === "platform macos-latest" ? { name, conclusion: "skipped" } : { name, conclusion: "success" }))],
      [dependencyReview.workflow, succeeded(dependencyReview.shapes[0])],
      [packages.workflow, succeeded(packages.shapes[0])],
      [platform.workflow, [...succeeded(["tested tree"]), ...requests]],
    ] as const;
    const get: Get = async (url) => {
      const [, file, sha] = /^repos\/ownmcp\/ownmcp\/actions\/workflows\/([a-z-]+\.yml)\/runs\?head_sha=([0-9a-f]{40})&per_page=100$/u.exec(url) ?? [];
      if (file !== undefined && sha !== undefined) {
        const id = jobs.findIndex(([workflow]) => workflow.endsWith(`/${file}`));
        const run = { id: id + 1, path: jobs[id]?.[0], head_sha: sha, head_branch: event === "push" ? "main" : sha === train ? "train/1" : "member/a", head_repository: { full_name: "ownmcp/ownmcp" }, status: "completed", conclusion: "failure", event, run_attempt: 2, html_url: `https://github.com/ownmcp/ownmcp/actions/runs/${id + 1}` };
        return { body: { total_count: 1, workflow_runs: [run] }, next: undefined };
      }
      if (url === `repos/ownmcp/ownmcp/compare/${train}...main?per_page=1`) return { body: { status: "identical" }, next: undefined };
      if (url === `repos/ownmcp/ownmcp/contents/${ci.workflow}?ref=${train}`) return { body: { content: Buffer.from(JSON.stringify({ jobs: Object.fromEntries(ci.shapes[0].map((name, index) => [`job_${index}`, { name }])) })).toString("base64") }, next: undefined };
      const list = jobs[Number(/^repos\/ownmcp\/ownmcp\/actions\/runs\/(\d)\/jobs\?filter=latest&per_page=100$/u.exec(url)?.[1]) - 1];
      if (list === undefined) throw new Error(`unexpected request ${url}`);
      return { body: jobsPage(list[1]), next: undefined };
    };
    const { state, summary } = await report({ get, post: async () => ({}), repo: "ownmcp/ownmcp", defaultBranch: "main", members: async () => [member] }, train);
    return { state, summary };
  };

  test.each<[string, readonly Listed[]]>([
    ["one Mac tests and the others leave", [left(first), tester(second), left(third)]],
    ["one Mac tests and GitHub has no other", [lost(first), lost(second), tester(third)]],
    ["one Mac tests, one leaves and one is lost", [tester(first), left(second), lost(third)]],
    ["two Macs test", [tester(first), tester(second), lost(third)]],
    ["the only Mac tests", [tester(first)]],
    ["a Mac was green in an earlier attempt and the others leave again", [tester(first, "success", before), left(second), left(third)]],
    ["a Mac was green in an earlier attempt and GitHub has no other", [tester(first, "success", before), lost(second), lost(third)]],
  ])("passes when %s", async (_, requests) => {
    expect((await judged([...requests, ...besides])).state).toBe("success");
  });

  const single = skipped(["platform 2", "platform 3"]);
  test.each<[string, readonly Listed[], string]>([
    ["passes", [tester(first), ...skipped(["platform / check ubuntu-latest"]), ...single], "success"],
    ["passes, with a tree that a train had tested,", [...skipped(["platform"]), ...single], "success"],
    ["fails, with a red Mac,", [tester(first, "failure"), ...skipped(["platform / check ubuntu-latest"]), ...single], "failure"],
    ["fails, with a second Mac that was cancelled,", [tester(first), ...skipped(["platform / check ubuntu-latest", "platform 2"]), { name: "platform 3", conclusion: "cancelled" }], "failure"],
  ])("%s on main, which asks for one Mac", async (_, jobs, state) => {
    expect((await judged(jobs, "push")).state).toBe(state as "failure");
  });

  const nobody = `${first} did not run.`;
  test.each<[string, readonly Listed[], string]>([
    ["every Mac leaves", [left(first), left(second), left(third)], nobody],
    ["GitHub has no Mac", [lost(first), lost(second), lost(third)], nobody],
    ["one Mac leaves and GitHub has no other", [lost(first), left(second), lost(third)], nobody],
    ["the test breaks off in the middle", [tester(first, "cancelled"), left(second), left(third)], `${first} ended with cancelled.`],
    ["the test is red", [left(first), left(second), tester(third, "failure")], `${first} ended with failure.`],
    ["one of two tests is red", [tester(first), tester(second, "failure"), left(third)], `${first} ended with failure.`],
    ["the first of two tests is red", [tester(first, "failure"), tester(second), left(third)], `${first} ended with failure.`],
    ["one of two tests breaks off", [tester(first), tester(second, "cancelled"), left(third)], `${first} ended with cancelled.`],
    ["a Mac that left runs a later step", [tester(first), left(second, "success"), left(third)], `${first} ended with failure.`],
    ["a Mac fails at a step with a similar name", [tester(first), left(second, "skipped", ["Leave the test to the first Macs", "failure"]), left(third)], `${first} ended with failure.`],
    ["a Mac fails before the step", [tester(first), { name: second, conclusion: "failure", steps: [["Set up job", "failure"], leaves("failure"), done] }, left(third)], `${first} ended with failure.`],
    ["a Mac runs a step before it leaves", [tester(first), { name: second, conclusion: "failure", steps: [setUp, ["Test the shell", "success"], leaves("failure"), done] }, left(third)], `${first} ended with failure.`],
    ["a Mac fails without a step", [tester(first), { name: second, conclusion: "failure", steps: [] }, left(third)], `${first} ended with failure.`],
    ["a Mac fails right after a green first step", [tester(first), left(second, "skipped", leaves("success")), left(third)], `${first} ended with failure.`],
    ["a Mac is cancelled while it leaves", [tester(first), { ...left(second), conclusion: "cancelled" }, left(third)], `${first} ended with cancelled.`],
    ["a Mac is skipped", [tester(first), { name: second, conclusion: "skipped", steps: [] }, left(third)], `${first} ended with skipped.`],
    ["the newest test of a Mac is red and another is green", [tester(first, "failure", before), tester(second), left(third)], `${first} ended with failure.`],
    ["a fourth Mac tests", [left(first), left(second), left(third), tester("platform 4 / platform macos-latest")], "holds the job platform 4 / platform macos-latest"],
    ["a fourth Mac tests too", [tester(first), left(second), tester("platform 4 / platform macos-latest", "failure")], "holds the job platform 4 / platform macos-latest"],
    ["another job of the call tests", [left(first), left(second), tester("platform 3 / platform macos-latest-xlarge")], "holds the job platform 3 / platform macos-latest-xlarge"],
    ["two Macs have one name", [tester(first), tester(first), left(second)], `${first} ran 2 times.`],
  ])("fails when %s", async (_, requests, reason) => {
    const { state, summary } = await judged([...requests, ...besides]);
    expect(state).toBe("failure");
    expect(summary).toContain(reason);
  });
});

describe("the retry of a train that asked for several Macs", () => {
  const retried = async (requests: readonly Noted[], others: readonly Noted[] = succeeded(["tested tree"])) => {
    const run = "repos/ownmcp/ownmcp/actions/runs/7";
    const jobs: readonly Noted[] = [...others, ...requests, ...besides];
    const answers: Readonly<Record<string, unknown>> = {
      [run]: { id: 7, name: "platform", status: "completed", run_attempt: 2, event: "pull_request", head_sha: "a", head_repository: { full_name: "ownmcp/ownmcp" }, pull_requests: [{ head: { sha: "a" } }] },
      [`${run}/attempts/2/jobs?per_page=100`]: jobsPage(jobs),
    };
    const get: Get = async (url) => {
      const check = /^repos\/ownmcp\/ownmcp\/check-runs\/(\d+)\/annotations\?per_page=100$/u.exec(url)?.[1];
      if (check !== undefined) return { body: (jobs[Number(check) - 1]?.notes ?? [acquisitionFailure]).map((message) => ({ annotation_level: "failure", message })), next: undefined };
      if (!(url in answers)) throw new Error(`unexpected request ${url}`);
      return { body: answers[url], next: undefined };
    };
    const posted: string[] = [];
    await retry({ get, post: async (url) => posted.push(url), repo: "ownmcp/ownmcp", run: { id: 7, attempt: 2 } });
    return posted;
  };
  const again = ["repos/ownmcp/ownmcp/actions/runs/7/rerun-failed-jobs"];

  test.each<[string, readonly Noted[], readonly string[]]>([
    ["asks again when GitHub had no Mac", [lost(first), lost(second), lost(third)], again],
    ["leaves the lost Macs alone beside a green test of an earlier attempt", [tester(first, "success", before), lost(second), lost(third)], []],
    ["leaves the lost Macs alone beside a green test", [tester(first), lost(second), lost(third)], []],
    ["leaves a red test alone", [tester(first, "failure"), lost(second), lost(third)], []],
    ["leaves the Macs alone that left the test", [tester(first), left(second), lost(third)], []],
    ["asks again when a second try of one Mac is lost beside the first results of the others", [lost(first), left(second), lostBefore(third)], again],
    ["asks again when a second try of one Mac is lost and the others had left", [lost(first), left(second), left(third)], again],
    ["leaves a red test alone beside a Mac that left and a lost one", [tester(first, "failure"), left(second), lost(third)], []],
    ["leaves a broken-off test alone beside a Mac that left and a lost one", [tester(first, "cancelled"), left(second), lost(third)], []],
    ["leaves the Macs alone when all of them left", [left(first), left(second), left(third)], []],
    ["leaves the Macs alone when none was lost in this try", [left(first), lostBefore(second), lostBefore(third)], []],
    ["leaves a Mac alone that a person stopped beside a lost one", [lost(first), left(second), stopped(third)], []],
  ])("%s", async (_, requests, expected) => {
    expect(await retried(requests)).toEqual([...expected]);
  });

  test.each<[string, Noted]>([
    ["red", { name: "platform / check ubuntu-latest", conclusion: "failure" }],
    ["stopped by a person", stopped("platform / check ubuntu-latest")],
    ["lost in an earlier try", lostBefore("platform / check ubuntu-latest")],
  ])("leaves the lost Mac alone beside a Linux job that was %s", async (_, job) => {
    expect(await retried([lost(first), left(second), left(third)], [job])).toEqual([]);
  });

  test("asks again for another lost job beside a green test", async () => {
    expect(await retried([tester(first)], [lost("tested tree")])).toEqual(again);
  });
});

describe.each(["failure", "cancelled"])("a tree on main that a train had tested on one of its Macs, in a run that ended with %s", (ending) => {
  const tree = "7a784e98c1f04b5d8e6f90a1b2c3d4e5f6a7b8c9";
  const sha = "5e6f7a8b9c0d1e2f3a4b5c6d7e8f90a1b2c3d4e5";
  const now = Date.parse("2026-12-25T14:00:00Z");
  const source = (requests: readonly Listed[], others = succeeded(["tested tree"])) => ({
    repo: "ownmcp/ownmcp",
    branch: "main",
    now,
    get: (async (url) => {
      const { pathname, searchParams } = new URL(url, "https://api.github.com/");
      if (pathname.endsWith("/workflows/platform.yml/runs")) {
        const pushed = { id: 6, event: "push", html_url: "https://github.com/ownmcp/ownmcp/actions/runs/6", head_sha: sha };
        const ofTrain = { id: 7, event: "pull_request", html_url: "https://github.com/ownmcp/ownmcp/actions/runs/7", conclusion: ending, head_sha: "a", head_branch: "train/1", head_repository: { full_name: "ownmcp/ownmcp" }, head_commit: { tree_id: tree } };
        const listed = searchParams.get("event") === "pull_request" ? (searchParams.get("status") === ending ? [ofTrain] : []) : searchParams.has("head_sha") || searchParams.get("event") === "push" ? [pushed] : [];
        return { body: { total_count: listed.length, workflow_runs: listed }, next: undefined };
      }
      if (pathname.endsWith("/pulls")) return { body: [{ head: { sha: "a" }, base: { ref: "main" } }], next: undefined };
      if (pathname.endsWith("/commits")) return { body: [{ sha, commit: { tree: { sha: tree }, committer: { date: "2026-12-25T08:00:00Z" } } }], next: undefined };
      if (pathname.endsWith("/runs/6/jobs")) return { body: jobsPage([...succeeded(["tested tree"]), ...skipped(["platform", "platform 2", "platform 3"])]), next: undefined };
      if (pathname.endsWith("/runs/7/jobs")) return { body: jobsPage([...others, ...requests, ...besides].filter(({ attempt = 2 }) => attempt === 2 || searchParams.get("filter") === "all")), next: undefined };
      throw new Error(`unexpected request ${url}`);
    }) satisfies Get,
  });
  const withoutCache: Listed = { ...tester(second), steps: [setUp, leaves("success"), [cacheRequest, "success"], done] };

  test.each<[string, readonly Listed[], boolean, string]>([
    ["the second Mac tested it", [left(first), tester(second), left(third)], true, "clear"],
    ["the first Mac tested it and GitHub had no other", [tester(first), lost(second), lost(third)], true, "clear"],
    ["the second attempt got its Macs", [...[first, second, third].map((name) => ({ ...lost(name), attempt: 1 })), left(first), tester(second), left(third)], true, "clear"],
    ["the second attempt is green after a red one", [...[lost(first), tester(second, "failure", before), left(third)].map((job) => ({ ...job, attempt: 1, completed: attemptStart })), lost(first), tester(second), left(third)], true, "clear"],
    ["the test is red", [left(first), tester(second, "failure"), left(third)], false, "untested"],
    ["the test broke off and the others left", [tester(first, "cancelled"), left(second), left(third)], false, "untested"],
    ["the test broke off and GitHub had no other Mac", [lost(first), lost(second), tester(third, "cancelled")], false, "untested"],
    ["every Mac left", [left(first), left(second), left(third)], false, "untested"],
    ["GitHub had no Mac", [lost(first), lost(second), lost(third)], false, "untested"],
    ["the second Mac found an empty cache", [left(first), withoutCache, left(third)], false, "untested"],
  ])("gets its answer when %s", async (_, requests, skips, state) => {
    expect((await trainRunOn({ ...source(requests), workflow: macosTests.workflow, jobs: macosTests.jobs }, tree)) !== undefined).toBe(skips);
    expect(decide(await readCommits({ ...source(requests), watched: macosTests }), now, macosTests).name).toBe(state as "clear");
  });

  test("needs its own Mac when another job of the train is red", async () => {
    const requests = [left(first), tester(second), left(third)];
    expect(await trainRunOn({ ...source(requests, [{ name: "tested tree", conclusion: "failure" }]), workflow: macosTests.workflow, jobs: macosTests.jobs }, tree)).toBeUndefined();
  });
});

describe("the first step of each Mac", () => {
  type Asked = { readonly id: number; readonly name: string; readonly status: string; readonly conclusion: string | null; readonly started_at: string; readonly runner_name: string | null; readonly steps: readonly { readonly name: string; readonly conclusion: string | null }[] };
  const asked = (name: string, id: number, started_at: string, status = "in_progress", conclusion: string | null = null, steps: readonly Step[] = [setUp, leaves("success")]): Asked => ({
    id,
    name,
    status,
    conclusion,
    started_at,
    runner_name: status === "queued" ? "" : `GitHub Actions ${id}`,
    steps: steps.map(([step, result]) => ({ name: step, conclusion: result })),
  });
  const own = asked(second, 20, "2026-12-24T20:13:28Z");
  const earlier = asked(first, 30, "2026-12-24T20:13:03Z");
  const later = asked(third, 10, "2026-12-24T20:13:39Z");

  const leavesTest = async (answer: unknown, runner = own.runner_name): Promise<boolean> => {
    const jobs = field(Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text()), "jobs");
    const [step] = field(field(jobs, "platform_macos"), "steps") as readonly unknown[];
    expect(field(step, "env")).toEqual({ GH_TOKEN: "${{ github.token }}" });
    const requests: string[] = [];
    const folder = await mkdtemp(join(tmpdir(), "first-mac-"));
    const variables = join(folder, "env");
    const server = Bun.serve({
      port: 0,
      fetch: ({ url, headers }) => {
        const { pathname, search } = new URL(url);
        requests.push(`${pathname}${search} ${headers.get("authorization")}`);
        return answer instanceof Response ? answer : Response.json(answer);
      },
    });
    try {
      const env = { ...process.env, GH_TOKEN: "token", GITHUB_API_URL: `http://127.0.0.1:${server.port}`, GITHUB_REPOSITORY: "ownmcp/ownmcp", GITHUB_RUN_ID: "7", RUNNER_NAME: runner ?? "", GITHUB_ENV: variables };
      const { exitCode } = await $`bash --noprofile --norc -eo pipefail -c ${String(field(step, "run"))}`.env(env).quiet().nothrow();
      expect(requests).toEqual(["/repos/ownmcp/ownmcp/actions/runs/7/jobs?filter=latest&per_page=100 Bearer token"]);
      expect((await Bun.file(variables).exists()) ? await Bun.file(variables).text() : "").toBe(exitCode === 0 ? "" : "LEFT_THE_TEST=true\n");
      return exitCode !== 0;
    } finally {
      await server.stop(true);
      await rm(folder, { recursive: true, force: true });
    }
  };

  test.each<[string, readonly Asked[], boolean]>([
    ["leaves the test to a Mac that started earlier", [own, earlier, later], true],
    ["keeps the test when it started first", [own, later], false],
    ["leaves the test to the smaller id after the same start", [own, { ...later, started_at: own.started_at }], true],
    ["keeps the test with the smaller id after the same start", [own, { ...earlier, started_at: own.started_at }], false],
    ["leaves the test when another Mac was green before", [own, asked(third, 10, "2026-12-24T19:24:13Z", "completed", "success")], true],
    ["leaves the test when another Mac is green in the meantime", [own, asked(third, 10, "2026-12-24T20:13:39Z", "completed", "success")], true],
    ["leaves the test when another Mac is red already", [own, asked(first, 30, "2026-12-24T20:13:03Z", "completed", "failure")], true],
    ["leaves the test when another Mac broke off already", [own, asked(first, 30, "2026-12-24T20:13:03Z", "completed", "cancelled")], true],
    ["keeps the test when another Mac left", [own, asked(first, 30, "2026-12-24T20:13:03Z", "completed", "failure", [setUp, leaves("failure")])], false],
    ["keeps the test when another Mac failed before the step", [own, asked(first, 30, "2026-12-24T20:13:03Z", "completed", "failure", [["Set up job", "failure"], leaves("skipped")])], false],
    ["keeps the test when another Mac was lost", [own, asked(first, 30, "2026-12-24T20:11:18Z", "completed", "cancelled", [])], false],
    ["keeps the test when the others wait", [own, asked(first, 30, "2026-12-24T20:11:18Z", "queued"), asked(third, 10, "2026-12-24T20:11:18Z", "queued")], false],
    ["keeps the test beside an older job of another name", [own, asked("tested tree", 1, "2026-12-24T20:11:03Z", "completed", "success"), asked("platform 4 / platform macos-latest", 2, "2026-12-24T20:13:03Z"), asked("platform / platform macos-latest-xlarge", 3, "2026-12-24T20:13:03Z")], false],
    ["keeps the test when the list lacks it", [earlier, later], false],
    ["keeps the test when the list lacks it beside a green Mac", [asked(first, 30, "2026-12-24T20:13:03Z", "completed", "success")], false],
    ["keeps the test when the list holds its runner twice", [own, { ...own, name: first, id: 21 }, { ...earlier, name: third }], false],
    ["keeps the test when the list is empty", [], false],
  ])("%s", async (_, jobs, expected) => {
    expect(await leavesTest({ total_count: jobs.length, jobs })).toBe(expected);
  });

  test.each<[string, () => unknown]>([
    ["refuses the list", () => new Response(JSON.stringify({ jobs: [own, earlier] }), { status: 403 })],
    ["answers without a list", () => ({ message: "Not Found" })],
    ["answers with half a list", () => new Response(JSON.stringify({ jobs: [own, earlier] }).slice(0, -9))],
  ])("keeps the test when GitHub %s", async (_, answer) => {
    expect(await leavesTest(answer())).toBe(false);
  });

  test("lets exactly one of three Macs test", async () => {
    const all = [own, earlier, later];
    const left = await Promise.all(all.map(async ({ runner_name }) => leavesTest({ jobs: all }, runner_name)));
    expect(left).toEqual([true, false, true]);
  });
});

test("the first step has the name that the verdict knows", async () => {
  const jobs = field(Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text()), "jobs");
  const steps = field(field(jobs, "platform_macos"), "steps");
  expect(field(Array.isArray(steps) ? steps[0] : undefined, "name")).toBe(leaves("failure")[0]);
});

test("each job of the verdict checks out the list of the Macs", async () => {
  const jobs = field(Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/required.yml", import.meta.url)).text()), "jobs");
  for (const job of ["required", "members"]) {
    const steps = field(field(jobs, job), "steps");
    const lists = (Array.isArray(steps) ? steps : []).map((step) => field(field(step, "with"), "sparse-checkout")).filter((paths) => typeof paths === "string");
    expect(lists.map((paths) => paths.split("\n").includes("scripts/mac-requests.ts"))).toEqual([true]);
  }
});
