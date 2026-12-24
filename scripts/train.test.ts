import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { field, type Get, GitHubError } from "./github.ts";
import type { Verdict } from "./required.ts";
import { build, close, type Depot, land, type Text } from "./train.ts";
import { membersOf, treeOf } from "./train-merges.ts";

const repo = "ownmcp/ownmcp";
const day = "2026-12-23";
type Pull = { number: number; head: string; branch: string; repository: string; base: string; state: string; draft: boolean; merged: boolean; commit?: string };
type Files = Readonly<Record<string, string>>;

const green: Verdict = { state: "success", summary: "green" };
const lines = (changes: Readonly<Record<number, string>> = {}) => Array.from({ length: 40 }, (_, index) => `${changes[index + 1] ?? `line ${index + 1}`}\n`).join("");

const world = async (root: string) => {
  const [work, remote, folder] = ["work", "remote", "folder"].map((name) => join(root, name)) as [string, string, string];
  const git = async (cwd: string, ...args: readonly string[]) => (await $`git ${args}`.cwd(cwd).quiet().text()).trim();
  for (const [path, ...flags] of [[work], [remote, "--bare"], [folder, "--bare"]] as const) {
    await $`git init -q -b main ${flags} ${path}`;
    for (const [key, value] of [["user.name", "test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"], ["uploadpack.allowAnySHA1InWant", "true"]] as const) await git(path, "config", key, value);
  }
  const commit = async (files: Files) => {
    for (const [name, text] of Object.entries(files)) await Bun.write(join(work, name), text);
    await git(work, "add", "-A");
    await git(work, "commit", "-q", "-m", Object.keys(files).join(" "));
    return git(work, "rev-parse", "HEAD");
  };
  const pulls = new Map<number, Pull>();
  const push = async (branch: string, from: string, files: Files) => {
    await git(work, "checkout", "-q", "-B", branch, from);
    const head = await commit(files);
    await git(work, "push", "-q", "-f", remote, branch);
    return head;
  };
  const open = async (number: number, branch: string, from: string, files: Files) => {
    const head = await push(branch, from, files);
    pulls.set(number, { number, head, branch, repository: repo, base: "main", state: "open", draft: false, merged: false });
    return head;
  };
  await commit({ "shared.txt": lines() });
  await git(work, "push", "-q", remote, "main");

  const verdicts = new Map<string, Verdict>();
  const redChecks = new Set<string>();
  const unposted = new Set<string>();
  const written: { readonly number: number; readonly subject: unknown; readonly body: unknown }[] = [];
  const printed: string[] = [];
  const pauses: number[] = [];
  const restarted: { readonly number: number; readonly train: string | undefined }[] = [];
  const [refused, reviewing, unreviewed] = [new Set<number>(), new Set<number>(), new Set<number>()];
  let changeLanding: Files | undefined;

  const shown = ({ number, state, draft, merged, commit: landed, head, branch, repository, base }: Pull) => ({ number, state, draft, merged, merged_at: merged ? "2026-12-23T10:00:00Z" : null, merge_commit_sha: landed ?? "e".repeat(40), head: { sha: head, ref: branch, repo: { full_name: repository } }, base: { ref: base } });
  const get: Get = async (url) => {
    if (url === "repos/ownmcp/ownmcp/pulls?state=open&base=main&per_page=100") return { body: [...pulls.values()].filter((pull) => pull.state === "open" && pull.base === "main").map(shown), next: undefined };
    const reviewed = /^repos\/ownmcp\/ownmcp\/actions\/workflows\/dependency-review\.yml\/runs\?head_sha=([0-9a-f]{40})&per_page=1$/u.exec(url)?.[1];
    if (reviewed !== undefined) return { body: { workflow_runs: [...pulls.values()].filter((pull) => pull.head === reviewed && !unreviewed.has(pull.number)).map(({ number }) => ({ id: number * 100, status: reviewing.has(number) ? "in_progress" : "completed" })) }, next: undefined };
    const holds = /^repos\/ownmcp\/ownmcp\/commits\/([0-9a-f]{40})\/pulls\?per_page=100$/u.exec(url)?.[1];
    if (holds !== undefined) return { body: [...pulls.values()].filter((pull) => pull.head === holds).map(shown), next: undefined };
    const number = Number(/^repos\/ownmcp\/ownmcp\/pulls\/(\d+)$/u.exec(url)?.[1]);
    const pull = pulls.get(number);
    if (pull) return { body: shown(pull), next: undefined };
    const [, sha, name] = /^repos\/ownmcp\/ownmcp\/commits\/([0-9a-f]{40})\/check-runs\?check_name=(\w+)&filter=latest&per_page=100$/u.exec(url) ?? [];
    if (sha !== undefined) return { body: { check_runs: (redChecks.has(`${name} ${sha}`) ? ["success", "failure"] : ["cancelled", "success"]).map((conclusion, id) => ({ id, name, conclusion })) }, next: undefined };
    const status = /^repos\/ownmcp\/ownmcp\/commits\/([0-9a-f]{40})\/status\?per_page=100$/u.exec(url)?.[1];
    if (status !== undefined) {
      const { state, summary } = verdicts.get(status) ?? green;
      return { body: { state: "pending", statuses: [{ context: "other", state: "pending" }, ...(unposted.has(status) ? [] : [{ context: "required", state, description: summary }])] }, next: undefined };
    }
    const landed = /^repos\/ownmcp\/ownmcp\/git\/commits\/([0-9a-f]{40})$/u.exec(url)?.[1];
    if (landed !== undefined) return { body: { sha: landed, tree: { sha: await treeOf(remote, landed) } }, next: undefined };
    throw new Error(`unexpected request ${url}`);
  };
  const post = async (url: string, body: unknown) => {
    const rerun = Number(/^repos\/ownmcp\/ownmcp\/actions\/runs\/(\d+)\/rerun$/u.exec(url)?.[1]) / 100;
    if (refused.has(rerun)) throw new GitHubError(`GitHub answered 502 for POST ${url}.`);
    if (rerun > 0) return restarted.push({ number: rerun, train: pulls.get(440)?.state });
    const [number, branch] = [440, String(field(body, "head"))];
    pulls.set(number, { number, head: await git(remote, "rev-parse", branch), branch, repository: repo, base: String(field(body, "base")), state: "open", draft: field(body, "draft") === true, merged: false });
    return { number };
  };
  const patch = async (url: string, body: unknown) => {
    const pull = pulls.get(Number(url.split("/").at(-1)));
    const branch = await git(remote, "for-each-ref", "--format=%(refname)", `refs/heads/${pull?.branch}`);
    if (branch === "") throw new GitHubError(`GitHub answered 422 for PATCH ${url}.`);
    return Object.assign(pull ?? {}, body);
  };
  const put = async (url: string, body: unknown) => {
    const pull = pulls.get(Number(/^repos\/ownmcp\/ownmcp\/pulls\/(\d+)\/merge$/u.exec(url)?.[1]));
    if (pull === undefined || pull.head !== field(body, "sha") || field(body, "merge_method") !== "squash") throw new GitHubError("GitHub answered 409.");
    const main = await git(remote, "rev-parse", "main");
    let tree = await git(remote, "merge-tree", "--write-tree", main, pull.head);
    if (changeLanding) {
      await push("changed", main, changeLanding);
      tree = await treeOf(remote, "changed");
    }
    const sha = await git(remote, "commit-tree", tree, "-p", main, "-m", String(field(body, "commit_title")), "-m", String(field(body, "commit_message")));
    await git(remote, "update-ref", "refs/heads/main", sha);
    Object.assign(pull, { state: "closed", merged: true, commit: sha });
    written.push({ number: pull.number, subject: field(body, "commit_title"), body: field(body, "commit_message") });
    return { sha, merged: true };
  };
  const judge = async (head: string) => verdicts.get(head) ?? green;
  const depot: Depot = { get, post, patch, put, repo, base: "main", remote, folder, own: judge, tested: judge, print: (line) => printed.push(line), pause: async (milliseconds) => void pauses.push(milliseconds) };
  return { git, remote, folder, open, push, pulls, verdicts, redChecks, unposted, written, printed, pauses, restarted, refused, reviewing, unreviewed, depot, main: () => git(remote, "rev-parse", "main"), branches: async () => (await git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads/train")).split("\n").filter(Boolean), change: (files: Files) => (changeLanding = files) };
};

const text = (number: number): Text => ({ number, subject: `feat(engine): Land member ${number} (#${number})`, body: `I checked the text of ${number}.` });

let root = "";
let state: Awaited<ReturnType<typeof world>>;
let [first, second] = ["", ""];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "train-test-"));
  state = await world(root);
  first = await state.open(1, "feat/first", "main", { "shared.txt": lines({ 3: "first" }), "first.txt": "first\n" });
  second = await state.open(2, "feat/second", "main", { "shared.txt": lines({ 30: "second" }) });
});

