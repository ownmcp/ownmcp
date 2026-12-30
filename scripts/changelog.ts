import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { client, field, type Get, GitHubError, isObject, type Post, readEvent, workflowText } from "./github.ts";
import { inRepository, isTrain, type Members, readMembers } from "./train-merges.ts";

export const repository = "ownmcp/ownmcp";
export const fragmentRoot = "changelog.d";
export const maxChars = 90;
export const exemptScopes: readonly string[] = ["deps"];

export const headings = { breaking: "Breaking changes", feat: "Added", fix: "Fixed", perf: "Performance" } as const;
export type FragmentType = keyof typeof headings;
const fragmentTypes = Object.keys(headings) as readonly FragmentType[];

type Package = { readonly label: string; readonly paths: readonly string[]; readonly changelog: string; readonly manifest: string; readonly tagPrefix: string };

export const packages = {
  desktop: {
    label: "the OwnMCP desktop app and its engine",
    paths: ["apps/desktop/", "apps/engine/", "packages/", "package.json", "bun.lock"],
    changelog: "apps/desktop/CHANGELOG.md",
    manifest: "apps/desktop/src-tauri/tauri.conf.json",
    tagPrefix: "v",
  },
} as const satisfies Readonly<Record<string, Package>>;

export type PackageName = keyof typeof packages;
const packageNames = Object.keys(packages) as readonly PackageName[];
const isPackageName = (name: string): name is PackageName => Object.hasOwn(packages, name);

export type Change = { readonly path: string; readonly status: "A" | "M" | "D" };
export type Blob = { readonly mode: string; readonly text: string };
export type Snapshot = ReadonlyMap<string, Blob>;

export type Fragment = { readonly number: number; readonly type: FragmentType; readonly text: string };

export class ChangelogError extends Error {}

const fragmentName = new RegExp(`^([1-9][0-9]*)\\.(${fragmentTypes.join("|")})\\.md$`, "u");
const performanceEntries = new Map([209, 210, 470, 664].map((number) => [`${fragmentRoot}/desktop/${number}.perf.md`, `${fragmentRoot}/desktop/${number}.fix.md`]));
const titleShape = /^([a-z]+)(?:\(([^()\s]+)\))?(!)?: \S/u;
const prLink = /(?<![\w&])#\d+\b|\/pull\/\d/u;
const releaseHeading = /^## \[(\d+)\.(\d+)\.(\d+)\] - \d{4}-\d{2}-\d{2}$/mu;
const linkDefinition = /^\[\d+\.\d+\.\d+\]: /u;
const pullLink = String.raw`\[#\d+\]\(https://github\.com/${repository}/pull/\d+\)`;
const credit = new RegExp(String.raw` \(${pullLink}(?:, ${pullLink})*(?: by @[A-Za-z0-9-]+(?:\[bot\])?)?\)$`, "u");

export const parseFragmentName = (name: string): { readonly number: number; readonly type: FragmentType } | undefined => {
  const match = fragmentName.exec(name);
  return match?.[1] && match[2] ? { number: Number(match[1]), type: match[2] as FragmentType } : undefined;
};

export const requiredType = (title: string): FragmentType | undefined => {
  const match = titleShape.exec(title);
  if (!match) throw new ChangelogError(`The title "${title}" lacks the form <type>(<scope>): <Subject>.`);
  const [, type, scope, breaking] = match;
  if (scope !== undefined && exemptScopes.includes(scope)) return undefined;
  if (breaking) return "breaking";
  return fragmentTypes.find((candidate) => candidate === type && candidate !== "breaking");
};

export const changedPackages = (files: readonly Change[]): readonly PackageName[] =>
  packageNames.filter((name) => files.some((file) => packages[name].paths.some((prefix) => file.path.startsWith(prefix))));

