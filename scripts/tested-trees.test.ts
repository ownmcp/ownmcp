import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { field } from "./github.ts";
import { packageJobs } from "./main-packages.ts";
import { cacheRequest, trainRunOn } from "./tested-trees.ts";

const repo = "ownmcp/ownmcp";
const tree = "7a784e98c1f04b5d8e6f90a1b2c3d4e5f6a7b8c9";
const now = Date.parse("2026-12-24T14:00:00Z");
type Step = { readonly name: string; readonly conclusion: string };
type Job = { readonly name: string; readonly conclusion: string | null; readonly steps?: readonly Step[] };
type Run = { readonly branch?: string; readonly repository?: string; readonly tree?: string; readonly conclusion?: string; readonly base?: string; readonly jobs?: readonly Job[] };

const green = packageJobs.map((name): Job => ({ name, conclusion: "success" }));
const others: readonly Job[] = [{ name: "package windows-latest", conclusion: "success" }];
const ended = (name: string, conclusion: string | null) => green.map((job) => (job.name === name ? { name, conclusion } : job));

const found = async (...runs: readonly Run[]) => {
  const run = await trainRunOn(
    {
      repo,
      branch: "main",
      workflow: "release.yml",
      jobs: packageJobs,
      now,
      get: async (url) => {
        if (url === `repos/${repo}/actions/workflows/release.yml/runs?event=pull_request&status=success&created=%3E%3D2026-12-22T14:00:00Z&per_page=100`) {
          const listed = runs.map(({ branch = "train/2026-12-24-1", repository = repo, tree: tested = tree, conclusion = "success" }, id) => ({ id, event: "pull_request", conclusion, head_sha: `head ${id}`, head_branch: branch, head_repository: { full_name: repository }, head_commit: { id: "a", tree_id: tested } }));
          return { body: { total_count: listed.length, workflow_runs: listed }, next: undefined };
        }
        if (url === `repos/${repo}/pulls?state=all&base=main&head=ownmcp:train%2F2026-12-24-1&per_page=100`) {
          const pulls = runs.flatMap(({ branch = "train/2026-12-24-1", base = "main" }, index) => (branch === "train/2026-12-24-1" && base === "main" ? [{ number: 440 + index, state: "closed", head: { ref: branch, sha: `head ${index}` }, base: { ref: base } }] : []));
          return { body: [{ number: 400, state: "closed", head: { ref: "train/2026-12-24-1", sha: "an older train of this name" }, base: { ref: "main" } }, ...pulls], next: undefined };
        }
        const id = /^repos\/ownmcp\/ownmcp\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=100$/u.exec(url)?.[1];
        if (id === undefined) throw new Error(`unexpected request ${url}`);
        return { body: { jobs: [...others, ...(runs[Number(id)]?.jobs ?? green)] }, next: undefined };
      },
    },
    tree,
  );
  return run === undefined ? undefined : (run as { readonly id: number }).id;
};

test("finds the train whose macOS jobs passed on the same tree", async () => {
  expect(await found({ tree: "0".repeat(40) }, {})).toBe(1);
});

test.each<[string, Run]>([
  ["on another tree", { tree: "0".repeat(40) }],
  ["on a branch without the prefix", { branch: "feat/train/1" }],
  ["in a fork", { repository: "fork/ownmcp" }],
  ["into another branch", { base: "feat/base" }],
  ["that is red", { conclusion: "failure" }],
  ...packageJobs.flatMap((name): readonly [string, Run][] => [
    [`that skipped ${name}`, { jobs: ended(name, "skipped") }],
    [`that got no Mac for ${name}`, { jobs: ended(name, "cancelled") }],
    [`that lacks ${name}`, { jobs: green.filter((job) => job.name !== name) }],
    [`that lists ${name} twice`, { jobs: [...green, { name, conclusion: "success" }] }],
  ]),
])("does not count a train %s", async (_, run) => {
  expect(await found(run)).toBeUndefined();
});

test.each<[string, string, number | undefined]>([
  ["does not count a train whose job found an empty cache", "success", undefined],
  ["counts a train whose job found every cache", "skipped", 0],
])("%s", async (_, conclusion, run) => {
  const jobs = green.map((job, index) => (index === 0 ? { ...job, steps: [{ name: "Test", conclusion: "success" }, { name: cacheRequest, conclusion }] } : job));
  expect(await found({ jobs })).toBe(run as undefined);
});

const root = join(import.meta.dir, "..");
const workflow = async (file: string): Promise<unknown> => Bun.YAML.parse(await Bun.file(join(root, ".github/workflows", file)).text());
const inputs = async (): Promise<unknown> => field(field(await workflow("release.yml"), "jobs"), "inputs");
const stepOf = async (name: string): Promise<{ readonly run: string; readonly condition: unknown }> => {
  const steps = field(await inputs(), "steps");
  const step: unknown = Array.isArray(steps) ? steps.find((listed) => field(listed, "name") === name) : undefined;
  const run = field(step, "run");
  if (typeof run !== "string") throw new Error(`The package inputs job has no step ${name}.`);
  return { run, condition: field(step, "if") };
};

