import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { acquisitionFailure, retry } from "./acquisition.ts";
import { field, type Get } from "./github.ts";
import { testedOnce } from "./mac-requests.ts";
import { decide, macosTests, readCommits } from "./main-packages.ts";
import { ci, dependencyReview, packages, platform, report } from "./required.ts";
import { cacheRequest, testedBy } from "./tested-trees.ts";

type Step = readonly [name: string, conclusion: string];
type Listed = { readonly name: string; readonly conclusion: string; readonly started?: string; readonly attempt?: number; readonly completed?: string; readonly steps?: readonly Step[] };

const before = "2026-12-24T19:24:13Z";
const attemptStart = "2026-12-24T20:11:01Z";
const after = "2026-12-24T20:13:03Z";
const [first, second, third] = ["platform / platform macos-latest", "platform 2 / platform macos-latest", "platform 3 / platform macos-latest"] as const;

const recorder = "platform / recorder macos-latest";

const setUp: Step = ["Set up job", "success"];
const done: Step = ["Complete job", "success"];
const leaves = (conclusion: string): Step => ["Leave the test to the first Mac", conclusion];

const takes = (conclusion: string): Step => ["Take the browser suites", conclusion];
const asks = (conclusion: string): Step => ["Leave the browser suites to the Mac that took them", conclusion];
type Suites = readonly [supervisor: string, executor: string, reader: string, fixture: string];
const suites = ([supervisor, executor, reader, fixture]: Suites): readonly Step[] => [
  ["Test the browser supervisor against Google Chrome Stable", supervisor],
  ["Compare the Chrome build with the one at the job start", "success"],
  ["Test the Chrome executor against the fixture site", executor],
  ["Compare the Chrome build with the one at the job start", "success"],
  ["Test the page reader against the fixture site", reader],
  ["Compare the Chrome build with the one at the job start", "success"],
  ["Test one Chrome per account against the fixture site", fixture],
];
const green: Suites = ["success", "success", "success", "success"];
const none: Suites = ["skipped", "skipped", "skipped", "skipped"];

const firstSteps = (shell: string, ran: Suites): readonly Step[] => [setUp, leaves("success"), takes("skipped"), ["Run actions/checkout", "success"], ["Test the shell", shell], asks(shell === "success" ? "success" : "skipped"), ...suites(ran), ["Record the tested candidate", "success"], done];
const secondSteps = (ran: Suites): readonly Step[] => [setUp, leaves("success"), takes("success"), ["Run actions/checkout", "success"], ["Test the shell", "skipped"], asks("skipped"), ...suites(ran), ["Record the tested candidate", "success"], done];

