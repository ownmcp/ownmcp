import { describe, expect, test } from "bun:test";
import { type Commit, decide, type Job, packageJobs, type Run } from "./main-packages.ts";

const minute = 60 * 1000;
const hour = 60 * minute;
const now = Date.parse("2026-12-20T14:00:00Z");

type Conclusion = string | null | undefined;
type Changed = Partial<Record<(typeof packageJobs)[number], Conclusion>>;
type Attempt = { readonly age: number; readonly jobs?: Changed };

const run = (id: number, ...attempts: readonly Attempt[]): Run => ({
  url: `https://github.com/ownmcp/ownmcp/actions/runs/${id}`,
  jobsOfEveryAttempt: attempts.flatMap(({ age, jobs = {} }, index) =>
    packageJobs.flatMap((name): readonly Job[] => {
      const conclusion = name in jobs ? jobs[name] : "success";
      const started = now - age;
      return conclusion === undefined ? [] : [{ name, attempt: index + 1, started, ended: conclusion === null ? null : started + 10 * minute, conclusion }];
    }),
  ),
});
const commit = (sha: string, age: number, ...runs: readonly Run[]): Commit => ({ sha, landed: now - age, runs });
const all = (conclusion: Conclusion): Changed => Object.fromEntries(packageJobs.map((name) => [name, conclusion]));
const red: Changed = { "package macos-latest": "failure", "negative macos-latest": "skipped" };
const seen = (commits: readonly Commit[], at = now) => {
  const state = decide(commits, at);
  return state.name === "clear" ? { name: state.name, tested: state.tested } : { name: state.name, commit: state.commit.sha, tested: state.tested, since: state.since.map(({ sha }) => sha) };
};
const green = commit("a", 9 * hour, run(1, { age: 9 * hour }));

describe("the state of the macOS packages on main", () => {
  test("is clear when the three jobs of the newest commit succeeded", () => {
    expect(seen([green])).toEqual({ name: "clear", tested: "a" });
  });

  test.each(packageJobs)("is red as soon as %s fails, and names the job and its run", (name) => {
    const failing = run(2, { age: 20 * minute, jobs: { [name]: "failure" } });
    expect(decide([green, commit("b", 20 * minute, failing)], now)).toMatchObject({ name: "red", commit: { sha: "b" }, tested: "a", failures: [{ name, run: { url: failing.url } }] });
  });

  test("is red when a job ran into its time limit", () => {
    expect(seen([green, commit("b", hour, run(2, { age: hour, jobs: { "update drill macos-latest": "timed_out" } }))])).toMatchObject({ name: "red", commit: "b" });
  });

  test.each([
    ["a skipped", "skipped"],
    ["a cancelled", "cancelled"],
    ["an unfinished", null],
    ["a missing", undefined],
  ])("does not count a commit with %s job as tested", (_, conclusion) => {
    expect(seen([green, commit("b", 4 * hour, run(2, { age: 4 * hour, jobs: { "update drill macos-latest": conclusion } }))])).toEqual({ name: "untested", commit: "b", tested: "a", since: ["b"] });
  });

  test("does not add up the jobs of two runs", () => {
    const first = run(2, { age: 4 * hour, jobs: { "update drill macos-latest": "cancelled" } });
    const second = run(3, { age: 3 * hour, jobs: { "package macos-latest": "cancelled" } });
    expect(seen([green, commit("b", 4 * hour, first, second)])).toMatchObject({ name: "untested", commit: "b" });
  });

  test("counts a job that only the first attempt ran", () => {
    const retried = run(2, { age: 4 * hour, jobs: { "update drill macos-latest": "cancelled" } }, { age: 3 * hour, jobs: { "package macos-latest": undefined, "negative macos-latest": undefined } });
    expect(seen([green, commit("b", 4 * hour, retried)])).toEqual({ name: "clear", tested: "b" });
  });

  test("stays red while the next commit has no result", () => {
    expect(seen([green, commit("b", 8 * hour, run(2, { age: 8 * hour, jobs: red })), commit("c", 7 * hour)])).toEqual({ name: "red", commit: "b", tested: "a", since: ["b", "c"] });
  });

  test("names the first of two red commits", () => {
    expect(seen([commit("b", 2 * hour, run(2, { age: 2 * hour, jobs: red })), commit("c", hour, run(3, { age: hour, jobs: red }))])).toMatchObject({ name: "red", commit: "b" });
  });

  test("clears when a later commit passes", () => {
    expect(seen([commit("b", 8 * hour, run(2, { age: 8 * hour, jobs: red })), commit("c", 7 * hour, run(3, { age: 7 * hour }))])).toEqual({ name: "clear", tested: "c" });
  });

  test("stays red when an older commit passes after the red one", () => {
    expect(seen([commit("b", 9 * hour, run(2, { age: hour })), commit("c", 8 * hour, run(3, { age: 8 * hour, jobs: red }))])).toMatchObject({ name: "red", commit: "c", tested: "b" });
  });

  test("allows a commit 3 hours to get its result", () => {
    const commits = [green, commit("b", 3 * hour), commit("c", hour)];
    expect(seen(commits)).toEqual({ name: "clear", tested: "a" });
    expect(seen(commits, now + 1)).toEqual({ name: "untested", commit: "b", tested: "a", since: ["b", "c"] });
  });

  test("is untested when no attempt got a runner, as in run 50014494921", () => {
    const lost: Changed = { "package macos-latest": undefined, "negative macos-latest": undefined, "update drill macos-latest": "cancelled" };
    expect(seen([commit("27b20f67", 6 * hour, run(50014494921, { age: 6 * hour, jobs: lost }, { age: 5 * hour, jobs: lost }, { age: hour, jobs: lost }))])).toEqual({ name: "untested", commit: "27b20f67", tested: undefined, since: ["27b20f67"] });
  });
});