const decision = async (event: string, answers: () => Response | undefined, drill: string) => {
  const { run } = await stepOf("Decide whether the macOS packages need a run");
  const folder = await mkdtemp(join(tmpdir(), "tested-tree-"));
  const landed = (await $`git rev-parse HEAD^{tree}`.cwd(root).text()).trim();
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch: ({ url }) => {
      requests += 1;
      const refused = answers();
      if (refused) return refused;
      const { pathname } = new URL(url);
      if (pathname.endsWith("/workflows/release.yml/runs")) return Response.json({ workflow_runs: [{ id: 1, conclusion: "success", head_sha: "a", head_branch: "train/1", head_repository: { full_name: repo }, head_commit: { tree_id: landed } }] });
      if (pathname.endsWith("/pulls")) return Response.json([{ head: { sha: "a" }, base: { ref: "main" } }]);
      if (pathname.endsWith("/runs/1/jobs")) return Response.json({ jobs: [{ name: "package macos-latest", conclusion: "success" }, { name: "update drill macos-latest", conclusion: drill }] });
      return new Response("{}", { status: 404 });
    },
  });
  try {
    const output = join(folder, "output");
    const { exitCode } = await $`bash -e -c ${run}`.cwd(root).env({ ...process.env, EVENT: event, GH_TOKEN: "token", GITHUB_REPOSITORY: repo, GITHUB_API_URL: `http://127.0.0.1:${server.port}`, GITHUB_OUTPUT: output, MERGE: "", HEAD: "" }).quiet().nothrow();
    return { exitCode, output: (await Bun.file(output).text()).trim(), asked: requests > 0 };
  } finally {
    await server.stop(true);
    await rm(folder, { recursive: true, force: true });
  }
};

test.each<[string, string, () => Response | undefined, string, string, boolean]>([
  ["skips the macOS packages of a push whose tree a train tested", "push", () => undefined, "success", "macos=false", true],
  ["runs them when the train had no green update drill", "push", () => undefined, "cancelled", "macos=true", true],
  ["runs them when GitHub does not answer", "push", () => new Response("{}", { status: 502 }), "success", "macos=true", true],
  ["runs them every night without a question", "schedule", () => undefined, "success", "macos=true", false],
  ["runs them for a run by hand without a question", "workflow_dispatch", () => undefined, "success", "macos=true", false],
])("the package inputs job %s", async (_, event, answers, drill, output, asked) => {
  expect(await decision(event, answers, drill)).toEqual({ exitCode: 0, output, asked });
});

test("the package inputs job may read runs and pull requests, and compares the tree of a train alone", async () => {
  expect(field(await inputs(), "permissions")).toEqual({ actions: "read", contents: "read", "pull-requests": "read" });
  expect((await stepOf("Compare the tree of the train with the tree under test")).condition).toBe("github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && startsWith(github.head_ref, 'train/')");
});

const imported = async (file: string, known = new Set<string>()): Promise<ReadonlySet<string>> => {
  if (known.has(file)) return known;
  known.add(file);
  for (const [, next] of (await Bun.file(join(root, "scripts", file)).text()).matchAll(/ from "\.\/([^"]+)";/gu)) if (next !== undefined) await imported(next, known);
  return known;
};

test.each([
  ["the report on main", "main-packages.yml", "report", "main-packages.ts", { actions: "read", contents: "read", issues: "write", "pull-requests": "read" }],
  ["the retry", "retry.yml", "rerun", "acquisition.ts", { actions: "write", checks: "read", contents: "read", "pull-requests": "read" }],
] as const)("%s checks out every script that it imports, with the rights for its requests", async (_, file, job, script, rights) => {
  const listedJob = field(field(await workflow(file), "jobs"), job);
  expect(field(listedJob, "permissions")).toEqual(rights);
  const steps = field(listedJob, "steps");
  const listed = Array.isArray(steps) ? steps.map((step) => field(field(step, "with"), "sparse-checkout")).find((paths) => typeof paths === "string") : undefined;
  expect(String(listed).trim().split("\n").sort()).toEqual([...(await imported(script))].map((file) => `scripts/${file}`).sort());
});

test.each<[string, Readonly<Record<string, string>>, number]>([
  ["passes a train on the newest main", {}, 0],
  ["stops a train after main moved", { "other.txt": "other\n" }, 1],
])("the package inputs job %s", async (_, moved, expected) => {
  const { run: script } = await stepOf("Compare the tree of the train with the tree under test");
  const folder = await mkdtemp(join(tmpdir(), "tested-tree-"));
  try {
    const git = async (...args: readonly string[]) => (await $`git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false ${args}`.cwd(folder).quiet().text()).trim();
    const commit = async (files: Readonly<Record<string, string>>) => {
      for (const [name, content] of Object.entries(files)) await Bun.write(join(folder, name), content);
      await git("add", "-A");
      await git("commit", "-q", "--allow-empty", "-m", "change");
      return git("rev-parse", "HEAD");
    };
    await git("init", "-q", "-b", "main");
    await commit({ "first.txt": "first\n" });
    await git("checkout", "-q", "-b", "train/1");
    const head = await commit({ "member.txt": "member\n" });
    await git("checkout", "-q", "main");
    await commit(moved);
    await git("merge", "-q", "--no-ff", "-m", "merge", "train/1");
    const { exitCode } = await $`bash -e -c ${script}`.cwd(folder).env({ ...process.env, HEAD: head, MERGE: await git("rev-parse", "HEAD") }).quiet().nothrow();
    expect(exitCode).toBe(expected);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