const tester = (name: string, conclusion = "success", started = after): Listed => ({ name, conclusion, started, steps: firstSteps(conclusion, conclusion === "success" ? green : none) });
const withoutSuites = (name: string, started = after): Listed => ({ name, conclusion: "success", started, steps: firstSteps("success", none) });
const ofSuites = (name: string, fixture = "success", started = after): Listed => ({ name, conclusion: fixture, started, steps: secondSteps(["success", "success", "success", fixture]) });
const left = (name: string, record = "skipped", leave = leaves("failure")): Listed => ({ name, conclusion: "failure", started: after, steps: [setUp, leave, takes("skipped"), ["Run actions/checkout", "skipped"], ["Test the shell", "skipped"], ["Record the tested candidate", record], done] });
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
      [ci.workflow, ci.jobs.map((name) => ({ name, conclusion: name === "platform macos-latest" || name === "recorder macos-latest" ? "skipped" : "success" }))],
      [dependencyReview.workflow, succeeded(dependencyReview.jobs)],
      [packages.workflow, succeeded(packages.jobs)],
      [platform.workflow, [...succeeded(requests.some(({ name }) => name === "platform" || name === recorder) ? ["tested tree"] : ["tested tree", recorder]), ...requests]],
    ] as const;
    const get: Get = async (url) => {
      const [, file, sha] = /^repos\/ownmcp\/ownmcp\/actions\/workflows\/([a-z-]+\.yml)\/runs\?head_sha=([0-9a-f]{40})&per_page=100$/u.exec(url) ?? [];
      if (file !== undefined && sha !== undefined) {
        const id = jobs.findIndex(([workflow]) => workflow.endsWith(`/${file}`));
        const run = { id: id + 1, path: jobs[id]?.[0], head_sha: sha, head_branch: event === "push" ? "main" : sha === train ? "train/1" : "member/a", head_repository: { full_name: "ownmcp/ownmcp" }, status: "completed", conclusion: "failure", event, run_attempt: 2, html_url: `https://github.com/ownmcp/ownmcp/actions/runs/${id + 1}` };
        return { body: { total_count: 1, workflow_runs: [run] }, next: undefined };
      }
      if (url === `repos/ownmcp/ownmcp/compare/${train}...main?per_page=1`) return { body: { status: "identical" }, next: undefined };
      if (url === `repos/ownmcp/ownmcp/contents/${ci.workflow}?ref=${train}`) return { body: { content: Buffer.from(JSON.stringify({ jobs: Object.fromEntries(ci.jobs.map((name, index) => [`job_${index}`, { name }])) })).toString("base64") }, next: undefined };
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
    ["the first Mac tests all but the browser suites and the second takes them", [withoutSuites(first), ofSuites(second), left(third)]],
    ["the third Mac tests all but the browser suites and the first takes them", [ofSuites(first), lost(second), withoutSuites(third)]],
    ["both Macs ran the browser suites", [tester(first), ofSuites(second), left(third)]],
    ["the Mac of the browser suites alone ran again", [withoutSuites(first, before), ofSuites(second), { ...left(third), started: before }]],
    ["the first Mac alone ran again beside green browser suites", [withoutSuites(first), ofSuites(second, "success", before), left(third)]],
    ["the only Mac tests in the steps from before the browser suites could move", [{ ...tester(first), steps: [setUp, leaves("success"), ...suites(green), ["Test the shell", "success"], done] }, lost(second), lost(third)]],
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
    ["fails, with a Mac that left the browser suites,", [withoutSuites(first), ...skipped(["platform / check ubuntu-latest"]), ...single], "failure"],
    ["fails, with a second Mac that was cancelled,", [tester(first), ...skipped(["platform / check ubuntu-latest", "platform 2"]), { name: "platform 3", conclusion: "cancelled" }], "failure"],
  ])("%s on main, which asks for one Mac", async (_, jobs, state) => {
    expect((await judged(jobs, "push")).state).toBe(state as "failure");
  });

  const nobody = `${first} did not run.`;
  test.each<[string, readonly Listed[], string]>([
    ["every Mac leaves", [left(first), left(second), left(third)], nobody],
    ["GitHub has no Mac", [lost(first), lost(second), lost(third)], nobody],
    ["one Mac leaves and GitHub has no other", [lost(first), left(second), lost(third)], nobody],
    ["the second Mac is red after the first is done", [withoutSuites(first), ofSuites(second, "failure"), left(third)], `${first} ended with failure.`],
    ["the second Mac is lost halfway", [withoutSuites(first), { ...ofSuites(second), conclusion: "cancelled", steps: secondSteps(["success", "cancelled", "skipped", "skipped"]) }, left(third)], `${first} ended with cancelled.`],
    ["the second Mac is cancelled before it starts again", [withoutSuites(first, before), lost(second), left(third)], nobody],
    ["the browser suites are red on the second Mac and green on the first", [tester(first), ofSuites(second, "failure"), left(third)], `${first} ended with failure.`],
    ["the second Mac takes the browser suites and runs none", [withoutSuites(first), { ...ofSuites(second), steps: secondSteps(none) }, left(third)], nobody],
    ["the second Mac takes the browser suites and skips the executor", [withoutSuites(first), { ...ofSuites(second), steps: secondSteps(["success", "skipped", "success", "success"]) }, left(third)], nobody],
    ["the second Mac takes the browser suites and skips the page reader", [withoutSuites(first), { ...ofSuites(second), steps: secondSteps(["success", "success", "skipped", "success"]) }, left(third)], nobody],
    ["the first Mac left the browser suites and nobody took them", [withoutSuites(first), left(second), lost(third)], nobody],
    ["two Macs left the browser suites", [withoutSuites(first), withoutSuites(second), lost(third)], nobody],
    ["only the browser suites ran", [lost(first), ofSuites(second), lost(third)], nobody],
    ["two Macs took the browser suites", [ofSuites(first), ofSuites(second), lost(third)], nobody],
    ["the green first Mac lists no steps", [{ ...withoutSuites(first), steps: [] }, ofSuites(second), left(third)], nobody],
    ["the green second Mac lists no steps", [withoutSuites(first), { ...ofSuites(second), steps: [] }, left(third)], nobody],
    ["the first Mac lists no browser suites", [{ ...withoutSuites(first), steps: [setUp, leaves("success"), takes("skipped"), done] }, lost(second), lost(third)], nobody],
    ["the second Mac lists no browser suites", [withoutSuites(first), { ...ofSuites(second), steps: [setUp, leaves("success"), takes("success"), done] }, left(third)], nobody],
    ["two Macs with one name each did a part", [ofSuites(first), ofSuites(first), left(second)], nobody],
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

  describe.each<[string, readonly Listed[], string]>([
    ["one Mac", [tester(first), left(second), lost(third)], first],
    ["two Macs", [withoutSuites(first), ofSuites(second), left(third)], second],
  ])("with the executor in one of two jobs and %s for the rest", (_, macs, tested) => {
    const suite = "Test the Chrome executor against the fixture site";
    const without = macs.map(({ steps = [], ...job }) => ({ ...job, steps: steps.filter(([name]) => name !== suite) }));
    const red = macs.map(({ steps = [], ...job }) => (job.name === tested ? { ...job, conclusion: "failure", steps: steps.map(([name, conclusion]): Step => [name, name === suite ? "failure" : conclusion]) } : { ...job, steps }));
    const beside = (executor: string, conclusion = executor): Listed => ({ name: recorder, conclusion, started: after, steps: [setUp, [suite, executor], done] });
    const plain: Listed = { ...beside("success"), steps: [setUp, done] };
    const redRecorder = `${recorder} ended with failure.`;

    test.each<[string, readonly Listed[], readonly string[]]>([
      ["passes when it is green in the job of the recorder", [...without, beside("success")], []],
      ["passes when it is green in the platform job", [...macs, plain], []],
      ["passes when it is green in both", [...macs, beside("success")], []],
      ["fails when neither job has it", [...without, plain], [nobody]],
      ["fails when the job of the recorder skipped the step", [...without, beside("skipped", "success")], [nobody]],
      ["fails when the job of the recorder was skipped", [...without, { name: recorder, conclusion: "skipped", steps: [] }], [nobody, `${recorder} ended with skipped.`]],
      ["fails when another job has the step", [...without, plain, { ...beside("success"), name: "platform 2 / recorder macos-latest" }], [nobody]],
      ["fails when it is red in the job of the recorder", [...without, beside("failure")], [redRecorder]],
      ["fails when it is red in the job of the recorder and green in the platform job", [...macs, beside("failure")], [redRecorder]],
      ["fails when it is red in the platform job and green in the job of the recorder", [...red, beside("success")], [`${first} ended with failure.`]],
    ])("%s", async (__, requests, reasons) => {
      const { state, summary } = await judged([...requests, ...besides]);
      expect([state, [...(summary.match(/platform \/ (?:platform|recorder) macos-latest (?:did not run|ended with [a-z]+)\./gu) ?? [])].sort()]).toEqual([reasons.length === 0 ? "success" : "failure", reasons.toSorted()]);
    });
  });
});

