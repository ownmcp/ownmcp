import { $ } from "bun";
import { client, field, type Get, GitHubError, pages, type Post } from "./github.ts";
import { evaluateHead, evaluateOwn, type Verdict } from "./required.ts";
import { inRepository, isTrain, membersOf, mergedTree, planOf, readMembers, trainPrefix, treeOf } from "./train-merges.ts";

export class TrainError extends Error {}

export const largest = 12;
const ownChecks = ["attribution", "changelog"];

export type Depot = {
  readonly get: Get;
  readonly post: Post;
  readonly patch: Post;
  readonly put: Post;
  readonly repo: string;
  readonly base: string;
  readonly remote: string;
  readonly folder: string;
  readonly own: (head: string) => Promise<Verdict>;
  readonly tested: (train: string) => Promise<Verdict>;
  readonly print: (line: string) => void;
  readonly pause: (milliseconds: number) => Promise<void>;
};

type Pull = { readonly number: number; readonly head: string; readonly branch: string; readonly repository: unknown; readonly base: unknown; readonly state: unknown; readonly draft: boolean; readonly merged: boolean; readonly landed: string };

const readPull = async ({ get, repo }: Depot, number: number): Promise<Pull> => {
  const { body } = await get(`repos/${repo}/pulls/${number}`);
  const from = field(body, "head");
  const [head, branch] = [field(from, "sha"), field(from, "ref")];
  if (typeof head !== "string" || typeof branch !== "string") throw new GitHubError(`GitHub returned no head for #${number}.`);
  return { number, head, branch, repository: field(field(from, "repo"), "full_name"), base: field(field(body, "base"), "ref"), state: field(body, "state"), draft: field(body, "draft") === true, merged: field(body, "merged") === true, landed: String(field(body, "merge_commit_sha")) };
};

const posted = async ({ get, repo }: Depot, head: string): Promise<Verdict> => {
  const statuses = field((await get(`repos/${repo}/commits/${head}/status?per_page=100`)).body, "statuses");
  const required: unknown = Array.isArray(statuses) ? statuses.find((status) => field(status, "context") === "required") : undefined;
  if (required === undefined) return { state: "pending", summary: "required has no status yet." };
  return { state: field(required, "state") === "success" ? "success" : "pending", summary: `required is ${String(field(required, "state"))}: ${String(field(required, "description"))}` };
};

const changeOf = ({ base }: Depot, pull: Pull, head: string): string | undefined => {
  if (pull.state !== "open") return `#${pull.number} is not open.`;
  if (pull.draft) return `#${pull.number} is a draft.`;
  if (pull.base !== base) return `#${pull.number} goes into ${String(pull.base)}.`;
  return pull.head === head ? undefined : `#${pull.number} has the head ${pull.head}, and not ${head}.`;
};

const problemsOf = async (depot: Depot, pull: Pull, head: string, judge: (head: string) => Promise<Verdict>): Promise<readonly string[]> => {
  const { get, repo } = depot;
  const change = changeOf(depot, pull, head);
  if (change !== undefined) return [change];
  const verdict = await judge(head);
  const checks = await Promise.all(
    ownChecks.map(async (name) => {
      const runs = await pages(get, `repos/${repo}/commits/${head}/check-runs?check_name=${name}&filter=latest&per_page=100`, (body) => field(body, "check_runs"));
      const [newest] = runs.toSorted((a, b) => Number(field(b, "id")) - Number(field(a, "id")));
      return field(newest, "conclusion") === "success" ? [] : [`#${pull.number}: ${name} is not green.`];
    }),
  );
  return [...(verdict.state === "success" ? [] : [`#${pull.number}: ${verdict.summary}`]), ...checks.flat()];
};

const stopOn = (problems: readonly string[]): void => {
  if (problems.length > 0) throw new TrainError(["Nothing was changed.", ...problems].join("\n"));
};

const fetched = async ({ remote, folder, base }: Depot, heads: readonly string[]): Promise<string> => {
  await $`git fetch -q --no-tags ${remote} ${`+refs/heads/${base}:refs/heads/${base}`} ${heads}`.cwd(folder);
  return (await $`git rev-parse ${`refs/heads/${base}`}`.cwd(folder).text()).trim();
};

type Open = { readonly number: number; readonly head: string; readonly train: boolean };

const openPulls = async ({ get, repo, base }: Depot): Promise<readonly Open[]> =>
  (await pages(get, `repos/${repo}/pulls?state=open&base=${base}&per_page=100`)).flatMap((pull) => {
    const [number, from] = [field(pull, "number"), field(pull, "head")];
    const head = field(from, "sha");
    return typeof number === "number" && typeof head === "string" ? [{ number, head, train: isTrain(repo, field(from, "ref"), field(field(from, "repo"), "full_name")) }] : [];
  });