afterEach(() => rm(root, { recursive: true, force: true }));

const fork = async (files: Files) => {
  second = await state.open(2, "feat/second", "main", files);
  Object.assign(state.pulls.get(2) ?? {}, { repository: "fork/ownmcp" });
};

const both = () => [{ number: 1, head: first }, { number: 2, head: second }];
const unanswered = (applied: boolean): Depot => ({
  ...state.depot,
  patch: async (url, body) => {
    if (applied) await state.depot.patch(url, body);
    throw new GitHubError("GitHub answered 502.");
  },
});
const denyDeletes = (deny: boolean) => state.git(state.remote, "config", "receive.denyDeletes", String(deny));

describe("building a train", () => {
  test("opens a draft that holds a merge of each head in order", async () => {
    expect(await build(state.depot, both(), day)).toBe(440);
    expect(await state.branches()).toEqual([`train/${day}-1`]);
    expect(await membersOf(state.remote, "main", `train/${day}-1`)).toEqual([first, second]);
    expect(state.pulls.get(440)?.draft).toBe(true);
  });

  test("takes its branch back when GitHub opens no pull request", async () => {
    await expect(build({ ...state.depot, post: () => Promise.reject(new Error("GitHub answered 502.")) }, both(), day)).rejects.toThrow("502");
    expect(await state.branches()).toEqual([]);
  });

  test("takes a fork that changes no workflow", async () => {
    await fork({ "second.txt": "second\n" });
    await build(state.depot, both(), day);
    expect(await membersOf(state.remote, "main", `train/${day}-1`)).toEqual([first, second]);
  });

  test("holds back a new train beside an open one that somebody pushed to", async () => {
    await build(state.depot, both(), day);
    await state.git(join(root, "work"), "fetch", "-q", state.remote, `train/${day}-1`);
    Object.assign(state.pulls.get(440) ?? {}, { head: await state.push(`train/${day}-1`, state.pulls.get(440)?.head ?? "", { "repair.txt": "repair\n" }) });
    await expect(build(state.depot, both(), day)).rejects.toThrow("The open train #440 is not made of clean merges alone. Close it.");
  });

  test("ignores a branch of a fork that is named like a train", async () => {
    await state.open(9, "train/fork", "main", { "fork.txt": "fork\n" });
    Object.assign(state.pulls.get(9) ?? {}, { repository: "fork/ownmcp" });
    await build(state.depot, both(), day);
    expect(await state.branches()).toContain(`train/${day}-1`);
  });

  test("takes the next free number of the day", async () => {
    await build(state.depot, both(), day);
    await build(state.depot, both(), day);
    expect(await state.branches()).toEqual([`train/${day}-1`, `train/${day}-2`]);
  });

  test("leaves out a head that conflicts, also one that conflicts only after the squash of its parent", async () => {
    const rival = await state.open(3, "feat/rival", "main", { "shared.txt": lines({ 3: "rival" }) });
    const child = await state.open(4, "feat/child", first, { "first.txt": "first and child\n" });
    await build(state.depot, [...both(), { number: 3, head: rival }, { number: 4, head: child }], day);
    expect(await membersOf(state.remote, "main", `train/${day}-1`)).toEqual([first, second]);
    expect(state.printed.slice(0, 2)).toEqual([3, 4].map((number) => `#${number} is left out: it does not land cleanly or changes nothing.`));
  });

  test.each<[string, () => readonly [string, Files]]>([
    ["makes the same change as a member", () => ["main", { "shared.txt": lines({ 3: "first" }), "first.txt": "first\n" }]],
    ["takes back a change of its parent, which a squash would keep", () => [first, { "shared.txt": lines(), "child.txt": "child\n" }]],
  ])("leaves out a head that %s", async (_, change) => {
    const head = await state.open(3, "feat/third", ...change());
    await build(state.depot, [...both(), { number: 3, head }], day);
    expect(await membersOf(state.remote, "main", `train/${day}-1`)).toEqual([first, second]);
  });

  test.each<[string, () => unknown, string]>([
    ["has a new head", () => state.open(2, "feat/second", "feat/second", { "second.txt": "more\n" }), "#2 has the head"],
    ["is closed", () => Object.assign(state.pulls.get(2) ?? {}, { state: "closed" }), "#2 is not open."],
    ["is a draft", () => Object.assign(state.pulls.get(2) ?? {}, { draft: true }), "#2 is a draft."],
    ["goes into another branch", () => Object.assign(state.pulls.get(2) ?? {}, { base: "feat/first" }), "#2 goes into feat/first."],
    ["is red on its own", () => state.verdicts.set(second, { state: "failure", summary: "check ubuntu-latest ended with failure." }), "#2: check ubuntu-latest ended with failure."],
    ["still runs", () => state.verdicts.set(second, { state: "pending", summary: "ci runs." }), "#2: ci runs."],
    ["has a red attribution", () => state.redChecks.add(`attribution ${second}`), "#2: attribution is not green."],
    ["has a red changelog", () => state.redChecks.add(`changelog ${second}`), "#2: changelog is not green."],
    ["changes a workflow from a fork", () => fork({ ".github/workflows/ci.yml": "jobs: {}\n" }), "#2 is from a fork and changes a workflow."],
  ])("changes nothing when a pull request %s", async (_, spoil, message) => {
    await spoil();
    await expect(build(state.depot, both(), day)).rejects.toThrow(message);
    expect(await state.branches()).toEqual([]);
  });

  test("refuses more than twelve pull requests, none and the same one twice", async () => {
    const thirteen = Array.from({ length: 13 }, (_, index) => ({ number: index + 1, head: first }));
    for (const goes of [thirteen, [], [...both(), { number: 1, head: first }]]) await expect(build(state.depot, goes, day)).rejects.toThrow("Name 1 to 12 different pull requests.");
    await expect(build(state.depot, thirteen.slice(1), day)).rejects.toThrow("unexpected request");
  });
});

