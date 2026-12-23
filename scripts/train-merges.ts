import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

export const inRepository = async <Result>(use: (folder: string) => Promise<Result>): Promise<Result> => {
  const folder = await mkdtemp(join(tmpdir(), "train-"));
  try {
    await $`git init -q --bare ${folder}`;
    return await use(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

const mergedTree = async (folder: string, first: string, second: string): Promise<string | undefined> => {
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

const trainPrefix = "train/";

export const isTrain = (repo: string, branch: unknown, repository: unknown): boolean => repository === repo && typeof branch === "string" && branch.startsWith(trainPrefix);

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