const halfLanded = async (depot: Depot): Promise<readonly string[]> => {
  const { get, repo, folder } = depot;
  const trains = (await openPulls(depot)).filter(({ train }) => train);
  const main = await fetched(depot, trains.map(({ head }) => head));
  const found = await Promise.all(
    trains.map(async ({ number, head }) => {
      const members = await membersOf(folder, main, head);
      if (members === undefined) return [`The open train #${number} is not made of clean merges alone. Close it.`];
      const pulls = await Promise.all(members.map(async (member) => (await pages(get, `repos/${repo}/commits/${member}/pulls?per_page=100`)).filter((pull) => field(field(pull, "head"), "sha") === member && typeof field(pull, "merged_at") === "string")));
      return pulls.flat().map((pull) => `#${String(field(pull, "number"))} of the open train #${number} has landed. Land the rest of #${number} or close it.`);
    }),
  );
  return found.flat();
};

export type Go = { readonly number: number; readonly head: string };

export const build = async (depot: Depot, goes: readonly Go[], day: string): Promise<number> => {
  const { post, repo, base, remote, folder, own, print } = depot;
  if (goes.length === 0 || goes.length > largest || new Set(goes.map(({ number }) => number)).size !== goes.length) throw new TrainError(`Name 1 to ${largest} different pull requests.`);
  const checked = await Promise.all(
    goes.map(async ({ number, head }) => {
      const pull = await readPull(depot, number);
      return { number, head, fork: pull.repository !== repo, problems: await problemsOf(depot, pull, head, own) };
    }),
  );
  stopOn([...checked.flatMap(({ problems }) => problems), ...(await halfLanded(depot))]);
  const main = await fetched(depot, goes.map(({ head }) => head));
  const foreign = await Promise.all(
    checked.filter(({ fork }) => fork).map(async ({ number, head }) => ((await $`git diff --name-only --no-renames ${`${main}...${head}`} -- .github/workflows`.cwd(folder).text()).trim() === "" ? [] : [`#${number} is from a fork and changes a workflow.`])),
  );
  stopOn(foreign.flat());
  const { steps, left, train } = await planOf(folder, main, goes.map(({ head }) => head));
  const numbered = (head: string) => `#${goes.find((go) => go.head === head)?.number}`;
  for (const head of left) print(`${numbered(head)} is left out: it does not land cleanly or changes nothing.`);
  if (steps.length === 0) throw new TrainError("Nothing was changed.\nNo pull request is left for the train.");
  const taken = (await $`git ls-remote ${remote} ${`refs/heads/${trainPrefix}${day}-*`}`.cwd(folder).text()).split("\n").map((line) => Number(/-(\d+)$/u.exec(line)?.[1] ?? 0));
  const branch = `${trainPrefix}${day}-${Math.max(0, ...taken) + 1}`;
  await $`git push -q ${remote} ${`${train}:refs/heads/${branch}`}`.cwd(folder);
  const body = ["I test these pull requests together. I do not merge this one.", "", ...steps.map(({ head }) => `- ${numbered(head)} at ${head}`), ""].join("\n");
  const opened = await post(`repos/${repo}/pulls`, { title: `test(checks): Run ${branch}`, head: branch, base, draft: true, body }).catch(async (error: unknown) => {
    await $`git push -q ${remote} --delete ${branch}`.cwd(folder);
    throw error;
  });
  const number = field(opened, "number");
  if (typeof number !== "number") throw new GitHubError(`GitHub returned no number for the pull request of ${branch}.`);
  print(`#${number} ${branch} ${train} holds ${steps.map(({ head }) => numbered(head)).join(", ")} on ${main}`);
  return number;
};

const tries = 5;
const betweenTries = 30_000;

const squashed = async (depot: Depot, pull: Pull, subject: string, body: string): Promise<{ readonly commit: string; readonly tree: string }> => {
  const { get, put, repo, pause, print } = depot;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const now = attempt === 1 ? pull : await readPull(depot, pull.number);
      const { merged, landed } = now;
      const change = merged ? undefined : changeOf(depot, now, pull.head);
      if (change !== undefined) throw new TrainError(change);
      const commit = merged ? landed : String(field(await put(`repos/${repo}/pulls/${pull.number}/merge`, { merge_method: "squash", sha: pull.head, commit_title: subject, commit_message: body }), "sha"));
      return { commit, tree: String(field(field((await get(`repos/${repo}/git/commits/${commit}`)).body, "tree"), "sha")) };
    } catch (error) {
      if (!(error instanceof GitHubError) || attempt === tries) throw error;
      print(`#${pull.number}, try ${attempt} of ${tries}: ${error.message}`);
      await pause(betweenTries);
    }
  }
};