export const fragmentError = (file: string, text: string): string | undefined => {
  if (!text.endsWith("\n") || text.slice(0, -1).includes("\n") || text.includes("\r")) return `${file}: write one line that ends in a newline.`;
  const line = text.trim();
  if (!line) return `${file}: write one sentence that says what changes for a user.`;
  const length = [...line].length;
  if (length > maxChars) return `${file}: ${length} characters, and the limit is ${maxChars}. Put the details in the PR description.`;
  if (prLink.test(line.replace(/`[^`]*`/gu, ""))) return `${file}: leave out the PR link. The version bump adds it.`;
  return undefined;
};

const fragmentPathError = (file: string, blob: Blob | undefined): string | undefined => {
  const [, directory, name, extra] = file.split("/");
  const form = `${fragmentRoot}/<package>/<PR number>.<${fragmentTypes.join("|")}>.md with a package of ${packageNames.join(", ")}`;
  if (directory === undefined || name === undefined || extra !== undefined || !isPackageName(directory) || !parseFragmentName(name)) {
    return `${file}: name the fragment ${form}.`;
  }
  if (blob?.mode !== "100644") return `${file}: make the fragment a regular file.`;
  return fragmentError(file, blob.text);
};

const fragmentPackage = (file: string): PackageName | undefined => {
  const [root, name] = file.split("/");
  return root === fragmentRoot && name !== undefined && isPackageName(name) ? name : undefined;
};

export const check = ({ number, title, files, head, bumped = new Set(), members = new Set() }: { readonly number: number; readonly title: string; readonly files: readonly Change[]; readonly head: Snapshot; readonly bumped?: ReadonlySet<PackageName>; readonly members?: ReadonlySet<number> }): readonly string[] => {
  const errors: string[] = [];
  const surviving = files.filter((file) => file.status !== "D");
  for (const file of surviving) {
    if (file.path === fragmentRoot) errors.push(`${fragmentRoot} must stay a directory.`);
    if (!file.path.startsWith(`${fragmentRoot}/`)) continue;
    const error = fragmentPathError(file.path, head.get(file.path));
    const added = parseFragmentName(path.posix.basename(file.path));
    if (error) errors.push(error);
    else if (file.status === "A" && added?.number !== number && !members.has(added?.number ?? 0)) errors.push(`${file.path}: name the fragment for this pull request, ${number}.`);
  }
  for (const file of files) {
    const name = fragmentPackage(file.path);
    if (file.status === "D" && name !== undefined && !bumped.has(name)) errors.push(`${file.path}: keep the fragment until the version bump of ${name} folds it.`);
  }
  for (const name of packageNames) {
    const own = surviving.filter((file) => file.path.startsWith(`${fragmentRoot}/${name}/${number}.`));
    if (own.length > 1) errors.push(`This pull request adds ${own.length} fragments to ${fragmentRoot}/${name}. Keep one.`);
  }
  const type = requiredType(title);
  if (!type) return errors;
  for (const name of changedPackages(files)) {
    const expected = `${fragmentRoot}/${name}/${number}.${type}.md`;
    if (!files.some((file) => file.path === expected && file.status === "A")) {
      errors.push(`This ${type} pull request changes ${name}, so it adds ${expected} with one line of at most ${maxChars} characters.`);
    }
  }
  return errors;
};

const entry = /^- \S/u;
const listMarker = /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/u;

export const entryErrors = (file: string, changelog: string): readonly string[] =>
  changelog.split("\n").flatMap((row, index, rows) => {
    const at = `${file}:${index + 1}`;
    if (listMarker.test(row) && !entry.test(row)) return [`${at}: start the entry with "- " at the start of the line.`];
    if (/^\s+\S/u.test(row)) return [`${at}: write the entry on one line.`];
    if (entry.test(rows[index - 1] ?? "") && row.trim() !== "" && !/^(?:- |#{1,6} )/u.test(row)) return [`${at}: write the entry on one line.`];
    if (!entry.test(row)) return [];
    const length = [...row.slice(2).trim().replace(credit, "")].length;
    return length > maxChars ? [`${at}: the entry has ${length} characters, and the limit is ${maxChars}.`] : [];
  });

const versionParts = (version: string) => version.split(".").map(Number);
const isNewer = (candidate: string, previous: string) => {
  const [next, last] = [versionParts(candidate), versionParts(previous)];
  const index = next.findIndex((part, at) => part !== last[at]);
  return index >= 0 && (next[index] ?? 0) > (last[index] ?? 0);
};

export const fold = ({ name, changelog, fragments, version, date, authors }: { readonly name: PackageName; readonly changelog: string; readonly fragments: readonly Fragment[]; readonly version: string; readonly date: string; readonly authors: ReadonlyMap<number, string> }): string => {
  const { changelog: file, tagPrefix } = packages[name];
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new ChangelogError(`${version} is not a version x.y.z.`);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new ChangelogError(`${date} is not a date YYYY-MM-DD.`);
  if (fragments.length === 0) throw new ChangelogError(`${fragmentRoot}/${name} holds no fragment, so ${version} has no entry.`);
  const numbers = fragments.map(({ number }) => number);
  const repeated = numbers.find((number, index) => numbers.indexOf(number) !== index);
  if (repeated !== undefined) throw new ChangelogError(`${fragmentRoot}/${name} holds more than one fragment of pull request ${repeated}.`);
  if (changelog.includes(`## [${version}]`)) throw new ChangelogError(`${file} already holds ## [${version}].`);
  const latest = releaseHeading.exec(changelog);
  const previous = latest?.slice(1, 4).join(".");
  if (previous !== undefined && !isNewer(version, previous)) throw new ChangelogError(`${version} is not newer than ${previous}, the latest section of ${file}.`);

  const section = [`## [${version}] - ${date}`, ""];
  for (const type of fragmentTypes) {
    const entries = fragments.filter((fragment) => fragment.type === type).toSorted((a, b) => a.number - b.number);
    if (entries.length === 0) continue;
    section.push(`### ${headings[type]}`, "");
    for (const { number, text } of entries) {
      const author = authors.get(number);
      if (!author) throw new ChangelogError(`No author is known for pull request ${number}.`);
      section.push(`- ${text.trim()} ([#${number}](https://github.com/${repository}/pull/${number}) by @${author})`);
    }
    section.push("");
  }
  const tag = `${tagPrefix}${version}`;
  const link = `[${version}]: https://github.com/${repository}/${previous === undefined ? `releases/tag/${tag}` : `compare/${tagPrefix}${previous}...${tag}`}`;

  const rows = changelog.replace(/\n+$/u, "").split("\n");
  const firstLink = rows.findIndex((row) => linkDefinition.test(row));
  if (firstLink >= 0) rows.splice(firstLink, 0, link);
  else rows.push("", link);
  const firstSection = rows.findIndex((row) => row.startsWith("## ["));
  const at = firstSection >= 0 ? firstSection : rows.findIndex((row) => linkDefinition.test(row));
  rows.splice(at, 0, ...section);
  return `${rows.join("\n").replace(/\n{3,}/gu, "\n\n")}\n`;
};

type Group = { readonly heading: string; readonly rows: string[] };

const sectionGroups = (file: string, changelog: string, version: string): readonly Group[] => {
  const rows = changelog.split("\n");
  const heading = `## [${version}]`;
  const starts = rows.flatMap((row, index) => (row.startsWith(heading) ? [index] : []));
  if (starts.length === 0) throw new ChangelogError(`${file} holds no section ${heading}. Fold the fragments in the version bump.`);
  if (starts.length > 1) throw new ChangelogError(`${file} holds more than one section ${heading}.`);
  const start = starts[0] ?? 0;
  if (!new RegExp(`^## \\[${version.replaceAll(".", "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}$`, "u").test(rows[start] ?? "")) {
    throw new ChangelogError(`${file}: the heading of ${version} lacks the form ${heading} - YYYY-MM-DD.`);
  }
  const end = rows.findIndex((row, index) => index > start && (row.startsWith("## ") || linkDefinition.test(row)));
  const body = rows.slice(start + 1, end < 0 ? rows.length : end);
  if (!body.some((row) => /^[-*]\s+\S/u.test(row))) throw new ChangelogError(`${file}: the section ${heading} lists no entry.`);

  const groups: Group[] = [];
  for (const row of body) {
    const group = groups.at(-1);
    if (row.startsWith("### ")) groups.push({ heading: row, rows: [] });
    else if (group) group.rows.push(row);
    else if (row.trim()) throw new ChangelogError(`${file}: put "${row}" of ${version} under a ### heading.`);
  }
  return groups;
};

export const releaseNotes = (file: string, changelog: string, version: string): string => {
  const groups = sectionGroups(file, changelog, version);
  const trim = (lines: readonly string[]) => lines.join("\n").trim();
  return `${groups
    .map(({ heading: title, rows: lines }) => {
      if (title !== `### ${headings.fix}` || groups.length === 1) return `${title}\n\n${trim(lines)}`;
      const count = lines.filter((row) => /^[-*]\s+\S/u.test(row)).length;
      return `<details>\n<summary><b>${headings.fix} (${count})</b></summary>\n\n${trim(lines)}\n\n</details>`;
    })
    .join("\n\n")}\n`;
};

const run = (command: string, args: readonly string[], cwd: string) => execFileSync(command, args, { cwd, encoding: "utf8", maxBuffer: 1 << 26 });

const manifestVersion = (file: string, text: string | undefined): string | undefined => {
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ChangelogError(`${file} holds no valid JSON.`);
  }
  const version = field(value, "version");
  return typeof version === "string" ? version : undefined;
};

export const foldErrors = ({ name, version, inventory, pending, changelog }: { readonly name: PackageName; readonly version: string; readonly inventory: readonly Fragment[]; readonly pending: readonly string[]; readonly changelog: string }): readonly string[] => {
  const file = packages[name].changelog;
  const errors = pending.length ? [`This bump of ${name} to ${version} leaves ${pending.join(", ")} in ${fragmentRoot}/${name}. Fold them with bun scripts/changelog.ts fold ${name} ${version}.`] : [];
  let groups: readonly Group[];
  try {
    groups = sectionGroups(file, changelog, version);
  } catch (error) {
    if (!(error instanceof ChangelogError)) throw error;
    return [...errors, error.message];
  }
  const unmatched = new Set(inventory);
  for (const { heading, rows } of groups) {
    for (const row of rows.filter((line) => line.startsWith("- "))) {
      const match = [...unmatched].find(({ number, type, text }) => {
        const lead = `- ${text.trim()} ([#${number}](https://github.com/${repository}/pull/${number}) by @`;
        return heading === `### ${headings[type]}` && row.startsWith(lead) && /^[A-Za-z0-9-]+(?:\[bot\])?\)$/u.test(row.slice(lead.length));
      });
      if (match) unmatched.delete(match);
      else errors.push(`${file}: the entry "${row}" of ${version} matches no fragment that this bump folds.`);
    }
  }
  for (const { number, type } of unmatched) errors.push(`${file}: the section ${version} lacks the entry of pull request ${number} under ${headings[type]}.`);
  return errors;
};

