import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { field } from "./github.ts";
import { packageJobs } from "./main-packages.ts";
import { trainRunOn } from "./tested-trees.ts";

const repo = "ownmcp/ownmcp";
const tree = "7a784e98c1f04b5d8e6f90a1b2c3d4e5f6a7b8c9";
const now = Date.parse("2026-12-24T14:00:00Z");
type Job = { readonly name: string; readonly conclusion: string | null };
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

const comparison = async (): Promise<string> => {
  const workflow = Bun.YAML.parse(await Bun.file(new URL("../.github/workflows/release.yml", import.meta.url)).text());
  const steps = field(field(field(workflow, "jobs"), "inputs"), "steps");
  const script = Array.isArray(steps) ? field(steps.find((step) => field(step, "name") === "Compare the tree of the train with the tree under test"), "run") : undefined;
  if (typeof script !== "string") throw new Error("release.yml compares no trees.");
  return script;
};

test.each<[string, Readonly<Record<string, string>>, number]>([
  ["passes a train on the newest main", {}, 0],
  ["stops a train after main moved", { "other.txt": "other\n" }, 1],
])("the package inputs job %s", async (_, moved, expected) => {
  const script = await comparison();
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