const closed = async ({ patch, repo, print }: Depot, { number, state }: Pull): Promise<readonly string[]> => {
  try {
    if (state === "open") await patch(`repos/${repo}/pulls/${number}`, { state: "closed" });
    print(`#${number} is closed.`);
    return [];
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    return [error.message];
  }
};

const branchLeft = async ({ remote, folder }: Depot, { branch, head }: Pull): Promise<readonly string[]> => {
  const ref = `refs/heads/${branch}`;
  const listed = await $`git ls-remote ${remote} ${ref}`.cwd(folder).nothrow().quiet();
  if (listed.exitCode === 0 && !listed.stdout.toString().startsWith(`${head}\t`)) return [];
  const last = listed.exitCode === 0 ? await $`git push -q ${remote} --delete ${ref}`.cwd(folder).nothrow().quiet() : listed;
  return last.exitCode === 0 ? [] : [`The branch ${branch} is still there: ${last.stderr.toString().trim()}`];
};

export type Text = { readonly number: number; readonly subject: string; readonly body: string };

export const land = async (depot: Depot, number: number, texts: readonly Text[], now: () => Date = () => new Date()): Promise<void> => {
  const { repo, base, folder, print } = depot;
  const train = await readPull(depot, number);
  if (train.state !== "open" || train.base !== base || !isTrain(repo, train.branch, train.repository)) throw new TrainError(`#${number} is no open train into ${base}.`);
  const main = await fetched(depot, [train.head]);
  const members = await membersOf(folder, main, train.head);
  if (members === undefined || members.length === 0) throw new TrainError(`#${number} is not made of clean merges alone.`);
  const tested = await depot.tested(train.head);
  if (tested.state !== "success") throw new TrainError(`Nothing was changed.\n#${number}: ${tested.summary}`);
  const pulls = await Promise.all(texts.map(async (text) => ({ ...text, pull: await readPull(depot, text.number) })));
  const landing = members.map((head) => ({ head, found: pulls.find(({ pull }) => pull.head === head) }));
  const open = landing.flatMap(({ head, found }) => (found && !found.pull.merged ? [{ head, ...found }] : []));
  stopOn([
    ...landing.filter(({ found }) => found === undefined).map(({ head }) => `The train holds ${head}, and no named pull request has this head.`),
    ...pulls.filter(({ pull }) => !members.includes(pull.head)).map(({ pull }) => `#${pull.number} has the head ${pull.head}, which is not in the train.`),
    ...pulls.filter(({ subject, body, number: named }) => !subject.endsWith(` (#${named})`) || subject.includes("\n") || body.trim() === "").map(({ number: named }) => `#${named} needs a subject of one line that ends in (#${named}), and a body.`),
    ...(await Promise.all(open.map(({ pull, head }) => problemsOf(depot, pull, head, (member) => posted(depot, member))))).flat(),
  ]);
  const expected = await mergedTree(folder, main, train.head);
  if (expected === undefined) throw new TrainError(`Nothing was changed.\n#${number} conflicts with ${base} ${main}.`);
  const { steps, left } = await planOf(folder, main, open.map(({ head }) => head));
  stopOn(open.filter(({ head }) => left.includes(head)).map(({ number: named }) => `#${named} does not land cleanly on ${main} or changes nothing there.`));
  if ((steps.at(-1)?.tree ?? (await treeOf(folder, main))) !== expected) throw new TrainError(`Nothing was changed.\nThe landing on ${main} does not give the tree ${expected}, the merge of the train.`);
  const trainTree = await treeOf(folder, train.head);
  if (trainTree !== expected) print(`${base} moved: the landing gives the tree ${expected}, and the train was tested with ${trainTree}.`);
  let tip = main;
  for (const [index, { head, tree }] of steps.entries()) {
    const { pull, subject, body } = open.find((member) => member.head === head) ?? { pull: train, subject: "", body: "" };
    const landed = await squashed(depot, pull, subject, body).catch((error: unknown) => {
      const [current, ...later] = steps.slice(index).map((step) => `#${open.find((member) => member.head === step.head)?.number}`);
      if (error instanceof TrainError) throw new TrainError(`Stop: ${error.message} ${[current, ...later].join(", ")} of #${number} did not land. Close #${number} and build a new train.`);
      if (!(error instanceof GitHubError)) throw error;
      throw new TrainError(`${error.message}\nStop: GitHub did not confirm ${current} of #${number}.${later.length > 0 ? ` ${later.join(", ")} did not land.` : ""} Run the same command again, it goes on from here.`);
    });
    print(`#${pull.number} ${landed.commit} tree ${landed.tree} ${now().toISOString()}`);
    if (landed.tree !== tree) throw new TrainError(`Stop: #${pull.number} landed on ${tip} with the tree ${landed.tree}, and ${tree} was expected.`);
    tip = landed.commit;
  }
  const after = await fetched(depot, []);
  const landed = `Every member landed. Run "bun scripts/train.ts close ${number}", it closes the train and deletes its branch.`;
  if (after !== tip || (await treeOf(folder, after)) !== expected) throw new TrainError(`Stop: ${base} is ${after}, and the landing ended on ${tip}.\n${landed}`);
  print(`${base} ${after} has the expected tree ${expected}.`);
  const unclosed = await closed(depot, train);
  const problems = unclosed.length > 0 ? unclosed : await branchLeft(depot, train);
  if (problems.length > 0) throw new TrainError([...problems, landed].join("\n"));
};