export const isRelevant = (file: string): boolean =>
  file === fragmentRoot || file.startsWith(`${fragmentRoot}/`) || packageNames.some((name) => packages[name].manifest === file || packages[name].changelog === file);

const fragmentFiles = (snapshot: Snapshot, name: PackageName): readonly string[] => [...snapshot.keys()].filter((file) => file.startsWith(`${fragmentRoot}/${name}/`));

const inventoryOf = (snapshot: Snapshot, name: PackageName): readonly Fragment[] =>
  fragmentFiles(snapshot, name).flatMap((file) => {
    const parsed = parseFragmentName(path.posix.basename(file));
    const blob = snapshot.get(file);
    return parsed && blob ? [{ ...parsed, text: blob.text }] : [];
  });

const bumps = (base: Snapshot, after: Snapshot): ReadonlyMap<PackageName, string> =>
  new Map(
    packageNames.flatMap((name) => {
      const { manifest, changelog } = packages[name];
      const version = manifestVersion(manifest, after.get(manifest)?.text);
      if (version === undefined) return [];
      const section = `## [${version}] - `;
      const bumped = manifestVersion(manifest, base.get(manifest)?.text) !== version;
      const folded = !(base.get(changelog)?.text ?? "").includes(section) && (after.get(changelog)?.text ?? "").includes(section);
      return bumped || folded ? [[name, version] as const] : [];
    }),
  );