describe("the test of a train whose run is still open", () => {
  const mac = (requests: readonly Listed[], open: Readonly<Record<string, string>> = {}) => {
    const { jobs } = jobsPage(requests);
    const running = jobs.map((job) => (job.name in open ? { ...job, status: open[job.name], conclusion: null, steps: open[job.name] === "queued" ? [] : job.steps.slice(0, 4) } : job));
    return testedOnce(running).map((job) => ({ name: field(job, "name"), conclusion: field(job, "conclusion") }));
  };

  test.each<[string, readonly Listed[], Readonly<Record<string, string>>, readonly { readonly name: string; readonly conclusion: string | null }[]]>([
    ["has no result while the second Mac works", [withoutSuites(first), ofSuites(second), left(third)], { [second]: "in_progress" }, [{ name: first, conclusion: null }]],
    ["has no result while the second Mac waits for its next try", [withoutSuites(first, before), ofSuites(second), left(third)], { [second]: "queued" }, [{ name: first, conclusion: null }]],
    ["has no result while the first Mac works", [withoutSuites(first), ofSuites(second), left(third)], { [first]: "in_progress" }, [{ name: first, conclusion: null }]],
    ["is missing when the second Mac was lost", [withoutSuites(first), lost(second), left(third)], {}, []],
    ["is green once both are", [withoutSuites(first), ofSuites(second), left(third)], {}, [{ name: first, conclusion: "success" }]],
  ])("%s", (_, requests, open, expected) => {
    expect(mac(requests, open)).toEqual([...expected]);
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
    ["asks again when the Mac of the browser suites is lost in its second try", [withoutSuites(first, before), lost(second), left(third)], again],
    ["asks again when the first Mac is lost in its second try beside green browser suites", [lost(first), ofSuites(second, "success", before), lostBefore(third)], again],
    ["leaves a lost third Mac alone beside a test in two parts", [withoutSuites(first), ofSuites(second), lost(third)], []],
    ["leaves red browser suites alone beside a lost Mac", [withoutSuites(first), ofSuites(second, "failure"), lost(third)], []],
    ["leaves broken-off browser suites alone beside a lost Mac", [withoutSuites(first), ofSuites(second, "cancelled"), lost(third)], []],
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
  const source = (requests: readonly Listed[], others = succeeded(["tested tree", recorder])) => ({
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
  const withoutCache: Listed = { ...tester(second), steps: [...firstSteps("success", green), [cacheRequest, "success"]] };

  test.each<[string, readonly Listed[], boolean, string]>([
    ["the second Mac tested it", [left(first), tester(second), left(third)], true, "clear"],
    ["the first Mac tested it and GitHub had no other", [tester(first), lost(second), lost(third)], true, "clear"],
    ["the second attempt got its Macs", [...[first, second, third].map((name) => ({ ...lost(name), attempt: 1 })), left(first), tester(second), left(third)], true, "clear"],
    ["the second attempt is green after a red one", [...[lost(first), tester(second, "failure", before), left(third)].map((job) => ({ ...job, attempt: 1, completed: attemptStart })), lost(first), tester(second), left(third)], true, "clear"],
    ["two Macs shared the test", [withoutSuites(first), ofSuites(second), left(third)], true, "clear"],
    ["the browser suites were green in their second try", [...[withoutSuites(first), ofSuites(second, "failure"), left(third)].map((job) => ({ ...job, started: before, attempt: 1, completed: attemptStart })), withoutSuites(first, before), ofSuites(second), { ...left(third), started: before }], true, "clear"],
    ["the first Mac left the browser suites and the second is red", [withoutSuites(first), ofSuites(second, "failure"), left(third)], false, "untested"],
    ["the first Mac left the browser suites and the second is lost", [withoutSuites(first), lost(second), left(third)], false, "untested"],
    ["the test is red", [left(first), tester(second, "failure"), left(third)], false, "untested"],
    ["the test broke off and the others left", [tester(first, "cancelled"), left(second), left(third)], false, "untested"],
    ["the test broke off and GitHub had no other Mac", [lost(first), lost(second), tester(third, "cancelled")], false, "untested"],
    ["every Mac left", [left(first), left(second), left(third)], false, "untested"],
    ["GitHub had no Mac", [lost(first), lost(second), lost(third)], false, "untested"],
    ["the second Mac found an empty cache", [left(first), withoutCache, left(third)], true, "clear"],
  ])("gets its answer when %s", async (_, requests, skips, state) => {
    const train = await testedBy({ ...source(requests), workflow: macosTests.workflow, jobs: macosTests.jobs }, tree);
    expect([train !== undefined, train?.asksForCaches ?? false]).toEqual([skips, requests.includes(withoutCache)]);
    expect(decide(await readCommits({ ...source(requests), watched: macosTests }), now, macosTests).name).toBe(state as "clear");
  });

  test("needs its own Mac when another job of the train is red", async () => {
    const requests = [left(first), tester(second), left(third)];
    expect(await testedBy({ ...source(requests, [{ name: "tested tree", conclusion: "failure" }, ...succeeded([recorder])]), workflow: macosTests.workflow, jobs: macosTests.jobs }, tree)).toBeUndefined();
  });
});

const macSteps = async (): Promise<readonly unknown[]> => {
  const jobs = field(Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text()), "jobs");
  const steps = field(field(jobs, "platform_macos"), "steps");
  if (!Array.isArray(steps)) throw new Error("The macOS job holds no steps.");
  return steps;
};
const stepName = (step: unknown): string => String(field(step, "name") ?? `Run ${String(field(step, "uses") ?? field(step, "run"))}`);

type Share = "everything" | "the browser suites" | "all but the browser suites" | "nothing";
const noted: Readonly<Record<string, Share>> = { "": "everything", "TAKES_THE_SUITES=true\n": "the browser suites", "LEFT_THE_SUITES=true\n": "all but the browser suites", "LEFT_THE_TEST=true\n": "nothing" };

const shareAfter = async (name: string, answer: unknown, runner: string): Promise<Share | undefined> => {
  const step = (await macSteps()).find((listed) => field(listed, "name") === name);
  expect(field(step, "env")).toEqual({ GH_TOKEN: "${{ github.token }}" });
  const requests: string[] = [];
  const folder = await mkdtemp(join(tmpdir(), "mac-step-"));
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
    const env = { ...process.env, GH_TOKEN: "token", GITHUB_API_URL: `http://127.0.0.1:${server.port}`, GITHUB_REPOSITORY: "ownmcp/ownmcp", GITHUB_RUN_ID: "7", RUNNER_NAME: runner, GITHUB_ENV: variables };
    const { exitCode } = await $`bash --noprofile --norc -eo pipefail -c ${String(field(step, "run"))}`.env(env).quiet().nothrow();
    expect(requests).toEqual(["/repos/ownmcp/ownmcp/actions/runs/7/jobs?filter=latest&per_page=100 Bearer token"]);
    const share = noted[(await Bun.file(variables).exists()) ? await Bun.file(variables).text() : ""];
    expect(exitCode !== 0).toBe(share === "nothing");
    return share;
  } finally {
    await server.stop(true);
    await rm(folder, { recursive: true, force: true });
  }
};

type Asked = { readonly id: number; readonly run_attempt: number; readonly name: string; readonly status: string; readonly conclusion: string | null; readonly started_at: string; readonly runner_name: string | null; readonly steps: readonly { readonly name: string; readonly status: string; readonly conclusion: string | null }[] };
const listedSteps = (steps: readonly Step[], reached = steps.length): Asked["steps"] => steps.map(([name, conclusion], index) => (index < reached ? { name, status: "completed", conclusion } : { name, status: index === reached ? "in_progress" : "pending", conclusion: null }));
const asked = (name: string, id: number, started_at: string, status = "in_progress", conclusion: string | null = null, steps = listedSteps(firstSteps("success", green), 4)): Asked => ({ id, run_attempt: 2, name, status, conclusion, started_at, runner_name: status === "queued" ? "" : `GitHub Actions ${id}`, steps });
const ended = ({ name, conclusion, steps = [] }: Listed, id: number, started_at: string): Asked => asked(name, id, started_at, "completed", conclusion, listedSteps(steps));
const page = (jobs: readonly Asked[]) => ({ total_count: jobs.length, jobs });
const [sooner, start, latest] = ["2026-12-24T20:13:03Z", "2026-12-24T20:13:28Z", "2026-12-24T20:13:39Z"] as const;
const long = "2026-12-24T19:24:13Z";

const refusals: readonly [string, (jobs: readonly Asked[]) => unknown][] = [
  ["refuses the list", (jobs) => new Response(JSON.stringify({ jobs }), { status: 403 })],
  ["answers without a list", () => ({ message: "Not Found" })],
  ["answers with half a list", (jobs) => new Response(JSON.stringify({ jobs }).slice(0, -9))],
];

describe("the first step of each Mac", () => {
  const own = asked(second, 20, start, "in_progress", null, listedSteps(firstSteps("success", green), 1));
  const shareOf = (jobs: readonly Asked[], runner = own.runner_name ?? "") => shareAfter("Leave the test to the first Mac", page(jobs), runner);
  const working = asked(first, 30, sooner);
  const asking = asked(first, 30, sooner, "in_progress", null, listedSteps(firstSteps("success", green), 5));
  const testingSuites = asked(first, 30, sooner, "in_progress", null, listedSteps(firstSteps("success", green), 6));
  const endingWithoutSuites = asked(first, 30, sooner, "in_progress", null, listedSteps(firstSteps("success", none), 12));
  const inSuites = (name: string, id: number, started_at: string) => asked(name, id, started_at, "in_progress", null, listedSteps(secondSteps(green), 6));

  test.each<[string, readonly Asked[], Share]>([
    ["everything when it started first", [own, asked(third, 10, latest)], "everything"],
    ["everything when the others wait", [own, asked(first, 30, "2026-12-24T20:11:18Z", "queued", null, []), asked(third, 10, "2026-12-24T20:11:18Z", "queued", null, [])], "everything"],
    ["everything when another Mac left", [own, ended(left(first), 30, sooner)], "everything"],
    ["everything when another Mac failed before the step", [own, ended({ name: first, conclusion: "failure", steps: [["Set up job", "failure"], leaves("skipped")] }, 30, sooner)], "everything"],
    ["everything when another Mac was lost", [own, ended(lost(first), 30, "2026-12-24T20:11:18Z")], "everything"],
    ["everything beside an older job of another name", [own, ended({ name: "tested tree", conclusion: "success" }, 1, "2026-12-24T20:11:03Z"), asked("platform 4 / platform macos-latest", 2, sooner), asked("platform / platform macos-latest-xlarge", 3, sooner)], "everything"],
    ["everything when the list lacks it", [working, asked(third, 10, latest)], "everything"],
    ["everything when the list lacks it beside a green Mac", [ended(tester(first), 30, sooner)], "everything"],
    ["everything when the list holds its runner twice", [own, { ...own, name: first, id: 21 }, { ...working, name: third }], "everything"],
    ["everything when the list is empty", [], "everything"],
    ["everything when the browser suites alone are green", [own, ended(ofSuites(first), 30, long)], "everything"],
    ["everything when another Mac runs the browser suites alone", [own, inSuites(third, 30, sooner)], "everything"],
    ["the browser suites when the first Mac works", [own, working, asked(third, 10, latest)], "the browser suites"],
    ["the browser suites when the list has no step of the first Mac yet", [own, { ...working, steps: [] }], "the browser suites"],
    ["the browser suites when the first Mac is about to ask", [own, asking], "the browser suites"],
    ["the browser suites when the first Mac left them and nobody runs them", [own, ended(withoutSuites(first), 30, long), ended(left(third), 10, long)], "the browser suites"],
    ["the browser suites when their Mac was lost halfway", [own, ended(withoutSuites(first), 30, long), ended(ofSuites(third, "cancelled"), 10, long)], "the browser suites"],
    ["the browser suites when their Mac was lost and the first still works", [own, working, ended(ofSuites(third, "cancelled"), 10, sooner)], "the browser suites"],
    ["nothing when the first Mac runs the browser suites itself", [own, testingSuites], "nothing"],
    ["nothing when another Mac took the browser suites", [own, working, inSuites(third, 10, latest)], "nothing"],
    ["nothing when another Mac takes them for a first one that is about to end", [own, endingWithoutSuites, inSuites(third, 10, sooner)], "nothing"],
    ["nothing when two Macs started earlier", [own, working, asked(third, 10, sooner)], "nothing"],
    ["nothing when the test is green in two parts", [own, ended(withoutSuites(first), 30, long), ended(ofSuites(third), 10, long)], "nothing"],
    ["nothing when another Mac was green before", [own, ended(tester(third), 10, long)], "nothing"],
    ["nothing when another Mac is green in the meantime", [own, ended(tester(third), 10, latest)], "nothing"],
    ["nothing when another Mac is red already", [own, ended(tester(first, "failure"), 30, sooner)], "nothing"],
    ["nothing when another Mac broke off already", [own, ended(tester(first, "cancelled"), 30, sooner)], "nothing"],
  ])("gives it %s", async (_, jobs, expected) => {
    expect(await shareOf(jobs)).toBe(expected);
  });

  test.each(refusals)("gives it everything when GitHub %s", async (_, answer) => {
    expect(await shareAfter("Leave the test to the first Mac", answer([own, working]), own.runner_name ?? "")).toBe("everything");
  });

  test.each<[string, readonly [number, number, number]]>([
    ["in the order of the ids", [10, 20, 30]],
    ["against the order of the ids", [30, 20, 10]],
  ])("gives one of three Macs with the same start everything and one the browser suites, %s", async (_, ids) => {
    const all = [first, second, third].map((name, index) => asked(name, ids[index] ?? 0, start));
    expect(await Promise.all(all.map(({ runner_name }) => shareOf(all, runner_name ?? "")))).toEqual(["everything", "the browser suites", "nothing"]);
  });

  test("gives the browser suites again to their Mac alone, beside jobs copied from an earlier attempt under new ids", async () => {
    const copied = [ended(withoutSuites(first), 91, long), ended(left(third), 92, long)];
    expect(await shareOf([own, ...copied])).toBe("the browser suites");
    expect(await shareOf([own, ...copied.map((job) => ({ ...job, id: job.id - 90 }))])).toBe("the browser suites");
  });
});

describe("the question of the first Mac before its browser suites", () => {
  const own = asked(first, 20, sooner, "in_progress", null, listedSteps(firstSteps("success", green), 5));
  const shareOf = (answer: unknown) => shareAfter("Leave the browser suites to the Mac that took them", answer, own.runner_name ?? "");
  const taker = asked(second, 30, start, "in_progress", null, listedSteps(secondSteps(green), 6));

  test.each<[string, readonly Asked[], Share]>([
    ["leaves them to a Mac that took them", [own, taker, ended(left(third), 10, latest)], "all but the browser suites"],
    ["leaves them to a Mac that is through with them", [own, ended(ofSuites(second), 30, start)], "all but the browser suites"],
    ["leaves them to a Mac of an earlier attempt that is listed under a new id", [own, ended(ofSuites(second), 1, long)], "all but the browser suites"],
    ["keeps them when no other Mac came", [own, ended(lost(second), 30, start), ended(lost(third), 10, start)], "everything"],
    ["keeps them when the other Macs left", [own, ended(left(second), 30, start), ended(left(third), 10, latest)], "everything"],
    ["keeps them when the other Macs wait", [own, asked(second, 30, start, "queued", null, [])], "everything"],
    ["keeps them when another Mac runs the whole test", [own, asked(second, 30, start)], "everything"],
    ["keeps them while another Mac has not finished the step that takes them", [own, asked(second, 30, start, "in_progress", null, listedSteps(secondSteps(green), 2))], "everything"],
    ["keeps them when the other Mac was lost halfway", [own, ended(ofSuites(second, "cancelled"), 30, start)], "everything"],
    ["keeps them when the other Mac was red", [own, ended(ofSuites(second, "failure"), 30, start)], "everything"],
    ["keeps them beside a job of another name", [own, { ...taker, name: "platform 4 / platform macos-latest" }], "everything"],
    ["keeps them when the list shows them as taken by itself", [{ ...taker, name: first, runner_name: own.runner_name }], "everything"],
  ])("%s", async (_, jobs, expected) => {
    expect(await shareOf(page(jobs))).toBe(expected);
  });

  test.each(refusals)("keeps them when GitHub %s", async (_, answer) => {
    expect(await shareOf(answer([own, taker]))).toBe("everything");
  });
});

describe("the steps of the macOS job", () => {
  const onTrain = { event_name: "pull_request", repository: "ownmcp/ownmcp", head_ref: "train/1", event: { pull_request: { head: { repo: { full_name: "ownmcp/ownmcp" } } } } };
  const variables = (share: Share): Readonly<Record<string, string>> => Object.fromEntries(Object.entries(noted).flatMap(([line, name]) => (name === share && line !== "" ? [line.trim().split("=")] : [])));
  const listed = async (share: Share, env = variables(share), github: object = onTrain, hit = "true", inputs: object = { platform: true, request: 1, caches: false }): Promise<readonly Step[]> => {
    const cached = new Proxy({}, { get: () => ({ outcome: "success", outputs: { "cache-hit": hit } }) });
    const runs = (condition: unknown): boolean => {
      if (condition === undefined) return true;
      const source = String(condition)
        .replace(/^\$\{\{|\}\}$/gu, "")
        .replace(/\.([a-z]+(?:-[a-z]+)+)/gu, '["$1"]');
      return Boolean(new Function("github", "inputs", "runner", "env", "steps", "always", "cancelled", "failure", "startsWith", `return (${source});`)(github, inputs, { os: "macOS" }, env, cached, () => true, () => false, () => false, (text: string, prefix: string) => text.startsWith(prefix)));
    };
    return [setUp, ...(await macSteps()).map((step): Step => [stepName(step), runs(field(step, "if")) ? "success" : "skipped"]), done];
  };
  const ran = async (share: Share) => (await listed(share)).flatMap(([name, conclusion]) => (conclusion === "success" ? [name] : []));
  const browser = suites(green).map(([name]) => name);

  test("give the second Mac the setup and the browser suites", async () => {
    const steps = await ran("the browser suites");
    const setup = steps.slice(0, steps.indexOf(browser[0] ?? ""));
    expect(steps.slice(setup.length)).toEqual([...browser, "Record the tested candidate", "Complete job"]);
    const tests = /check:|e2e:|bun run test|cargo (?:test|clippy|build|fmt)/u;
    const commands = new Map((await macSteps()).map((step) => [stepName(step), String(field(step, "run"))]));
    expect(setup.filter((name) => tests.test(commands.get(name) ?? ""))).toEqual([]);
    expect(setup).toEqual(expect.arrayContaining(["Take the browser suites", "Verify the checked-out candidate", "Run bun install --frozen-lockfile --ignore-scripts", "Build or verify the SQLCipher addon", "Build or verify the ICU library"]));
  });

  test("give the two Macs together each step of a Mac that runs everything", async () => {
    const [everything, rest, taken] = [await ran("everything"), await ran("all but the browser suites"), await ran("the browser suites")];
    expect(everything.filter((name) => !rest.includes(name))).toEqual(browser.filter((name) => name.startsWith("Test ")));
    expect(everything.filter((name) => !rest.includes(name) && !taken.includes(name))).toEqual([]);
    expect(taken.filter((name) => !everything.includes(name))).toEqual(["Take the browser suites"]);
  });

  test("let the first Mac ask after all its other tests and right before the browser suites", async () => {
    const steps = await ran("everything");
    expect(steps.slice(steps.indexOf(asks("success")[0]))).toEqual([asks("success")[0], ...browser, "Record the tested candidate", "Complete job"]);
  });

  const onMain = { event_name: "push", repository: "ownmcp/ownmcp", head_ref: "" };
  const saves = /^Run actions\/cache\/save@/u;
  const commandOf = async () => new Map((await macSteps()).map((step) => [stepName(step), String(field(step, "run"))]));

  test.each([
    ["an empty cache", "false", 6, ["Fetch the crates of the lockfile", "Compile the debug dependencies for the cache", "Remove the workspace crates from the compiled debug dependencies"]],
    ["every cache", "true", 2, []],
  ])("fill the caches without a test on main when the Mac finds %s", async (_, hit, saved, more) => {
    const step = (await macSteps()).find((known) => field(known, "name") === "Leave every test to the train");
    expect(field(step, "if")).toBe("inputs.caches");
    const folder = await mkdtemp(join(tmpdir(), "mac-step-"));
    try {
      const file = join(folder, "env");
      await $`bash --noprofile --norc -eo pipefail -c ${String(field(step, "run"))}`.env({ ...process.env, GITHUB_ENV: file }).quiet();
      const env = Object.fromEntries((await Bun.file(file).text()).trim().split("\n").map((line) => line.split("=")));
      const steps = (await listed("nothing", env, onMain, hit, { platform: true, request: 0, caches: true })).flatMap(([name, conclusion]) => (conclusion === "success" ? [name] : []));
      const commands = await commandOf();
      const tests = /check:|e2e:|bun run test|cargo test(?!.*--no-run)|cargo fmt/u;
      expect(steps.filter((name) => tests.test(commands.get(name) ?? ""))).toEqual([]);
      expect(steps).not.toContain("Record the tested candidate");
      expect(steps.filter((name) => saves.test(name) || name === "Save the compiled debug dependencies")).toHaveLength(saved);
      expect(steps.filter((name) => /crates|Compile the debug/u.test(name))).toEqual(more);
      expect(steps).toContain("Restore the compiled debug dependencies");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  test("compile for the cache on no Mac that runs the tests", async () => {
    const steps = await listed("everything", {}, onMain, "false", { platform: true, request: 1, caches: false });
    expect(new Map(steps.map(([name, conclusion]) => [name, conclusion])).get("Compile the debug dependencies for the cache")).toBe("skipped");
  });

  test("save the packages of Bun and Cargo on main before the first test", async () => {
    const steps = await macSteps();
    const command = (pattern: RegExp) => steps.findIndex((step) => pattern.test(String(field(step, "run"))));
    const save = (key: string) => steps.findIndex((step) => saves.test(stepName(step)) && String(field(field(step, "with"), "key")).startsWith(key));
    const inOrder = (...places: readonly number[]) => places.every((place, index) => place > (places[index - 1] ?? 0));
    const firstTest = command(/check:|e2e:|cargo (?:test|clippy|build)/u);
    expect(inOrder(command(/^bun install /u), save("bun-"), firstTest)).toBe(true);
    expect(inOrder(command(/^cargo fetch --locked /u), save("cargo-"), firstTest)).toBe(true);
  });

  test("have the names that the verdict and both questions know", async () => {
    const [rest, taken, everything] = await Promise.all([listed("all but the browser suites"), listed("the browser suites"), listed("everything")]);
    const parts: readonly Listed[] = [{ name: first, conclusion: "success", steps: rest }, { name: second, conclusion: "success", steps: taken }];
    const passed = (requests: readonly Listed[]) => testedOnce(jobsPage(requests).jobs).some((job) => field(job, "conclusion") === "success");
    expect([parts, parts.slice(0, 1), parts.slice(1), [{ name: first, conclusion: "success", steps: everything }]].map(passed)).toEqual([true, false, false, true]);
    const [firstMac, secondMac] = parts.map((part, index) => ended(part, index + 1, long));
    const own = asked(third, 20, start);
    const startsWith = (jobs: readonly (Asked | undefined)[]) => shareAfter("Leave the test to the first Mac", page([own, ...jobs.filter((job) => job !== undefined)]), own.runner_name ?? "");
    expect([await startsWith([firstMac]), await startsWith([secondMac]), await startsWith([firstMac, secondMac])]).toEqual(["the browser suites", "everything", "nothing"]);
    expect(await shareAfter("Leave the browser suites to the Mac that took them", page([own, ...(secondMac === undefined ? [] : [secondMac])]), own.runner_name ?? "")).toBe("all but the browser suites");
  });
});

test("the first step has the name that the verdict knows", async () => {
  expect(field((await macSteps())[0], "name")).toBe(leaves("failure")[0]);
});

test("each job of the verdict checks out the list of the Macs", async () => {
  const jobs = field(Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/required.yml", import.meta.url)).text()), "jobs");
  for (const job of ["required", "members"]) {
    const steps = field(field(jobs, job), "steps");
    const lists = (Array.isArray(steps) ? steps : []).map((step) => field(field(step, "with"), "sparse-checkout")).filter((paths) => typeof paths === "string");
    expect(lists.map((paths) => paths.split("\n").includes("scripts/mac-requests.ts"))).toEqual([true]);
  }
});