const reviewedAgain = async (depot: Depot, train: number, { number, head }: Open): Promise<readonly string[]> => {
  const { get, post, repo, print } = depot;
  try {
    const { state, summary } = await posted(depot, head);
    if (state === "success" && !summary.startsWith(`required is success: Train #${train}:`)) return [];
    const runs = field((await get(`repos/${repo}/actions/workflows/dependency-review.yml/runs?head_sha=${head}&per_page=1`)).body, "workflow_runs");
    const run: unknown = Array.isArray(runs) ? runs[0] : undefined;
    const id = field(run, "id");
    if (typeof id !== "number") throw new GitHubError("GitHub holds no dependency review of it to start again.");
    if (field(run, "status") === "completed") await post(`repos/${repo}/actions/runs/${id}/rerun`, {});
    print(`#${number} gets a new verdict without #${train}. It can stay green until required has run again. Do not merge it before.`);
    return [];
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    return [`#${number} can still be green by #${train}: ${error.message}`];
  }
};

export const close = async (depot: Depot, number: number): Promise<void> => {
  const { repo, base, folder } = depot;
  const train = await readPull(depot, number);
  if (train.base !== base || !isTrain(repo, train.branch, train.repository)) throw new TrainError(`#${number} is no train into ${base}.`);
  const main = await fetched(depot, [train.head]);
  const merges = (await $`git log --first-parent --merges --format=%P ${`${main}..${train.head}`}`.cwd(folder).text()).split("\n").filter(Boolean);
  const held = new Set(merges.flatMap((parents) => parents.split(" ").slice(1)));
  const members = (await openPulls(depot)).filter(({ head }) => held.has(head)).toSorted((a, b) => a.number - b.number);
  const unclosed = await closed(depot, train);
  const problems =
    unclosed.length > 0 ? [...unclosed, ...members.map((member) => `#${member.number} can still be green by #${number}.`)] : [...(await Promise.all(members.map((member) => reviewedAgain(depot, number, member)))).flat(), ...(await branchLeft(depot, train))];
  if (problems.length > 0) throw new TrainError([...problems, "Run the same command again, it goes on from here."].join("\n"));
};

const usage = `Usage:
  bun scripts/train.ts build <PR>@<head> ...
  bun scripts/train.ts land <train PR> <PR>=<subject file>:<body file> ...
  bun scripts/train.ts close <train PR>`;

const run = async (folder: string, [command, ...rest]: readonly string[]): Promise<void> => {
  const [repo, base] = ["ownmcp/ownmcp", "main"];
  const remote = `https://github.com/${repo}`;
  const github = client((await $`gh auth token`.text()).trim());
  const source = { ...github, repo, defaultBranch: base, members: readMembers(folder, remote, base) };
  const depot: Depot = { ...github, repo, base, remote, folder, own: async (head) => (await evaluateOwn(source, head)).verdict, tested: (train) => evaluateHead(source, train), print: console.log, pause: Bun.sleep };
  if (command === "build" && rest.length > 0) {
    const goes = rest.map((go) => /^(\d+)@([0-9a-f]{40})$/u.exec(go));
    if (!goes.every((go) => go !== null)) throw new TrainError(usage);
    await build(depot, goes.map(([, number, head = ""]) => ({ number: Number(number), head })), new Date().toISOString().slice(0, 10));
  } else if (command === "land" && rest.length > 1) {
    const [number, ...named] = rest;
    const files = named.map((text) => /^(\d+)=([^:]+):([^:]+)$/u.exec(text));
    if (!/^\d+$/u.test(number ?? "") || !files.every((file) => file !== null)) throw new TrainError(usage);
    const texts = await Promise.all(files.map(async ([, pull, subject = "", body = ""]) => ({ number: Number(pull), subject: (await Bun.file(subject).text()).trim(), body: (await Bun.file(body).text()).trimEnd() })));
    await land(depot, Number(number), texts);
  } else if (command === "close" && rest.length === 1 && /^\d+$/u.test(rest[0] ?? "")) {
    await close(depot, Number(rest[0]));
  } else throw new TrainError(usage);
};

if (import.meta.main) {
  try {
    await inRepository((folder) => run(folder, Bun.argv.slice(2)));
  } catch (error) {
    if (!(error instanceof TrainError || error instanceof GitHubError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