export type Pull = { readonly number: number; readonly title: string; readonly files: readonly Change[]; readonly base: Snapshot; readonly after: Snapshot; readonly members?: ReadonlySet<number> };

export const evaluate = ({ number, title, files, base, after, members = new Set() }: Pull): { readonly errors: readonly string[]; readonly needed: readonly string[] } => {
  const bumped = bumps(base, after);
  const renamed = [...performanceEntries].filter(([from, to]) => {
    const [old, now] = [base.get(from), after.get(to)];
    return old !== undefined && now !== undefined && !after.has(from) && !base.has(to) && old.mode === now.mode && old.text === now.text;
  });
  const exempt = new Set(renamed.flat());
  const errors = [
    ...check({ number, title, files: files.filter((file) => !exempt.has(file.path)), head: after, bumped: new Set(bumped.keys()), members }),
    ...[...bumped].flatMap(([name, version]) =>
      foldErrors({ name, version, inventory: inventoryOf(base, name), pending: fragmentFiles(after, name).map((file) => path.posix.basename(file)), changelog: after.get(packages[name].changelog)?.text ?? "" }),
    ),
    ...packageNames.flatMap((name) => {
      const file = packages[name].changelog;
      const blob = after.get(file);
      return blob ? entryErrors(file, blob.text) : [];
    }),
  ];
  const type = requiredType(title);
  return { errors, needed: type ? changedPackages(files).map((name) => `${fragmentRoot}/${name}/${number}.${type}.md`) : [] };
};

