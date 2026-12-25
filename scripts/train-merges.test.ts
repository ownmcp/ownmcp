import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { inRepository, membersOf, readMembers } from "./train-merges.ts";

let folder = "";
const git = async (...args: readonly string[]) => (await $`git ${args}`.cwd(folder).quiet().text()).trim();
const commit = async (files: Readonly<Record<string, string>>) => {
  for (const [name, text] of Object.entries(files)) await Bun.write(join(folder, name), text);
  await git("add", "-A");
  await git("commit", "-q", "-m", Object.keys(files).join(" "));
  return git("rev-parse", "HEAD");
};
const pull = async (name: string, from: string, ...commits: readonly Readonly<Record<string, string>>[]) => {
  await git("checkout", "-q", "-B", name, from);
  for (const files of commits) await commit(files);
  return git("rev-parse", "HEAD");
};
const train = async (...members: readonly string[]) => {
  await git("checkout", "-q", "-B", "train/1", "start");
  for (const member of members) await git("merge", "-q", "--no-ff", "--no-edit", member);
  return git("rev-parse", "HEAD");
};

const lines = (changes: Readonly<Record<number, string>> = {}) => Array.from({ length: 40 }, (_, index) => `${changes[index + 1] ?? `line ${index + 1}`}\n`).join("");
let [top, bottom, rival] = ["", "", ""];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "train-merges-"));
  await git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]] as const) await git("config", key, value);
  await commit({ "shared.txt": lines() });
  await git("branch", "start");
  top = await pull("top", "start", { "shared.txt": lines({ 3: "top" }) }, { "top.txt": "top\n" });
  bottom = await pull("bottom", "start", { "shared.txt": lines({ 30: "bottom" }) });
  rival = await pull("rival", "start", { "shared.txt": lines({ 3: "rival" }) });
});

afterAll(() => rm(folder, { recursive: true, force: true }));

describe("the members of a train", () => {
  test("are the merged heads in their order", async () => {
    expect(await membersOf(folder, "start", await train(top, bottom))).toEqual([top, bottom]);
  });

  test("stay the same after main moved on", async () => {
    const head = await train(top, bottom);
    await git("checkout", "-q", "-B", "moved", "start");
    await commit({ "main.txt": "main\n" });
    expect(await membersOf(folder, "moved", head)).toEqual([top, bottom]);
  });

  test("are none on a commit of main", async () => {
    expect(await membersOf(folder, "start", await git("rev-parse", "start"))).toEqual([]);
  });

  test("are unknown when a commit follows the merges", async () => {
    await train(top, bottom);
    expect(await membersOf(folder, "start", await commit({ "repair.txt": "repair\n" }))).toBeUndefined();
  });

  test("are unknown when a commit lies between the merges", async () => {
    await train(top);
    await commit({ "repair.txt": "repair\n" });
    await git("merge", "-q", "--no-ff", "--no-edit", bottom);
    expect(await membersOf(folder, "start", await git("rev-parse", "HEAD"))).toBeUndefined();
  });

  test("are unknown when somebody solved a conflict in a merge", async () => {
    await train(top);
    await $`git merge -q --no-ff --no-edit ${rival}`.cwd(folder).nothrow().quiet();
    await commit({ "shared.txt": lines({ 3: "both" }) });
    expect(await git("rev-parse", "HEAD^2")).toBe(rival);
    expect(await membersOf(folder, "start", await git("rev-parse", "HEAD"))).toBeUndefined();
  });

  test("are unknown when somebody changed a clean merge", async () => {
    await train(top, bottom);
    await Bun.write(join(folder, "repair.txt"), "repair\n");
    await git("add", "-A");
    await git("commit", "-q", "--amend", "--no-edit");
    expect(await membersOf(folder, "start", await git("rev-parse", "HEAD"))).toBeUndefined();
  });

  test("are unknown when one commit merges two heads", async () => {
    await git("checkout", "-q", "-B", "train/1", "start");
    await git("merge", "-q", "--no-ff", "--no-edit", top, bottom);
    expect(await membersOf(folder, "start", await git("rev-parse", "HEAD"))).toBeUndefined();
  });

  test("are unknown when a merge has a third parent that changes nothing", async () => {
    await git("checkout", "-q", "-B", "empty", "start");
    await git("commit", "-q", "--allow-empty", "-m", "empty");
    const tree = await git("rev-parse", `${await train(top)}^{tree}`);
    expect(await membersOf(folder, "start", await git("commit-tree", tree, "-p", "start", "-p", top, "-p", "empty", "-m", "three parents"))).toBeUndefined();
  });

  test("come from the remote, for one train after the other", async () => {
    await git("config", "uploadpack.allowAnySHA1InWant", "true");
    await git("branch", "-f", "base", "start");
    const trains = [await train(top), await train(bottom), await train(top, bottom)];
    const read = await inRepository(async (empty) => {
      const members = readMembers(empty, folder, "base");
      return Array.fromAsync([...trains, ...trains], (train) => members(train));
    });
    expect(read).toEqual([[top], [bottom], [top, bottom], [top], [bottom], [top, bottom]]);
  });

  test("fails on a commit that is not there", async () => {
    await expect(membersOf(folder, "start", "0".repeat(40))).rejects.toThrow();
  });
});