describe("landing a train", () => {
  const landBoth = () => land(state.depot, 440, [text(2), text(1)]);

  test("squashes each member in the order of the train with its own text and ends on the tree of the train", async () => {
    await build(state.depot, both(), day);
    const tree = await treeOf(state.remote, `train/${day}-1`);
    await landBoth();
    expect(state.written).toEqual([1, 2].map(text).map(({ number, subject, body }) => ({ number, subject, body })));
    expect(await treeOf(state.remote, "main")).toBe(tree);
    expect(state.printed).toContain(`main ${await state.main()} has the expected tree ${tree}.`);
    expect(state.pulls.get(440)?.state).toBe("closed");
    expect(await state.branches()).toEqual([]);
    expect(state.printed.filter((line) => /^#[12] [0-9a-f]{40} tree [0-9a-f]{40} \d{4}-/u.test(line))).toHaveLength(2);
  });

  test("says that every member landed when GitHub keeps the branch, and a close then deletes it", async () => {
    await build(state.depot, both(), day);
    await denyDeletes(true);
    await expect(landBoth()).rejects.toThrow('Every member landed. Run "bun scripts/train.ts close 440", it closes the train and deletes its branch.');
    expect(state.pulls.get(440)?.state).toBe("closed");
    await denyDeletes(false);
    await close(state.depot, 440);
    expect(await state.branches()).toEqual([]);
  });

  test.each([true, false])("says that every member landed when GitHub gives an error for the close, applied: %p", async (applied) => {
    await build(state.depot, both(), day);
    await expect(land(unanswered(applied), 440, [text(1), text(2)])).rejects.toThrow("GitHub answered 502.\nEvery member landed.");
    expect(state.printed).not.toContain("#440 is closed.");
    await close(state.depot, 440);
    expect(state.pulls.get(440)?.state).toBe("closed");
    expect(await state.branches()).toEqual([]);
  });

  test.each<[string, () => unknown, string]>([
    ["a member has a new head", () => state.open(1, "feat/first", "feat/first", { "first.txt": "again\n" }), "no named pull request has this head"],
    ["a member is closed", () => Object.assign(state.pulls.get(2) ?? {}, { state: "closed" }), "#2 is not open."],
    ["a member is a draft", () => Object.assign(state.pulls.get(2) ?? {}, { draft: true }), "#2 is a draft."],
    ["a member waits for a green train", () => state.verdicts.set(second, { state: "pending", summary: "Train #440: ci runs." }), "#2: required is pending: Train #440: ci runs."],
    ["GitHub holds no status of a member yet", () => state.unposted.add(second), "#2: required has no status yet."],
    ["the train itself is red and its members are green by another train", () => state.verdicts.set(state.pulls.get(440)?.head ?? "", { state: "failure", summary: "platform macos-latest ended with failure." }), "#440: platform macos-latest ended with failure."],
    ["a member has a red attribution", () => state.redChecks.add(`attribution ${second}`), "#2: attribution is not green."],
    ["main holds the change of a member already", () => state.push("main", "main", { "shared.txt": lines({ 30: "second" }) }), "#2 does not land cleanly on"],
    ["main got a change that conflicts", () => state.push("main", "main", { "shared.txt": lines({ 30: "main" }) }), "#440 conflicts with main"],
    ["somebody pushed a commit to the train", async () => Object.assign(state.pulls.get(440) ?? {}, { head: await state.push(`train/${day}-1`, state.pulls.get(440)?.head ?? "", { "repair.txt": "repair\n" }) }), "#440 is not made of clean merges alone."],
    ["the train is closed", () => Object.assign(state.pulls.get(440) ?? {}, { state: "closed" }), "#440 is no open train into main."],
  ])("merges nothing when %s", async (_, spoil, message) => {
    await build(state.depot, both(), day);
    await state.git(join(root, "work"), "fetch", "-q", state.remote, `train/${day}-1`);
    await spoil();
    await expect(landBoth()).rejects.toThrow(message);
    expect(state.written).toEqual([]);
  });

  test.each<[string, readonly Text[], string]>([
    ["a member has no text", [text(1)], "no named pull request has this head"],
    ["a subject lacks its number", [text(1), { ...text(2), subject: "feat(engine): Land member" }], "#2 needs a subject"],
    ["a body is empty", [text(1), { ...text(2), body: "\n" }], "#2 needs a subject"],
  ])("merges nothing when %s", async (_, texts, message) => {
    await build(state.depot, both(), day);
    await expect(land(state.depot, 440, texts)).rejects.toThrow(message);
    expect(state.written).toEqual([]);
  });

  const failing = (fails: (merge: number) => boolean, afterwards = false): Depot => {
    let merges = 0;
    const put = async (url: string, body: unknown) => {
      const fail = fails(++merges);
      const answer = fail && !afterwards ? undefined : await state.depot.put(url, body);
      if (fail) throw new GitHubError("GitHub answered 502.");
      return answer;
    };
    return { ...state.depot, put };
  };

  test.each<[string, (merge: number) => boolean, boolean, number]>([
    ["GitHub refuses the first member twice", (merge) => merge <= 2, false, 2],
    ["GitHub refuses the last member four times", (merge) => merge >= 2 && merge <= 5, false, 4],
    ["GitHub lands a member and gives an error", (merge) => merge === 1, true, 1],
  ])("lands each member once when %s", async (_, fails, afterwards, waits) => {
    await build(state.depot, both(), day);
    const tree = await treeOf(state.remote, `train/${day}-1`);
    await land(failing(fails, afterwards), 440, [text(1), text(2)]);
    expect(state.written.map(({ number }) => number)).toEqual([1, 2]);
    expect(await treeOf(state.remote, "main")).toBe(tree);
    expect(state.pauses).toEqual(Array.from({ length: waits }, () => 30_000));
    expect(state.pulls.get(440)?.state).toBe("closed");
  });

  test("names what is missing after five tries, holds back a new train and lands the rest in a second run", async () => {
    await build(state.depot, both(), day);
    await expect(land(failing((merge) => merge >= 2), 440, [text(1), text(2)])).rejects.toThrow("GitHub answered 502.\nStop: GitHub did not confirm #2 of #440. Run the same command again, it goes on from here.");
    expect(state.pauses).toHaveLength(4);
    await expect(build(state.depot, [{ number: 2, head: second }], day)).rejects.toThrow("Nothing was changed.\n#1 of the open train #440 has landed. Land the rest of #440 or close it.");
    expect(await state.branches()).toEqual([`train/${day}-1`]);
    await landBoth();
    expect(state.written.map(({ number }) => number)).toEqual([1, 2]);
    expect(await state.branches()).toEqual([]);
  });

  test("names the members behind the one that GitHub did not confirm", async () => {
    await build(state.depot, both(), day);
    await expect(land(failing(() => true), 440, [text(1), text(2)])).rejects.toThrow("GitHub did not confirm #1 of #440. #2 did not land. Run the same command again");
    expect(state.written).toEqual([]);
  });

  test.each<[string, () => unknown, string]>([
    ["gets a new head", () => state.open(2, "feat/second", "feat/second", { "second.txt": "untested\n" }), "Stop: #2 has the head"],
    ["is closed", () => Object.assign(state.pulls.get(2) ?? {}, { state: "closed" }), "Stop: #2 is not open. #2 of #440 did not land. Close #440 and build a new train."],
  ])("stops at once when a member %s between two tries", async (_, change, message) => {
    await build(state.depot, both(), day);
    const pause = async (milliseconds: number) => {
      await state.depot.pause(milliseconds);
      await change();
    };
    await expect(land({ ...failing((merge) => merge === 2), pause }, 440, [text(1), text(2)])).rejects.toThrow(message);
    expect(state.written.map(({ number }) => number)).toEqual([1]);
    expect(state.pauses).toHaveLength(1);
  });

  test("goes on after a landing that stopped halfway", async () => {
    await build(state.depot, both(), day);
    const tree = await treeOf(state.remote, `train/${day}-1`);
    const { put } = state.depot;
    let merges = 0;
    await expect(land({ ...state.depot, put: (url, body) => (++merges === 2 ? Promise.reject(new Error("GitHub answered 405.")) : put(url, body)) }, 440, [text(1), text(2)])).rejects.toThrow("405");
    expect(state.written.map(({ number }) => number)).toEqual([1]);
    await landBoth();
    expect(state.written.map(({ number }) => number)).toEqual([1, 2]);
    expect(await treeOf(state.remote, "main")).toBe(tree);
  });

  test("lands on a main that moved without a conflict and names both trees", async () => {
    await build(state.depot, both(), day);
    const tested = await treeOf(state.remote, `train/${day}-1`);
    await state.push("main", "main", { "other.txt": "other\n" });
    const expected = await state.git(state.remote, "merge-tree", "--write-tree", "main", `train/${day}-1`);
    await landBoth();
    expect(await treeOf(state.remote, "main")).toBe(expected);
    expect(state.printed).toContain(`main moved: the landing gives the tree ${expected}, and the train was tested with ${tested}.`);
  });

  test("says that every member landed when main moves right after the last one", async () => {
    await build(state.depot, both(), day);
    const put: Depot["put"] = async (url, body) => {
      const answer = await state.depot.put(url, body);
      if (state.written.length === 2) {
        await state.git(join(root, "work"), "fetch", "-q", state.remote, "main");
        await state.push("main", "FETCH_HEAD", { "other.txt": "other\n" });
      }
      return answer;
    };
    await expect(land({ ...state.depot, put }, 440, [text(1), text(2)])).rejects.toThrow('Every member landed. Run "bun scripts/train.ts close 440"');
    await close(state.depot, 440);
    expect(state.pulls.get(440)?.state).toBe("closed");
    expect(await state.branches()).toEqual([]);
  });

  test("names one tree only when main did not move", async () => {
    await build(state.depot, both(), day);
    await landBoth();
    expect(state.printed.filter((line) => line.startsWith("main moved"))).toEqual([]);
  });

  test("merges nothing when main took back a change that a member holds too", async () => {
    const before = await state.main();
    await state.push("main", "main", { "shared.txt": lines({ 15: "both" }) });
    first = await state.open(1, "feat/first", before, { "shared.txt": lines({ 3: "first", 15: "both" }) });
    await build(state.depot, both(), day);
    await state.push("main", "main", { "shared.txt": lines() });
    await expect(landBoth()).rejects.toThrow("does not give the tree");
    expect(state.written).toEqual([]);
  });

  test("stops after the first member when GitHub lands another tree", async () => {
    await build(state.depot, both(), day);
    state.change({ "surprise.txt": "surprise\n" });
    await expect(landBoth()).rejects.toThrow("Stop: #1 landed on");
    expect(state.written.map(({ number }) => number)).toEqual([1]);
    expect(state.pulls.get(440)?.state).toBe("open");
  });
});

describe("closing a train", () => {
  const byTrain = (verdict: Verdict["state"], ...heads: readonly string[]) => heads.forEach((head) => state.verdicts.set(head, { state: verdict, summary: "Train #440: ci, dependency review and release succeeded on 2 pull requests." }));
  const afterClose = (...numbers: readonly number[]) => numbers.map((number) => ({ number, train: "closed" }));

  beforeEach(async () => {
    await build(state.depot, both(), day);
    byTrain("success", first, second);
  });

  test("asks for a new verdict on each member that the train made green, after it is closed, and says how long it is green", async () => {
    await close(state.depot, 440);
    expect(state.pulls.get(440)?.state).toBe("closed");
    expect(await state.branches()).toEqual([]);
    expect(state.restarted).toEqual(afterClose(1, 2));
    expect(state.written).toEqual([]);
    expect(state.printed.slice(-3)).toEqual(["#440 is closed.", ...[1, 2].map((number) => `#${number} gets a new verdict without #440. It can stay green until required has run again. Do not merge it before.`)]);
  });

  test("asks for a new verdict on the members of a train that somebody pushed to", async () => {
    await state.git(join(root, "work"), "fetch", "-q", state.remote, `train/${day}-1`);
    Object.assign(state.pulls.get(440) ?? {}, { head: await state.push(`train/${day}-1`, state.pulls.get(440)?.head ?? "", { "repair.txt": "repair\n" }) });
    await close(state.depot, 440);
    expect(state.restarted).toEqual(afterClose(1, 2));
    expect(await state.branches()).toEqual([]);
  });

  test.each<Verdict["state"]>(["pending", "failure"])("asks for a new verdict on a member with the status %s, because a green one can be on its way", async (status) => {
    byTrain(status, first);
    await close(state.depot, 440);
    expect(state.restarted).toEqual(afterClose(1, 2));
  });

  test.each<[string, () => void]>([
    ["is green by another train", () => state.verdicts.set(first, { state: "success", summary: "Train #4401: ci succeeded." })],
    ["is green by its own tests", () => state.verdicts.set(first, { state: "success", summary: "ci and dependency review succeeded." })],
    ["has a dependency review in progress", () => state.reviewing.add(1)],
    ["has landed", () => Object.assign(state.pulls.get(1) ?? {}, { state: "closed", merged: true })],
    ["has a new head", () => Object.assign(state.pulls.get(1) ?? {}, { head: "f".repeat(40) })],
  ])("starts nothing again for a member that %s", async (_, change) => {
    change();
    await close(state.depot, 440);
    expect(state.restarted).toEqual(afterClose(2));
  });

  test.each([true, false])("names each member that can be green when GitHub gives an error for the close, and goes on in a second run, applied: %p", async (applied) => {
    await expect(close(unanswered(applied), 440)).rejects.toThrow("GitHub answered 502.\n#1 can still be green by #440.\n#2 can still be green by #440.\nRun the same command again, it goes on from here.");
    expect(state.restarted).toEqual([]);
    await close(state.depot, 440);
    expect(state.restarted).toEqual(afterClose(1, 2));
    expect(await state.branches()).toEqual([]);
  });

  test.each([
    ["the status", "/status?per_page=100"],
    ["the dependency review", "/dependency-review.yml/runs"],
  ])("names the member when GitHub does not show %s of it after the close", async (_, part) => {
    const get: Get = (url) => (url.includes(first) && url.includes(part) ? Promise.reject(new GitHubError("GitHub answered 502.")) : state.depot.get(url));
    await expect(close({ ...state.depot, get }, 440)).rejects.toThrow("#1 can still be green by #440: GitHub answered 502.\nRun the same command again, it goes on from here.");
    expect(state.restarted).toEqual(afterClose(2));
  });

  test("changes nothing when GitHub does not list the open pull requests", async () => {
    const get: Get = (url) => (url.includes("/pulls?state=open") ? Promise.reject(new GitHubError("GitHub answered 502.")) : state.depot.get(url));
    await expect(close({ ...state.depot, get }, 440)).rejects.toThrow("GitHub answered 502.");
    expect(state.pulls.get(440)?.state).toBe("open");
    expect(state.restarted).toEqual([]);
    expect(await state.branches()).toEqual([`train/${day}-1`]);
  });

  test("goes on after a member that GitHub refuses, names it, and starts it in a second run, also with its status on its way", async () => {
    state.refused.add(1);
    byTrain("pending", first);
    const stopped = close(state.depot, 440);
    await expect(stopped).rejects.toThrow("#1 can still be green by #440: GitHub answered 502");
    await expect(stopped).rejects.toThrow("Run the same command again, it goes on from here.");
    expect(state.restarted).toEqual(afterClose(2));
    expect(state.pulls.get(440)?.state).toBe("closed");
    state.refused.clear();
    await close(state.depot, 440);
    expect(state.restarted.slice(1)).toEqual(afterClose(1, 2));
  });

  test("names a member without a dependency review", async () => {
    state.unreviewed.add(1);
    await expect(close(state.depot, 440)).rejects.toThrow("#1 can still be green by #440: GitHub holds no dependency review");
    expect(state.restarted).toEqual(afterClose(2));
  });

  test("names the branch that GitHub kept, and cleans up in a second run", async () => {
    await denyDeletes(true);
    await expect(close(state.depot, 440)).rejects.toThrow(`The branch train/${day}-1 is still there:`);
    await denyDeletes(false);
    await close(state.depot, 440);
    expect(await state.branches()).toEqual([]);
  });

  test("names the green member and the branch when GitHub refuses both", async () => {
    state.refused.add(1);
    await denyDeletes(true);
    const stopped = close(state.depot, 440);
    await expect(stopped).rejects.toThrow("#1 can still be green by #440: GitHub answered 502");
    await expect(stopped).rejects.toThrow(`The branch train/${day}-1 is still there:`);
  });

  test("names the branch when the remote is gone after the close", async () => {
    const patch: Depot["patch"] = async (url, body) => {
      const answer = await state.depot.patch(url, body);
      await rename(state.remote, `${state.remote}.gone`);
      return answer;
    };
    await expect(close({ ...state.depot, patch }, 440)).rejects.toThrow(`The branch train/${day}-1 is still there:`);
    expect(state.restarted).toEqual(afterClose(1, 2));
  });

  test("leaves a newer train alone that has the branch name of the closed one", async () => {
    const closed = { ...state.pulls.get(440) } as Pull;
    await close(state.depot, 440);
    await build(state.depot, [{ number: 1, head: first }], day);
    state.pulls.set(440, { ...closed, state: "closed" });
    await close(state.depot, 440);
    expect(await state.branches()).toEqual([`train/${day}-1`]);
  });

  test.each<[string, number, () => void]>([
    ["a pull request that is no train", 1, () => undefined],
    ["a train into another branch", 440, () => Object.assign(state.pulls.get(440) ?? {}, { base: "feat/base" })],
  ])("leaves %s alone", async (_, number, change) => {
    change();
    await expect(close(state.depot, number)).rejects.toThrow(`#${number} is no train into main.`);
    expect(state.pulls.get(number)?.state).toBe("open");
  });
});