type Entry = { readonly mode: string; readonly sha: string };
type Tree = ReadonlyMap<string, Entry>;

export const treeChanges = (before: Tree, after: Tree): readonly Change[] =>
  [...new Set([...before.keys(), ...after.keys()])].toSorted().flatMap((file): Change[] => {
    const old = before.get(file);
    const now = after.get(file);
    if (old === undefined) return [{ path: file, status: "A" }];
    if (now === undefined) return [{ path: file, status: "D" }];
    return old.mode === now.mode && old.sha === now.sha ? [] : [{ path: file, status: "M" }];
  });

export const maxRelevantChanges = 50;

const treeOf = async (get: Get, repo: string, sha: string): Promise<Tree> => {
  const { body } = await get(`repos/${repo}/git/trees/${sha}?recursive=1`);
  const tree = field(body, "tree");
  if (field(body, "truncated") !== false || !Array.isArray(tree)) throw new ChangelogError(`GitHub returned no complete tree for ${sha}.`);
  return new Map(
    tree.flatMap((item) => {
      const file = field(item, "path");
      const mode = field(item, "mode");
      const blob = field(item, "sha");
      return typeof file === "string" && typeof mode === "string" && typeof blob === "string" && field(item, "type") !== "tree" ? [[file, { mode, sha: blob }] as const] : [];
    }),
  );
};

const hasText = (file: string, mode: string): boolean => isRelevant(file) && (mode === "100644" || mode === "100755");

const textOf = async (get: Get, repo: string, sha: string): Promise<string> => {
  const content = field((await get(`repos/${repo}/git/blobs/${sha}`)).body, "content");
  if (typeof content !== "string") throw new ChangelogError(`GitHub returned no content for the blob ${sha}.`);
  return Buffer.from(content, "base64").toString("utf8");
};

export const textsPerRequest = 100;

const textsOf = async ({ get, post, repo, trees }: { readonly get: Get; readonly post: Post; readonly repo: string; readonly trees: readonly Tree[] }): Promise<ReadonlyMap<string, string>> => {
  const wanted = [...new Set(trees.flatMap((tree) => [...tree].flatMap(([file, { mode, sha }]) => (hasText(file, mode) ? [sha] : []))))];
  const [owner, name] = repo.split("/");
  const texts = new Map<string, string>();
  for (let start = 0; start < wanted.length; start += textsPerRequest) {
    const asked = wanted.slice(start, start + textsPerRequest).map((sha, index) => [`b${index}`, sha] as const);
    const query = `query($owner: String!, $name: String!, ${asked.map(([key]) => `$${key}: GitObjectID!`).join(", ")}) { repository(owner: $owner, name: $name) { ${asked.map(([key]) => `${key}: object(oid: $${key}) { ... on Blob { text isTruncated } }`).join(" ")} } }`;
    const answer = field(field(await post("graphql", { query, variables: { owner, name, ...Object.fromEntries(asked) } }), "data"), "repository");
    if (!isObject(answer)) throw new ChangelogError("GitHub returned no texts for the fragments, manifests and changelogs.");
    for (const [key, sha] of asked) {
      const text = field(answer[key], "text");
      const isWhole = typeof text === "string" && field(answer[key], "isTruncated") === false;
      texts.set(sha, isWhole ? text : await textOf(get, repo, sha));
    }
  }
  return texts;
};

