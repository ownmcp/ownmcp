import { describe, expect, test } from "bun:test";
import { retry } from "./acquisition.ts";
import { field, type Get } from "./github.ts";
import { ci, dependencyReview, packages, platform, report } from "./required.ts";

type Step = readonly [name: string, conclusion: string];
type Listed = { readonly name: string; readonly conclusion: string; readonly started?: string; readonly steps?: readonly Step[] };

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

const succeeded = (names: readonly string[]): readonly Listed[] => names.map((name) => ({ name, conclusion: "success", started: before }));
const besides: readonly Listed[] = ["platform", "platform 2", "platform 3"].map((call) => ({ name: `${call} / check ubuntu-latest`, conclusion: "skipped" }));

const jobsPage = (jobs: readonly Listed[]) => ({
  total_count: jobs.length,
  jobs: jobs.map(({ name, conclusion, started = after, steps = [setUp, done] }, index) => ({ id: index + 1, run_attempt: 2, name, status: "completed", conclusion, started_at: started, steps: steps.map(([step, result], number) => ({ name: step, status: "completed", conclusion: result, number: number + 1 })) })),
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
  const retried = async (requests: readonly Listed[], others = succeeded(["tested tree"])) => {
    const run = "repos/ownmcp/ownmcp/actions/runs/7";
    const answers: Readonly<Record<string, unknown>> = {
      [run]: { id: 7, name: "platform", status: "completed", run_attempt: 2, event: "pull_request", head_sha: "a", head_repository: { full_name: "ownmcp/ownmcp" }, pull_requests: [{ head: { sha: "a" } }] },
      [`${run}/attempts/2/jobs?per_page=100`]: jobsPage([...others, ...requests, ...besides]),
    };
    const get: Get = async (url) => {
      if (/^repos\/ownmcp\/ownmcp\/check-runs\/\d+\/annotations\?per_page=100$/u.test(url)) return { body: [{ annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" }], next: undefined };
      if (!(url in answers)) throw new Error(`unexpected request ${url}`);
      return { body: answers[url], next: undefined };
    };
    const posted: string[] = [];
    await retry({ get, post: async (url) => posted.push(url), repo: "ownmcp/ownmcp", run: { id: 7, attempt: 2 } });
    return posted;
  };
  const again = ["repos/ownmcp/ownmcp/actions/runs/7/rerun-failed-jobs"];

  test.each<[string, readonly Listed[], readonly string[]]>([
    ["asks again when GitHub had no Mac", [lost(first), lost(second), lost(third)], again],
    ["leaves the lost Macs alone beside a green test of an earlier attempt", [tester(first, "success", before), lost(second), lost(third)], []],
    ["leaves the lost Macs alone beside a green test", [tester(first), lost(second), lost(third)], []],
    ["leaves a red test alone", [tester(first, "failure"), lost(second), lost(third)], []],
    ["leaves the Macs alone that left the test", [tester(first), left(second), lost(third)], []],
  ])("%s", async (_, requests, expected) => {
    expect(await retried(requests)).toEqual([...expected]);
  });

  test("asks again for another lost job beside a green test", async () => {
    expect(await retried([tester(first)], [lost("tested tree")])).toEqual(again);
  });
});

test("each job of the verdict checks out the list of the Macs", async () => {
  const jobs = field(Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/required.yml", import.meta.url)).text()), "jobs");
  for (const job of ["required", "members"]) {
    const steps = field(field(jobs, job), "steps");
    const lists = (Array.isArray(steps) ? steps : []).map((step) => field(field(step, "with"), "sparse-checkout")).filter((paths) => typeof paths === "string");
    expect(lists.map((paths) => paths.split("\n").includes("scripts/mac-requests.ts"))).toEqual([true]);
  }
});
