import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { field, type Get } from "./github.ts";

export const inRepository = async <Result>(use: (folder: string) => Promise<Result>): Promise<Result> => {
  const folder = await mkdtemp(join(tmpdir(), "train-"));
  try {
    await $`git init -q --bare ${folder}`;
    return await use(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

export const mergedTree = async (folder: string, first: string, second: string): Promise<string | undefined> => {
  const { exitCode, stdout, stderr } = await $`git merge-tree --write-tree ${first} ${second}`.cwd(folder).nothrow().quiet();
  if (exitCode > 1) throw new Error(`git merge-tree ended with ${exitCode}: ${stderr.toString().trim()}`);
  return exitCode === 0 ? stdout.toString().trim() : undefined;
};

export const membersOf = async (folder: string, base: string, train: string): Promise<readonly string[] | undefined> => {
  const commits = (await $`git log --first-parent --format=${"%T %P"} ${`${base}..${train}`}`.cwd(folder).text()).split("\n").filter(Boolean);
  const members: string[] = [];
  for (const commit of commits) {
    const [tree, first, second, ...more] = commit.split(" ");
    if (first === undefined || second === undefined || more.length > 0) return undefined;
    if ((await mergedTree(folder, first, second)) !== tree) return undefined;
    members.push(second);
  }
  return members.toReversed();
};

export const trainPrefix = "train/";
export const memberPrefix = "member/";

const startsWith =
  (prefix: string) =>
  (repo: string, branch: unknown, repository: unknown): boolean =>
    repository === repo && typeof branch === "string" && branch.toLowerCase().startsWith(prefix);

export const isTrain = startsWith(trainPrefix);
export const isMember = startsWith(memberPrefix);

const verdictAuthor = "github-actions[bot]";

export const greenVerdict = async (get: Get, repo: string, head: string): Promise<unknown> => {
  const { body: newestFirst } = await get(`repos/${repo}/commits/${head}/statuses?per_page=100`);
  const latest: unknown = Array.isArray(newestFirst) ? newestFirst.find((status) => field(status, "context") === "required") : undefined;
  return field(latest, "state") === "success" && field(field(latest, "creator"), "login") === verdictAuthor ? latest : undefined;
};

export type Members = (train: string) => Promise<readonly string[] | undefined>;

export const readMembers = (folder: string, remote: string, base: string): Members => {
  const known = new Map<string, ReturnType<Members>>();
  const read = async (train: string) => {
    await $`git fetch -q --no-tags ${remote} ${`+refs/heads/${base}:refs/heads/${base}`} ${train}`.cwd(folder);
    return membersOf(folder, `refs/heads/${base}`, train);
  };
  return (train) => {
    const members = known.get(train) ?? read(train);
    known.set(train, members);
    return members;
  };
};

export type Step = { readonly head: string; readonly tree: string };
export type Plan = { readonly steps: readonly Step[]; readonly left: readonly string[]; readonly train: string };

export const treeOf = async (folder: string, commit: string): Promise<string> => (await $`git rev-parse ${`${commit}^{tree}`}`.cwd(folder).text()).trim();

const commitOf = async (folder: string, tree: string, parents: readonly string[], message: string): Promise<string> =>
  (await $`git commit-tree ${tree} ${parents.flatMap((parent) => ["-p", parent])} -m ${message}`.cwd(folder).text()).trim();

export const planOf = async (folder: string, base: string, heads: readonly string[]): Promise<Plan> => {
  let squashed = base;
  let train = base;
  const steps: Step[] = [];
  const left: string[] = [];
  for (const head of heads) {
    const tree = await mergedTree(folder, squashed, head);
    if (tree === undefined || tree === (await treeOf(folder, squashed)) || tree !== (await mergedTree(folder, train, head))) {
      left.push(head);
      continue;
    }
    squashed = await commitOf(folder, tree, [squashed], `Land ${head}`);
    train = await commitOf(folder, tree, [train, head], `Merge ${head} into the train`);
    steps.push({ head, tree });
  }
  return { steps, left, train };
};