const snapshotOf = (tree: Tree, texts: ReadonlyMap<string, string>): Snapshot =>
  new Map([...tree].flatMap(([file, { mode, sha }]) => (isRelevant(file) ? [[file, { mode, text: hasText(file, mode) ? (texts.get(sha) ?? "") : "" }] as const] : [])));

export type Wait = (milliseconds: number) => Promise<unknown>;
export const mergeReads = 10;

const shaOf = (value: unknown): unknown => field(value, "sha");

const testMerge = async ({ get, repo, number, head, wait }: { readonly get: Get; readonly repo: string; readonly number: number; readonly head: string; readonly wait: Wait }) => {
  for (let read = 1; ; read++) {
    const pull = (await get(`repos/${repo}/pulls/${number}`)).body;
    const title = field(pull, "title");
    const current = shaOf(field(pull, "head"));
    const target = field(field(pull, "base"), "ref");
    const mergeable = field(pull, "mergeable");
    const merge = field(pull, "merge_commit_sha");
    if (typeof title !== "string" || typeof current !== "string") throw new ChangelogError(`GitHub returned no title and head for pull request ${number}.`);
    if (current !== head) throw new ChangelogError(`Pull request ${number} moved from ${head} to ${current}. The run for ${current} checks it.`);
    if (target !== "main") throw new ChangelogError(`Pull request ${number} targets ${String(target)}. The check covers pull requests to main.`);
    if (field(pull, "state") !== "open") throw new ChangelogError(`Pull request ${number} is not open.`);
    if (mergeable === false) throw new ChangelogError(`Pull request ${number} conflicts with main. Merge main into it.`);
    if (mergeable === true && typeof merge === "string") {
      const parents = field((await get(`repos/${repo}/git/commits/${merge}`)).body, "parents");
      const [main, candidate, ...rest] = Array.isArray(parents) ? parents.map(shaOf) : [];
      if (typeof main === "string" && candidate === head && rest.length === 0) return { title, main, merge };
    }
    if (read === mergeReads) throw new ChangelogError(`GitHub holds no test merge of ${head} after ${mergeReads} reads. Rerun the check.`);
    await wait(3000);
  }
};

export const loadPull = async ({ get, post, repo, number, head, wait = Bun.sleep }: { readonly get: Get; readonly post: Post; readonly repo: string; readonly number: number; readonly head: string; readonly wait?: Wait }): Promise<Pull & { readonly main: string; readonly merge: string }> => {
  const { title, main, merge } = await testMerge({ get, repo, number, head, wait });
  const before = await treeOf(get, repo, main);
  const after = await treeOf(get, repo, merge);
  const files = treeChanges(before, after);
  const changed = files.filter(({ path: file, status }) => status !== "D" && isRelevant(file)).length;
  if (changed > maxRelevantChanges) throw new ChangelogError(`This pull request changes ${changed} fragments, manifests or changelogs, and the limit is ${maxRelevantChanges}.`);
  const texts = await textsOf({ get, post, repo, trees: [before, after] });
  return { number, title, files, base: snapshotOf(before, texts), after: snapshotOf(after, texts), main, merge };
};

export const membersOnTrain = async ({ get, repo, pull, files, members }: { readonly get: Get; readonly repo: string; readonly pull: unknown; readonly files: readonly Change[]; readonly members: Members }): Promise<ReadonlySet<number>> => {
  const from = field(pull, "head");
  const train = shaOf(from);
  if (typeof train !== "string" || !isTrain(repo, field(from, "ref"), field(field(from, "repo"), "full_name"))) return new Set();
  const held: readonly unknown[] = (await members(train)) ?? [];
  const added = files.flatMap(({ path: file, status }) => (status === "A" && file.startsWith(`${fragmentRoot}/`) ? (parseFragmentName(path.posix.basename(file))?.number ?? []) : []));
  const heads = await Promise.all([...new Set(added)].map(async (number) => ({ number, head: shaOf(field((await get(`repos/${repo}/pulls/${number}`)).body, "head")) })));
  return new Set(heads.filter(({ head }) => held.includes(head)).map(({ number }) => number));
};

