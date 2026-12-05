import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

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

export type ChangedFile =
  | { readonly path: string; readonly status: "D" }
  | { readonly path: string; readonly status: "A" | "M" | "T"; readonly mode: string; readonly text: string };

export type Fragment = { readonly number: number; readonly type: FragmentType; readonly text: string };

export class ChangelogError extends Error {}

const fragmentName = new RegExp(`^([1-9][0-9]*)\\.(${fragmentTypes.join("|")})\\.md$`, "u");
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

export const changedPackages = (files: readonly ChangedFile[]): readonly PackageName[] =>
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

const fragmentPathError = (file: Exclude<ChangedFile, { status: "D" }>): string | undefined => {
  const [, directory, name, extra] = file.path.split("/");
  const form = `${fragmentRoot}/<package>/<PR number>.<${fragmentTypes.join("|")}>.md with a package of ${packageNames.join(", ")}`;
  if (directory === undefined || name === undefined || extra !== undefined || !isPackageName(directory) || !parseFragmentName(name)) {
    return `${file.path}: name the fragment ${form}.`;
  }
  if (file.mode !== "100644") return `${file.path}: make the fragment a regular file.`;
  return fragmentError(file.path, file.text);
};

const fragmentPackage = (file: string): PackageName | undefined => {
  const [root, name] = file.split("/");
  return root === fragmentRoot && name !== undefined && isPackageName(name) ? name : undefined;
};

export const check = ({ number, title, files, bumped = new Set() }: { readonly number: number; readonly title: string; readonly files: readonly ChangedFile[]; readonly bumped?: ReadonlySet<PackageName> }): readonly string[] => {
  const errors: string[] = [];
  const surviving = files.filter((file): file is Exclude<ChangedFile, { status: "D" }> => file.status !== "D");
  for (const file of surviving) {
    if (file.path === fragmentRoot) errors.push(`${fragmentRoot} must stay a directory.`);
    if (!file.path.startsWith(`${fragmentRoot}/`)) continue;
    const error = fragmentPathError(file);
    const added = parseFragmentName(path.posix.basename(file.path));
    if (error) errors.push(error);
    else if (file.status === "A" && added?.number !== number) errors.push(`${file.path}: name the fragment for this pull request, ${number}.`);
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

export const changedFiles = (cwd: string, base: string, head: string): readonly ChangedFile[] => {
  const fields = run("git", ["diff", "--name-status", "-z", "--no-renames", base, head], cwd).split("\0").filter(Boolean);
  const files: ChangedFile[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index]?.[0];
    const file = fields[index + 1] ?? "";
    if (status === "D") {
      files.push({ path: file, status });
      continue;
    }
    if (status !== "A" && status !== "M" && status !== "T") throw new ChangelogError(`git reports the status ${status} for ${file}.`);
    if (!file.startsWith(`${fragmentRoot}/`)) {
      files.push({ path: file, status, mode: "", text: "" });
      continue;
    }
    const mode = run("git", ["ls-tree", head, "--", file], cwd).split(" ")[0] ?? "";
    files.push({ path: file, status, mode, text: mode === "100644" ? run("git", ["show", `${head}:${file}`], cwd) : "" });
  }
  return files;
};

const manifestVersion = (text: string): string | undefined => {
  const value: unknown = JSON.parse(text);
  return typeof value === "object" && value !== null && "version" in value && typeof value.version === "string" ? value.version : undefined;
};

const pendingFragments = (root: string, name: PackageName) => {
  const directory = path.join(root, fragmentRoot, name);
  return existsSync(directory) ? readdirSync(directory) : [];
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

const baseInventory = (root: string, base: string, name: PackageName): readonly Fragment[] =>
  run("git", ["ls-tree", "--name-only", base, "--", `${fragmentRoot}/${name}/`], root)
    .split("\n")
    .filter(Boolean)
    .flatMap((file) => {
      const parsed = parseFragmentName(path.posix.basename(file));
      return parsed ? [{ ...parsed, text: run("git", ["show", `${base}:${file}`], root) }] : [];
    });

const showAt = (root: string, revision: string, file: string) => {
  try {
    return run("git", ["show", `${revision}:${file}`], root);
  } catch {
    return "";
  }
};

const bumps = (root: string, base: string): ReadonlyMap<PackageName, string> =>
  new Map(
    packageNames.flatMap((name) => {
      const { manifest, changelog } = packages[name];
      const after = manifestVersion(showAt(root, "HEAD", manifest) || "{}");
      if (after === undefined) return [];
      const section = `## [${after}] - `;
      const bumped = manifestVersion(showAt(root, base, manifest) || "{}") !== after;
      const folded = !showAt(root, base, changelog).includes(section) && showAt(root, "HEAD", changelog).includes(section);
      return bumped || folded ? [[name, after] as const] : [];
    }),
  );

const readEvent = () => {
  const file = process.env.GITHUB_EVENT_PATH;
  if (!file) throw new ChangelogError("GITHUB_EVENT_PATH names no pull request event.");
  const event: unknown = JSON.parse(readFileSync(file, "utf8"));
  const pull = typeof event === "object" && event !== null && "pull_request" in event ? event.pull_request : undefined;
  if (typeof pull !== "object" || pull === null || !("number" in pull) || !("title" in pull) || !("base" in pull)) throw new ChangelogError("The event holds no pull request.");
  const base = typeof pull.base === "object" && pull.base !== null && "sha" in pull.base ? pull.base.sha : undefined;
  if (typeof pull.number !== "number" || typeof pull.title !== "string" || typeof base !== "string") throw new ChangelogError("The event holds no pull request number, title and base.");
  return { number: pull.number, title: pull.title, base };
};

const checkCommand = (root: string) => {
  const { number, title, base } = readEvent();
  const files = changedFiles(root, base, "HEAD");
  const bumped = bumps(root, base);
  const changelogs = packageNames.map((name) => packages[name].changelog).filter((file) => existsSync(path.join(root, file)));
  const readChangelog = (file: string) => (existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), "utf8") : "");
  const errors = [
    ...check({ number, title, files, bumped: new Set(bumped.keys()) }),
    ...[...bumped].flatMap(([name, version]) =>
      foldErrors({ name, version, inventory: baseInventory(root, base, name), pending: pendingFragments(root, name), changelog: readChangelog(packages[name].changelog) }),
    ),
    ...changelogs.flatMap((file) => entryErrors(file, readFileSync(path.join(root, file), "utf8"))),
  ];
  for (const error of errors) console.error(`::error::${error}`);
  if (errors.length) process.exit(1);
  const type = requiredType(title);
  const needed = type ? changedPackages(files).map((name) => `${fragmentRoot}/${name}/${number}.${type}.md`) : [];
  console.log(`changelog ok: ${needed.length ? needed.join(", ") : "no fragment needed"}`);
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
  const current = manifestVersion(readFileSync(path.join(root, manifest), "utf8"));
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
    if (command === "check") checkCommand(root);
    else if (command === "fold") foldCommand(root, args);
    else if (command === "notes") notesCommand(root, args);
    else throw new ChangelogError(usage);
  } catch (error) {
    if (!(error instanceof ChangelogError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
