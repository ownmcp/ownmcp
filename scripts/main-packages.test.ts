import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { $ } from "bun";
import { type Get, GitHubError } from "./github.ts";
import { type Commit, decide, type Job, macosPackages, macosTests, packageJobs, report, type Run } from "./main-packages.ts";

const minute = 60 * 1000;
const hour = 60 * minute;
const now = Date.parse("2026-12-20T14:00:00Z");

type Conclusion = string | null | undefined;
type Changed = Partial<Record<(typeof packageJobs)[number], Conclusion>>;
type Attempt = { readonly age: number; readonly jobs?: Changed };

const run = (id: number, ...attempts: readonly Attempt[]): Run => ({
  url: `https://github.com/ownmcp/ownmcp/actions/runs/${id}`,
  event: "push",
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
const red: Changed = { "package macos-latest": "failure" };
const seen = (commits: readonly Commit[], at = now) => {
  const state = decide(commits, at);
  return state.name === "clear" ? { name: state.name, tested: state.tested } : { name: state.name, commit: state.commit.sha, tested: state.tested, since: state.since.map(({ sha }) => sha) };
};
const green = commit("a", 9 * hour, run(1, { age: 9 * hour }));

describe("the state of the macOS packages on main", () => {
  test("is clear when the two jobs of the newest commit succeeded", () => {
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
    const retried = run(2, { age: 4 * hour, jobs: { "update drill macos-latest": "cancelled" } }, { age: 3 * hour, jobs: { "package macos-latest": undefined } });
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
    const lost: Changed = { "package macos-latest": undefined, "update drill macos-latest": "cancelled" };
    expect(seen([commit("27b20f67", 6 * hour, run(50014494921, { age: 6 * hour, jobs: lost }, { age: 5 * hour, jobs: lost }, { age: hour, jobs: lost }))])).toEqual({ name: "untested", commit: "27b20f67", tested: undefined, since: ["27b20f67"] });
  });
});

describe("a third attempt of 10", () => {
  const lost: Changed = { "update drill macos-latest": "cancelled" };
  const attempts = (third: Changed) => [green, commit("b", hour, run(2, { age: hour, jobs: lost }, { age: 40 * minute, jobs: lost }, { age: 20 * minute, jobs: third }))];

  test("is clear when its jobs got no Mac", () => {
    expect(seen(attempts(lost))).toEqual({ name: "clear", tested: "a" });
  });

  test("is red when its package job failed", () => {
    expect(seen(attempts(red))).toEqual({ name: "red", commit: "b", tested: "a", since: ["b"] });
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
    ["passes the failed job and is not done", { "update drill macos-latest": null }],
    ["passes the failed job and loses the runner of the next", { "update drill macos-latest": "cancelled" }],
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

  test("are red when the passing job started at the moment the other run failed", () => {
    const failing = run(2, { age: 70 * minute, jobs: red });
    expect(seen([commit("b", 5 * hour, failing, nightly())])).toMatchObject({ name: "red", commit: "b" });
  });

  test("clear only the failures of the jobs that a rerun of failed jobs started again", () => {
    const failedDrill: Changed = { "update drill macos-latest": "failure" };
    const copied = (run: Run): Run => ({ ...run, jobsOfEveryAttempt: run.jobsOfEveryAttempt.map((job) => (job.attempt === 2 && job.name !== "update drill macos-latest" ? { ...job, started: now - 5 * hour, ended: now - 5 * hour + 10 * minute } : job)) });
    const retried = copied(run(2, { age: 5 * hour, jobs: failedDrill }, { age: hour }));
    expect(seen([commit("b", 5 * hour, retried, run(3, { age: 3 * hour, jobs: failedDrill }))])).toEqual({ name: "clear", tested: "b" });
    expect(seen([commit("b", 5 * hour, retried, run(3, { age: 3 * hour, jobs: red }))])).toMatchObject({ name: "red", commit: "b" });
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

describe("the report", () => {
  const repo = "ownmcp/ownmcp";
  const iso = (at: number) => new Date(at).toISOString();
  type Issue = { readonly number: number; readonly title: string; readonly body: string; readonly pull_request?: unknown };

  const reported = async (commits: readonly Commit[], issues: readonly Issue[] = [], events: Readonly<Record<string, string>> = {}, trains: Readonly<Record<string, Run>> = {}, whole: readonly Run[] = [run(99, { age: 20 * hour })], countedFrom = 0, watched = macosPackages) => {
    const runs = commits.flatMap((commit) => commit.runs.map((run) => ({ sha: commit.sha, run, id: Number(run.url.split("/").at(-1)) })));
    const listed = (entries: typeof runs) => entries.map(({ sha, run, id }) => ({ id, html_url: run.url, head_sha: sha, head_commit: { timestamp: iso(commits.find((commit) => commit.sha === sha)?.landed ?? 0) }, event: events[id] ?? "push" }));
    const read: string[] = [];
    const get: Get = (url) => {
      read.push(url);
      const at = new URL(url, "https://api.github.com/");
      const query = at.searchParams;
      const jobs = /\/actions\/runs\/(\d+)\/jobs$/u.exec(at.pathname)?.[1];
      if (jobs !== undefined) {
        const ofTrains = Object.values(trains).map((run) => ({ run, id: Number(run.url.split("/").at(-1)) }));
        const green = whole.map((run) => ({ run, id: Number(run.url.split("/").at(-1)) }));
        const found = (query.get("filter") === "all" ? [...runs, ...ofTrains, ...green] : ofTrains).find(({ id }) => id === Number(jobs));
        return Promise.resolve({ next: undefined, body: { jobs: found?.run.jobsOfEveryAttempt.map(({ name, attempt, started, ended, conclusion }) => ({ name, run_attempt: attempt, started_at: iso(started), completed_at: ended === null ? null : iso(ended), conclusion })) } });
      }
      if (at.pathname.endsWith(`/${watched.workflow}/runs`)) {
        const sha = query.get("head_sha");
        if (query.get("status") === "success" && query.get("event") !== "pull_request") {
          return Promise.resolve({ next: undefined, body: { workflow_runs: whole.filter(({ event }) => event === query.get("event") || (event === "push" && query.get("event") === "schedule")).map(({ url: page }) => ({ id: Number(page.split("/").at(-1)), html_url: page, event: query.get("event") })) } });
        }
        if (query.get("event") === "schedule" || query.get("event") === "workflow_dispatch") {
          return Promise.resolve({ next: undefined, body: { workflow_runs: listed(query.get("status") === "completed" ? runs.filter(({ run }) => run.jobsOfEveryAttempt.every(({ conclusion }) => conclusion !== null)) : runs).filter(({ event }) => event === query.get("event")).toReversed().slice(0, Number(query.get("per_page"))) } });
        }
        if (query.get("event") === "pull_request") {
          const tested = Object.entries(trains).map(([tree, { url: page }]) => ({ id: Number(page.split("/").at(-1)), html_url: page, event: "pull_request", conclusion: "success", head_sha: tree, head_branch: "train/1", head_repository: { full_name: repo }, head_commit: { tree_id: tree } }));
          return Promise.resolve({ next: undefined, body: { total_count: tested.length, workflow_runs: tested } });
        }
        if (sha !== null) return Promise.resolve({ next: undefined, body: { workflow_runs: listed(runs.filter((entry) => entry.sha === sha)) } });
        const pushes = listed(runs).filter(({ event }) => event === "push").toReversed();
        const page = Number(query.get("page") ?? 1);
        return Promise.resolve({ next: undefined, body: { total_count: pushes.length, workflow_runs: pushes.slice(page - 1, page) } });
      }
      if (at.pathname.endsWith("/pulls")) return Promise.resolve({ next: undefined, body: Object.keys(trains).map((tree) => ({ head: { ref: "train/1", sha: tree }, base: { ref: query.get("base") } })) });
      if (at.pathname.endsWith("/commits")) return Promise.resolve({ next: undefined, body: commits.toReversed().map(({ sha, landed }) => ({ sha, commit: { committer: { date: iso(landed) }, tree: { sha: `tree of ${sha}` } } })) });
      if (at.pathname.endsWith("/issues")) return Promise.resolve({ next: undefined, body: issues });
      return Promise.reject(new GitHubError(`unexpected ${url}`));
    };
    const written: unknown[] = [];
    const write = (method: string) => (url: string, body: unknown) => {
      written.push([method, url, body]);
      return Promise.resolve({});
    };
    const state = await report({ get, post: write("POST"), patch: write("PATCH"), repo, branch: "main", now, countedFrom, watched });
    return { state: state.name, written, read };
  };

  const redCommit = commit("b".repeat(40), 2 * hour, run(2, { age: 2 * hour, jobs: red }));
  const other: Issue = { number: 5, title: "Another issue", body: "" };

  test("opens one issue that names the red commit, its run, the commits since and the command", async () => {
    const { written } = await reported([green, redCommit, commit("c".repeat(40), hour)], [other]);
    expect(written).toEqual([["POST", "repos/ownmcp/ownmcp/issues", { title: macosPackages.title, body: expect.any(String) }]]);
    const body = JSON.stringify(written);
    for (const part of ["**Red**", "package macos-latest", "actions/runs/2", "Last tested commit: [a]", `commit/${"b".repeat(40)}`, `commit/${"c".repeat(40)}`, "gh workflow run release.yml --repo ownmcp/ownmcp --ref main"]) expect(body).toContain(part);
  });

  test("names a commit once that also has a run by hand", async () => {
    const twice = commit("b".repeat(40), 2 * hour, run(2, { age: 2 * hour, jobs: red }), run(3, { age: hour, jobs: all("cancelled") }));
    const { written } = await reported([green, twice], [], { 3: "workflow_dispatch" });
    expect(JSON.stringify(written).split("- [bbbbbbbb]")).toHaveLength(2);
  });

  test("holds the PRs that change an input while main is red", async () => {
    expect(JSON.stringify((await reported([green, redCommit])).written)).toContain("Hold every PR that changes an input of the macOS packages (`scripts/package-inputs.ts`), except the fix.");
  });

  test("lets a PR that changes an input merge on the macOS jobs of its train while main is untested", async () => {
    const { state, written } = await reported([green, commit("b".repeat(40), 4 * hour, run(2, { age: 4 * hour, jobs: all("cancelled") }))]);
    expect(state).toBe("untested");
    expect(JSON.stringify(written)).toContain("Merge a PR that changes an input of the macOS packages (`scripts/package-inputs.ts`) only when the two macOS package jobs of its train are green.");
    expect(JSON.stringify(written)).not.toContain("Hold every PR");
  });

  test("writes nothing in a second run on the same state", async () => {
    const [[, , { body }]] = (await reported([green, redCommit])).written as [[string, string, { readonly body: string }]];
    expect((await reported([green, redCommit], [{ number: 7, title: macosPackages.title, body }])).written).toEqual([]);
  });

  test("updates the open issue once and then leaves it alone", async () => {
    const first = await reported([green, redCommit], [{ number: 7, title: macosPackages.title, body: "old" }]);
    expect(first.written).toEqual([["PATCH", "repos/ownmcp/ownmcp/issues/7", { body: expect.any(String) }]]);
    const [[, , { body }]] = first.written as [[string, string, { readonly body: string }]];
    expect((await reported([green, redCommit], [{ number: 7, title: macosPackages.title, body }])).written).toEqual([]);
  });

  test("closes the issue when main is clear, and writes nothing without one", async () => {
    expect((await reported([green], [other, { number: 7, title: macosPackages.title, body: "" }])).written).toEqual([["PATCH", "repos/ownmcp/ownmcp/issues/7", { state: "closed", state_reason: "completed" }]]);
    expect((await reported([green], [other])).written).toEqual([]);
  });

  test("counts the train that tested the tree of a commit", async () => {
    const landed = commit("c".repeat(40), 5 * hour);
    const old = commit("a".repeat(40), 9 * hour, run(1, { age: 9 * hour }));
    expect((await reported([old, landed])).state).toBe("untested");
    expect((await reported([old, landed], [], {}, { [`tree of ${landed.sha}`]: run(7, { age: 6 * hour }) })).state).toBe("clear");
    expect((await reported([old, landed], [], {}, { [`tree of ${old.sha}`]: run(7, { age: 6 * hour }) })).state).toBe("untested");
  });

  test("stays red when the nightly run fails on a commit that a train had tested", async () => {
    const push = run(6, { age: 5 * hour, jobs: all("skipped") });
    const train = { [`tree of ${"c".repeat(40)}`]: run(7, { age: 6 * hour }) };
    expect((await reported([commit("c".repeat(40), 5 * hour, push)], [], {}, train)).state).toBe("clear");
    expect((await reported([commit("c".repeat(40), 5 * hour, push, run(8, { age: hour, jobs: red }))], [], { 8: "schedule" }, train)).state).toBe("red");
  });

  test.each([
    ["stays red for a nightly run that failed after the train of the next commit started", 6, "red"],
    ["is clear when the train of the next commit started after the nightly run had failed", 2, "clear"],
  ])("%s", async (_, trainAge, expected) => {
    const nightly = commit("b".repeat(40), 8 * hour, run(5, { age: 8 * hour }), run(8, { age: 4 * hour, jobs: red }));
    const landed = commit("c".repeat(40), hour, run(9, { age: hour, jobs: all("skipped") }));
    const trains = { [`tree of ${landed.sha}`]: run(7, { age: trainAge * hour }) };
    const { state, written } = await reported([nightly, landed], [], { 8: "schedule" }, trains);
    expect(state).toBe(expected as "red");
    expect(JSON.stringify(written).includes("**Red** since [bbbbbbbb]")).toBe(expected === "red");
  });

  describe("on a full run of an older commit, behind a train that started before it", () => {
    const landed = commit("c".repeat(40), hour, run(9, { age: hour, jobs: all("skipped") }));
    const trains = { [`tree of ${landed.sha}`]: run(7, { age: 6 * hour }) };
    const older = async (runs: readonly Run[], events: Readonly<Record<string, string>>) => (await reported([commit("b".repeat(40), 9 * hour, ...runs), landed], [], events, trains)).state;
    const failed = run(8, { age: 4 * hour, jobs: red });

    test.each<[string, "red" | "clear", readonly Run[], Readonly<Record<string, string>>]>([
      ["stays red while a person runs it again", "red", [run(8, { age: 4 * hour, jobs: red }, { age: 10 * minute, jobs: all(null) })], { 8: "schedule" }],
      ["stays red after an older green run by hand", "red", [run(5, { age: 5 * hour }), failed], { 5: "workflow_dispatch", 8: "schedule" }],
      ["is clear after a newer green run by hand", "clear", [failed, run(10, { age: 3 * hour })], { 8: "workflow_dispatch", 10: "workflow_dispatch" }],
      ["stays red after a newer one without a Mac", "red", [failed, run(10, { age: 3 * hour, jobs: all("cancelled") })], { 8: "schedule", 10: "schedule" }],
    ])("%s", async (_, expected, runs, events) => {
      expect(await older(runs, events)).toBe(expected);
    });

    test("stays red behind three newer runs by hand that wait for a Mac", async () => {
      const waiting = [11, 12, 13].map((id) => run(id, { age: 5 * minute, jobs: all(null) }));
      const newest = { ...landed, runs: [...landed.runs, ...waiting] };
      const events = Object.fromEntries([8, 11, 12, 13].map((id) => [id, "workflow_dispatch"]));
      expect((await reported([commit("b".repeat(40), 9 * hour, failed), newest], [], events, trains)).state).toBe("red");
    });

    test("is clear after a newer nightly run on the next commit", async () => {
      const next = commit("d".repeat(40), 3 * hour, run(10, { age: 2 * hour }));
      expect((await reported([commit("b".repeat(40), 9 * hour, failed), next, landed], [], { 8: "schedule", 10: "schedule" }, trains)).state).toBe("clear");
    });

    test("compares a red update drill with the start of the drill on the train", async () => {
      const drill = run(8, { age: 4 * hour, jobs: { "update drill macos-latest": "failure" } });
      const [first, second] = run(7, { age: 6 * hour }).jobsOfEveryAttempt as [Job, Job];
      const late = { ...second, started: now - 2 * hour, ended: now - 2 * hour + 10 * minute };
      const state = async (jobsOfEveryAttempt: readonly Job[]) => (await reported([commit("b".repeat(40), 9 * hour, drill), landed], [], { 8: "schedule" }, { [`tree of ${landed.sha}`]: { url: "https://github.com/ownmcp/ownmcp/actions/runs/7", event: "pull_request", jobsOfEveryAttempt } })).state;
      expect(await state([first, late])).toBe("clear");
      expect(await state([{ ...first, started: now - 2 * hour }, second])).toBe("red");
    });
  });

  test("is clear when the train repairs a commit whose push run was red", async () => {
    const broken = commit("b".repeat(40), 4 * hour, run(5, { age: 4 * hour, jobs: red }));
    const landed = commit("c".repeat(40), hour, run(9, { age: hour, jobs: all("skipped") }));
    expect((await reported([broken, landed], [], {}, { [`tree of ${landed.sha}`]: run(7, { age: 5 * hour }) })).state).toBe("clear");
  });

  describe("on the last green full run", () => {
    const after = (...whole: readonly Run[]) => reported([green], [], {}, {}, whole);

    test.each<[string, Run]>([
      ["that ended 48 hours ago", run(98, { age: 48 * hour + 10 * minute })],
      ["by hand", { ...run(98, { age: hour }), event: "workflow_dispatch" }],
    ])("is clear after one %s", async (_, whole) => {
      expect((await after(whole)).state).toBe("clear");
    });

    test("opens an issue when none has ended in 48 hours, also when GitHub started none", async () => {
      const { state, written } = await after(run(98, { age: 48 * hour + 11 * minute }));
      expect(state).toBe("overdue");
      expect(written).toEqual([["POST", "repos/ownmcp/ownmcp/issues", { title: macosPackages.title, body: expect.any(String) }]]);
      for (const part of ["**No green full run** for more than 48 hours", "2026-12-18T13:59:00.000Z", "actions/runs/98", "gh workflow run release.yml --repo ownmcp/ownmcp --ref main"]) expect(JSON.stringify(written)).toContain(part);
    });

    test("gives the first one 48 hours from the start of the count", async () => {
      const counted = async (age: number, ...whole: readonly Run[]) => (await reported([green], [], {}, {}, whole, now - age)).state;
      expect(await counted(48 * hour)).toBe("clear");
      expect(await counted(48 * hour + 1)).toBe("overdue");
      expect(await counted(60 * hour, run(98, { age: hour }))).toBe("clear");
    });

    test("opens an issue when there was none yet", async () => {
      expect(JSON.stringify((await after()).written)).toContain("No full run has been green yet.");
    });

    test("does not count a run by hand without the macOS packages", async () => {
      expect((await after({ ...run(97, { age: hour, jobs: all("skipped") }), event: "workflow_dispatch" }, run(98, { age: 60 * hour }))).state).toBe("overdue");
    });

    test("names a red commit first", async () => {
      expect((await reported([green, redCommit], [], {}, {}, [])).state).toBe("red");
    });

    test("counts the newer one of a nightly run and a run by hand", async () => {
      const byHand = (age: number): Run => ({ ...run(97, { age }), event: "workflow_dispatch" });
      expect((await after(run(98, { age: 60 * hour }), byHand(hour))).state).toBe("clear");
      expect((await after(run(98, { age: hour }), byHand(60 * hour))).state).toBe("clear");
    });

    test("counts from the end of its last job", async () => {
      const [first, second] = run(98, { age: 47 * hour }).jobsOfEveryAttempt as [Job, Job];
      const early = { ...first, started: now - 60 * hour, ended: now - 59 * hour };
      expect((await after({ url: "https://github.com/ownmcp/ownmcp/actions/runs/98", event: "push", jobsOfEveryAttempt: [early, second] })).state).toBe("clear");
    });

    test.each([
      [macosPackages, "2026-12-26T18:00:00.000Z"],
      [macosTests, "2026-12-27T06:00:00.000Z"],
    ])("opens the first issue 48 hours after the start of the count: %j", ({ countedFrom }, first) => {
      expect(new Date(Date.parse(countedFrom) + 48 * hour).toISOString()).toBe(first);
    });

    test("closes the issue after a green one", async () => {
      expect((await reported([green], [{ number: 7, title: macosPackages.title, body: "" }])).written).toEqual([["PATCH", "repos/ownmcp/ownmcp/issues/7", { state: "closed", state_reason: "completed" }]]);
    });
  });

  test("ignores a pull request run on the same commit", async () => {
    const mixed = commit("b".repeat(40), hour, run(2, { age: hour }), run(3, { age: hour, jobs: red }));
    expect((await reported([green, mixed], [], { 3: "pull_request" })).state).toBe("clear");
  });

  test("starts at the first commit with a release run on push", async () => {
    const older = commit("old", 90 * hour);
    expect((await reported([older, redCommit])).state).toBe("red");
    expect((await reported([older, commit("b", hour, run(2, { age: hour, jobs: all(null) }))])).state).toBe("clear");
    expect((await reported([older])).state).toBe("clear");
  });

  test("reads no commit before the last tested one", async () => {
    const { read } = await reported([commit("z", 20 * hour, run(9, { age: 20 * hour })), green, redCommit]);
    expect(read.some((url) => url.includes("head_sha=a&"))).toBe(true);
    expect(read.some((url) => url.includes("head_sha=z&"))).toBe(false);
  });

  describe("on the macOS tests", () => {
    const [tests = "", ...others] = macosTests.jobs;
    const tested = (id: number, age: number, conclusion = "success"): Run => ({ url: `https://github.com/ownmcp/ownmcp/actions/runs/${id}`, event: "push", jobsOfEveryAttempt: [{ name: "tested tree", attempt: 1, started: now - age, ended: now - age, conclusion: "success" }, { name: tests, attempt: 1, started: now - age, ended: now - age + 10 * minute, conclusion }, ...others.map((name) => ({ name, attempt: 1, started: now - age, ended: now - age + 10 * minute, conclusion: "success" }))] });
    const first = commit("a".repeat(40), 9 * hour, tested(1, 9 * hour));
    const on = (commits: readonly Commit[], issues: readonly Issue[] = [], trains: Readonly<Record<string, Run>> = {}, whole = [tested(99, 20 * hour)]) => reported(commits, issues, {}, trains, whole, 0, macosTests);

    test("opens its own issue for a red Mac and leaves the one on the packages alone", async () => {
      const { state, written } = await on([first, commit("b".repeat(40), 2 * hour, tested(2, 2 * hour, "failure"))], [{ number: 7, title: macosPackages.title, body: "" }]);
      expect(state).toBe("red");
      expect(written).toEqual([["POST", "repos/ownmcp/ownmcp/issues", { title: "macOS tests on main", body: expect.any(String) }]]);
      for (const part of [`\`${tests}\` failed`, "Hold every PR except the fix.", "gh workflow run platform.yml --repo ownmcp/ownmcp --ref main"]) expect(JSON.stringify(written)).toContain(part);
    });

    test("counts the train that tested the tree of a commit", async () => {
      const landed = commit("c".repeat(40), 5 * hour, tested(3, 5 * hour, "skipped"));
      expect((await on([first, landed])).state).toBe("untested");
      expect((await on([first, landed], [], { [`tree of ${landed.sha}`]: tested(4, 6 * hour) })).state).toBe("clear");
    });

    test("opens an issue without a green full run in 48 hours", async () => {
      const { state, written } = await on([first], [], {}, []);
      expect(state).toBe("overdue");
      expect(JSON.stringify(written)).toContain("The nightly run of `platform.yml` got no Mac");
    });
  });
});

const refuses = (): Response => new Response("{}", { status: 502 });
const breaksOff = (): Response => new Response(new ReadableStream({ start: (stream) => stream.error(new Error("The connection is gone.")) }));

test.each<[string, string, string | undefined, () => Response, readonly string[], string]>([
  ["reports on the packages and on the tests", "token", undefined, refuses, [macosPackages.title, macosTests.title], ""],
  ["still reports on the tests when GitHub refuses the runs of the packages", "token", macosPackages.workflow, refuses, [macosTests.title], "macOS packages on main: GitHub answered 502"],
  ["still reports on the tests when the answer on the packages breaks off", "token", macosPackages.workflow, breaksOff, [macosTests.title], "macOS packages on main: "],
  ["is red when GitHub refuses the runs of the tests", "token", macosTests.workflow, refuses, [macosPackages.title], "macOS tests on main: GitHub answered 502"],
  ["is red without a token", "", undefined, refuses, [], "macOS packages on main: Set GH_TOKEN and GITHUB_REPOSITORY"],
])("the command %s", async (_, token, refused, refusal, titles, reason) => {
  const server = Bun.serve({
    port: 0,
    fetch: ({ url }) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith(`/workflows/${refused}/runs`)) return refusal();
      return Response.json(pathname.endsWith("/runs") ? { total_count: 0, workflow_runs: [] } : []);
    },
  });
  try {
    const { exitCode, stdout, stderr } = await $`bun scripts/main-packages.ts`.cwd(join(import.meta.dir, "..")).env({ ...process.env, GH_TOKEN: token, GITHUB_REPOSITORY: "ownmcp/ownmcp", GITHUB_API_URL: `http://127.0.0.1:${server.port}` }).quiet().nothrow();
    expect(stderr.toString()).toStartWith(reason);
    expect({ exitCode, printed: stdout.toString() }).toEqual({ exitCode: reason === "" ? 0 : 1, printed: titles.map((title) => `${title}: clear, last tested commit: none\n`).join("") });
  } finally {
    await server.stop(true);
  }
});