const checkCommand = async () => {
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: root = "https://api.github.com", GITHUB_SERVER_URL: server = "https://github.com" } = process.env;
  if (!token || !repo) throw new ChangelogError("Set GH_TOKEN and GITHUB_REPOSITORY, as a pull_request_target run does.");
  const pull = field(readEvent(), "pull_request");
  const number = field(pull, "number");
  const head = shaOf(field(pull, "head"));
  if (typeof number !== "number" || typeof head !== "string") throw new ChangelogError("The event holds no pull request number and head.");
  const { get, post } = client(token, root);
  const loaded = await loadPull({ get, post, repo, number, head });
  const members = await inRepository((folder) => membersOnTrain({ get, repo, pull, files: loaded.files, members: readMembers(folder, `${server}/${repo}`, "main") }));
  const { errors, needed } = evaluate({ ...loaded, members });
  for (const error of errors) console.error(`::error::${workflowText(error)}`);
  if (errors.length) process.exit(1);
  console.log(`changelog ok on the test merge ${loaded.merge} of ${head} into ${loaded.main}: ${needed.length ? needed.join(", ") : "no fragment needed"}`);
};

const pendingFragments = (root: string, name: PackageName) => {
  const directory = path.join(root, fragmentRoot, name);
  return existsSync(directory) ? readdirSync(directory) : [];
};

const readFragments = (root: string, name: PackageName): readonly Fragment[] =>
  pendingFragments(root, name).map((file) => {
    const text = readFileSync(path.join(root, fragmentRoot, name, file), "utf8");
    const parsed = parseFragmentName(file);
    const error = parsed ? fragmentError(`${fragmentRoot}/${name}/${file}`, text) : `${fragmentRoot}/${name}/${file}: not a fragment name.`;
    if (error || !parsed) throw new ChangelogError(error);
    return { ...parsed, text };
  });

const usage = "usage: bun scripts/changelog.ts check | fold <package> <version> [--dry-run] [--date YYYY-MM-DD] | notes <package> <version>";

const packageArgument = (value: string | undefined): PackageName => {
  if (value === undefined || !isPackageName(value)) throw new ChangelogError(`${usage}\nPackages: ${packageNames.join(", ")}.`);
  return value;
};

const foldCommand = (root: string, args: readonly string[]) => {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: { "dry-run": { type: "boolean" }, date: { type: "string" } } });
  const [rawName, version] = positionals;
  const name = packageArgument(rawName);
  if (version === undefined || positionals.length !== 2) throw new ChangelogError(usage);
  const { changelog: file, manifest } = packages[name];
  const current = manifestVersion(manifest, readFileSync(path.join(root, manifest), "utf8"));
  const dryRun = values["dry-run"] ?? false;
  if (!dryRun && current !== version) throw new ChangelogError(`${manifest} holds version ${current}. Bump it to ${version} first, or pass --dry-run.`);
  const fragments = readFragments(root, name);
  const authors = new Map(fragments.map(({ number }) => [number, run("gh", ["api", `repos/${repository}/pulls/${number}`, "--jq", ".user.login"], root).trim()]));
  const folded = fold({ name, changelog: readFileSync(path.join(root, file), "utf8"), fragments, version, date: values.date ?? new Date().toLocaleDateString("sv"), authors });
  if (dryRun) return process.stdout.write(folded);
  writeFileSync(path.join(root, file), folded);
  for (const fragment of pendingFragments(root, name)) rmSync(path.join(root, fragmentRoot, name, fragment));
  console.log(`folded ${fragments.length} fragments into ${file} ${version}`);
};

const notesCommand = (root: string, args: readonly string[]) => {
  const [rawName, version, extra] = args;
  const name = packageArgument(rawName);
  if (version === undefined || extra !== undefined) throw new ChangelogError(usage);
  const file = packages[name].changelog;
  process.stdout.write(releaseNotes(file, readFileSync(path.join(root, file), "utf8"), version));
};

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const root = process.cwd();
  try {
    if (command === "check") await checkCommand();
    else if (command === "fold") foldCommand(root, args);
    else if (command === "notes") notesCommand(root, args);
    else throw new ChangelogError(usage);
  } catch (error) {
    if (!(error instanceof ChangelogError || error instanceof GitHubError)) throw error;
    console.error(command === "check" ? workflowText(error.message) : error.message);
    process.exit(1);
  }
}