describe("a rerun of a red commit", () => {
  const first: Attempt = { age: 2 * hour, jobs: red };
  const rerun = (jobs?: Changed) => seen([green, commit("b", 2 * hour, run(2, first, { age: 30 * minute, ...(jobs ? { jobs } : {}) }))]);

  test("clears the failure when it passes", () => {
    expect(rerun()).toEqual({ name: "clear", tested: "b" });
  });

  test.each([
    ["waits or is in progress", all(null)],
    ["is cancelled", all("cancelled")],
    ["passes the failed job and is not done", { "negative macos-latest": null }],
    ["passes the failed job and loses the runner of the next", { "negative macos-latest": "cancelled" }],
  ])("leaves the failure when it %s", (_, jobs) => {
    expect(rerun(jobs)).toEqual({ name: "red", commit: "b", tested: "a", since: ["b"] });
  });
});

describe("two runs on one commit", () => {
  const push = (jobs?: Changed) => run(2, { age: 5 * hour, ...(jobs ? { jobs } : {}) });
  const nightly = (jobs?: Changed) => run(3, { age: hour, ...(jobs ? { jobs } : {}) });

  test("are red when the nightly run fails after a green push run", () => {
    expect(seen([commit("b", 5 * hour, push(), nightly(red))])).toEqual({ name: "red", commit: "b", tested: "b", since: [] });
  });

  test("are clear when the nightly run passes after a red push run", () => {
    expect(seen([commit("b", 5 * hour, push(red), nightly())])).toEqual({ name: "clear", tested: "b" });
  });

  test("are red when the passing job started before the other run failed", () => {
    const failing = run(2, { age: 65 * minute, jobs: red });
    expect(seen([commit("b", 5 * hour, failing, nightly())])).toMatchObject({ name: "red", commit: "b" });
  });

  test("are clear when a later commit passed before the nightly run failed", () => {
    expect(seen([commit("b", 5 * hour, push(), nightly(red)), commit("c", 4 * hour, run(4, { age: 4 * hour }))])).toEqual({ name: "clear", tested: "c" });
  });
});

describe("three pushes within five minutes", () => {
  const pushed = (sha: string, landed: string, id: number, jobs?: Changed): Commit => {
    const age = now - Date.parse(landed);
    return commit(sha, age, run(id, { age, ...(jobs ? { jobs } : {}) }));
  };
  const first = pushed("c7f3ef2f", "2026-12-20T10:17:59Z", 1);
  const second = pushed("0e7d9a17", "2026-12-20T10:20:02Z", 2, all("cancelled"));

  test("are clear when the third replaces the second and passes", () => {
    expect(seen([first, second, pushed("4860d3f9", "2026-12-20T10:22:45Z", 3)])).toEqual({ name: "clear", tested: "4860d3f9" });
  });

  test("are untested from the second when a rerun of the first replaces the third", () => {
    expect(seen([first, second, pushed("4860d3f9", "2026-12-20T10:22:45Z", 3, all("cancelled"))])).toEqual({ name: "untested", commit: "0e7d9a17", tested: "c7f3ef2f", since: ["0e7d9a17", "4860d3f9"] });
  });
});
