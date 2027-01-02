import { describe, expect, test } from "bun:test";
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
        const status = /^repos\/ownmcp\/ownmcp\/actions\/workflows\/release\.yml\/runs\?event=pull_request&status=(success|failure|cancelled)&created=%3E%3D2026-12-22T14:00:00Z&per_page=100$/u.exec(url)?.[1];
        if (status !== undefined) {
          const listed = runs.flatMap(({ branch = "train/2026-12-24-1", repository = repo, tree: tested = tree, conclusion = "success" }, id) => conclusion !== status ? [] : ({ id, event: "pull_request", conclusion, head_sha: `head ${id}`, head_branch: branch, head_repository: { full_name: repository }, head_commit: { id: "a", tree_id: tested } }));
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
  ["that is red", { conclusion: "failure", jobs: [...green, { name: "package ubuntu-latest", conclusion: "failure" }] }],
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
const jobOf = async (file: string, job: string): Promise<unknown> => field(field(await workflow(file), "jobs"), job);
const called = (): Promise<readonly string[]> => Promise.all(["platform_macos", "recorder_macos"].map(async (job) => `${String(field(await jobOf("platform.yml", "platform"), "name"))} / ${String(field(await jobOf("ci.yml", job), "name"))}`));
type Gate = { readonly file: string; readonly job: string; readonly decides: string; readonly compares: string; readonly macs: () => Promise<readonly string[]> };
const packageGate: Gate = { file: "release.yml", job: "inputs", decides: "Decide whether the macOS packages need a run", compares: "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && startsWith(github.head_ref, 'train/')", macs: () => Promise.resolve(packageJobs) };
const testGate: Gate = { file: "platform.yml", job: "tested", decides: "Decide whether this tree needs a Mac", compares: "github.event_name == 'pull_request'", macs: called };
const compare = "Compare the tree of the train with the tree under test";
const stepOf = async ({ file, job }: Gate, name: string): Promise<{ readonly run: string; readonly condition: unknown; readonly env: unknown; readonly id: unknown }> => {
  const steps = field(await jobOf(file, job), "steps");
  const step: unknown = Array.isArray(steps) ? steps.find((listed) => field(listed, "name") === name) : undefined;
  const run = field(step, "run");
  if (typeof run !== "string") throw new Error(`The job ${job} of ${file} has no step ${name}.`);
  return { run, condition: field(step, "if"), env: field(step, "env"), id: field(step, "id") };
};

const decision = async (gate: Gate, event: string, answers: () => Response | undefined, last: string) => {
  const { run } = await stepOf(gate, gate.decides);
  const macs = await gate.macs();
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
      if (pathname.endsWith(`/workflows/${gate.file}/runs`)) return Response.json({ workflow_runs: [{ id: 1, conclusion: "success", head_sha: "a", head_branch: "train/1", head_repository: { full_name: repo }, head_commit: { tree_id: landed } }] });
      if (pathname.endsWith("/pulls")) return Response.json([{ head: { sha: "a" }, base: { ref: "main" } }]);
      if (pathname.endsWith("/runs/1/jobs")) return Response.json({ jobs: macs.map((name, index) => ({ name, conclusion: index === macs.length - 1 ? last : "success" })) });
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

describe.each([
  ["release.yml", packageGate],
  ["platform.yml", testGate],
])("the gate in front of the Macs of %s", (_, gate) => {
  test.each<[string, string, () => Response | undefined, string, string, boolean]>([
    ["skips them on a push whose tree a train tested", "push", () => undefined, "success", "macos=false", true],
    ["starts them when the train lost one", "push", () => undefined, "cancelled", "macos=true", true],
    ["starts them when GitHub does not answer", "push", () => new Response("{}", { status: 502 }), "success", "macos=true", true],
    ["starts them every night without a question", "schedule", () => undefined, "success", "macos=true", false],
    ["starts them for a run by hand without a question", "workflow_dispatch", () => undefined, "success", "macos=true", false],
  ])("%s", async (_, event, answers, last, output, asked) => {
    expect(await decision(gate, event, answers, last)).toEqual({ exitCode: 0, output, asked });
  });

  test("may read runs and pull requests, and compares the tree of a train alone", async () => {
    expect(field(await jobOf(gate.file, gate.job), "permissions")).toEqual({ actions: "read", contents: "read", "pull-requests": "read" });
    expect((await stepOf(gate, compare)).condition).toBe(gate.compares);
  });

  test("compares the head of the train with its merge, and hands its decision to the Macs", async () => {
    const job = await jobOf(gate.file, gate.job);
    const [checkout] = field(job, "steps") as readonly unknown[];
    expect(field(field(checkout, "with"), "fetch-depth")).toBe(2);
    expect((await stepOf(gate, compare)).env).toEqual({ MERGE: "${{ github.sha }}", HEAD: "${{ github.event.pull_request.head.sha }}" });
    const { id, env } = await stepOf(gate, gate.decides);
    expect(field(job, "outputs")).toEqual({ macos: `\${{ steps.${String(id)}.outputs.macos }}` });
    expect(env).toMatchObject({ EVENT: "${{ github.event_name }}", GH_TOKEN: "${{ github.token }}" });
  });
});

test("the gate in front of the Mac of platform.yml starts it for a train without a question", async () => {
  expect(await decision(testGate, "pull_request", () => undefined, "success")).toEqual({ exitCode: 0, output: "macos=true", asked: false });
});

test.each([0, 1])("the gate in front of the Macs of platform.yml starts them when the train lacks one of its two jobs", async (kept) => {
  const one: Gate = { ...testGate, macs: async () => (await called()).slice(kept, kept + 1) };
  expect(await decision(one, "push", () => undefined, "success")).toEqual({ exitCode: 0, output: "macos=true", asked: true });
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

test.each<[string, Gate, Readonly<Record<string, string>>, number]>([
  ["release.yml passes a train on the newest main", packageGate, {}, 0],
  ["release.yml stops a train after main moved", packageGate, { "other.txt": "other\n" }, 1],
  ["platform.yml passes a train on the newest main", testGate, {}, 0],
  ["platform.yml stops a train after main moved", testGate, { "other.txt": "other\n" }, 1],
])("the gate of %s", async (_, gate, moved, expected) => {
  const { run: script } = await stepOf(gate, compare);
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
