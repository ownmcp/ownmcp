import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { $ } from "bun";
import { type Blob, type Change, check, entryErrors, evaluate, loadPull, membersOnTrain, mergeReads, newestClearance, type Snapshot } from "./changelog.ts";
import { field, type Get, type Post } from "./github.ts";

const root = path.join(import.meta.dir, "..");

type Item = Change & { readonly blob?: Blob };
const fragment = (file: string, text: string, mode = "100644"): Item => ({ path: file, status: "A", blob: { mode, text } });
const source = (file: string): Item => ({ path: file, status: "M" });
const sentence = (length: number) => `${"a".repeat(length - 1)}.`;
const checkWith = ({ files, ...rest }: { readonly number: number; readonly title: string; readonly files: readonly Item[]; readonly bumped?: ReadonlySet<"desktop">; readonly members?: ReadonlySet<number> }) =>
  check({ ...rest, files, head: new Map(files.flatMap((file) => (file.blob ? [[file.path, file.blob] as const] : []))) });

describe("the changelog check", () => {
  test("passes a fix that changes the engine and adds its desktop fragment", () => {
    expect(checkWith({ number: 60, title: "fix(engine): Keep the lock", files: [source("apps/engine/src/main.ts"), fragment("changelog.d/desktop/60.fix.md", "The engine keeps its lock.\n")] })).toEqual([]);
  });

  test("fails a feat that changes a package without its fragment", () => {
    expect(checkWith({ number: 61, title: "feat(core): Add a dispatcher", files: [source("packages/core/dispatcher.ts")] })).toEqual([
      "This feat pull request changes desktop, so it adds changelog.d/desktop/61.feat.md with one line of at most 90 characters.",
    ]);
  });

  test("asks a breaking title for a breaking fragment", () => {
    expect(checkWith({ number: 62, title: "feat(desktop)!: Drop the old pipe", files: [source("apps/desktop/src/main.ts"), fragment("changelog.d/desktop/62.feat.md", "The old pipe is gone.\n")] })).toEqual([
      "This breaking pull request changes desktop, so it adds changelog.d/desktop/62.breaking.md with one line of at most 90 characters.",
    ]);
  });

  test("fails a fix that edits the assembled changelog alone", () => {
    expect(checkWith({ number: 63, title: "fix(desktop): Correct a release entry", files: [source("apps/desktop/CHANGELOG.md")] })).toHaveLength(1);
  });

  test.each([
    ["docs(readme): Name the clients", "apps/desktop/README.md"],
    ["test(engine): Check the boundary", "apps/engine/src/main.test.ts"],
    ["chore(deps): Move Effect to 4.2.0", "packages/core/package.json"],
    ["fix(deps): Update effect", "apps/engine/package.json"],
    ["ci(release): Sign the bundle", ".github/workflows/release.yml"],
    ["fix(ci): Retry the download", "scripts/check-boundaries.ts"],
  ])("needs no fragment for %s", (title, file) => {
    expect(checkWith({ number: 64, title, files: [source(file)] })).toEqual([]);
  });

  test("still checks a fragment that a pull request without a required type adds", () => {
    expect(checkWith({ number: 65, title: "chore(deps): Move Effect to 4.2.0", files: [fragment("changelog.d/desktop/65.fix.md", `${sentence(91)}\n`)] })).toEqual([
      "changelog.d/desktop/65.fix.md: 91 characters, and the limit is 90. Put the details in the PR description.",
    ]);
  });

  test("passes 90 characters and fails 91", () => {
    const files = (length: number) => [source("packages/front/server.ts"), fragment("changelog.d/desktop/66.fix.md", `${sentence(length)}\n`)];
    expect(checkWith({ number: 66, title: "fix(front): Close the stream", files: files(90) })).toEqual([]);
    expect(checkWith({ number: 66, title: "fix(front): Close the stream", files: files(91) })).toHaveLength(1);
  });

  test("counts characters, not bytes", () => {
    expect(checkWith({ number: 67, title: "fix(front): Close the stream", files: [source("packages/front/server.ts"), fragment("changelog.d/desktop/67.fix.md", `${"ä".repeat(89)}.\n`)] })).toEqual([]);
  });

  const own = fragment("changelog.d/desktop/67.fix.md", "The engine keeps its lock.\n");
  test.each([
    ["changelog.d/67.fix.md", "The engine keeps its lock.\n", "100644", "name the fragment"],
    ["changelog.d/engine/67.fix.md", "The engine keeps its lock.\n", "100644", "name the fragment"],
    ["changelog.d/desktop/67.fixed.md", "The engine keeps its lock.\n", "100644", "name the fragment"],
    ["changelog.d/desktop/67.fix.1.md", "The engine keeps its lock.\n", "100644", "name the fragment"],
    ["changelog.d/desktop/67.fix.md", "The engine keeps its lock.", "100644", "one line that ends in a newline"],
    ["changelog.d/desktop/67.fix.md", "The engine keeps\nits lock.\n", "100644", "one line that ends in a newline"],
    ["changelog.d/desktop/67.fix.md", "  \n", "100644", "write one sentence"],
    ["changelog.d/desktop/67.fix.md", "The engine keeps its lock (#67).\n", "100644", "leave out the PR link"],
    ["changelog.d/desktop/67.fix.md", "", "120000", "regular file"],
  ])("refuses %s with %j in mode %s", (file, text, mode, message) => {
    const files = [source("apps/engine/src/main.ts"), ...(file === own.path ? [] : [own]), fragment(file, text, mode)];
    expect(checkWith({ number: 67, title: "fix(engine): Keep the lock", files }).join("\n")).toContain(message);
  });

  test("does not take an edit of a fragment on main as the fragment of this pull request", () => {
    const edited: Item = { path: "changelog.d/desktop/68.fix.md", status: "M", blob: { mode: "100644", text: "The engine keeps its lock.\n" } };
    expect(checkWith({ number: 68, title: "fix(engine): Keep the lock", files: [source("apps/engine/src/main.ts"), edited] })).toHaveLength(1);
  });

  test("refuses an added fragment that names another pull request", () => {
    expect(checkWith({ number: 80, title: "fix(engine): Keep the lock", files: [source("apps/engine/src/main.ts"), fragment("changelog.d/desktop/80.fix.md", "The engine keeps its lock.\n"), fragment("changelog.d/desktop/79.feat.md", "The tray names each account.\n")] })).toEqual([
      "changelog.d/desktop/79.feat.md: name the fragment for this pull request, 80.",
    ]);
  });

  test("accepts the added fragments of the members of a train, and no other", () => {
    const files = [fragment("changelog.d/desktop/78.fix.md", "The engine keeps its lock.\n"), fragment("changelog.d/desktop/79.feat.md", "The tray names each account.\n")];
    const train = { number: 440, title: "test(macos): Run train/2026-12-23-1", files };
    expect(checkWith({ ...train, members: new Set([78, 79]) })).toEqual([]);
    expect(checkWith({ ...train, members: new Set([79]) })).toEqual(["changelog.d/desktop/78.fix.md: name the fragment for this pull request, 440."]);
  });

  test("keeps a fragment until the version bump of its package", () => {
    const files: Item[] = [{ path: "changelog.d/desktop/79.fix.md", status: "D" }];
    expect(checkWith({ number: 81, title: "docs(changelog): Tidy up", files })).toEqual(["changelog.d/desktop/79.fix.md: keep the fragment until a release of desktop lists it."]);
    expect(checkWith({ number: 81, title: "chore(release): Release 0.2.0", files, bumped: new Set(["desktop"]) })).toEqual([]);
  });

  test("counts the root lockfile as a change of desktop", () => {
    expect(checkWith({ number: 82, title: "fix(engine): Pin a runtime dependency", files: [source("bun.lock")] })).toHaveLength(1);
  });

  test("refuses two fragments of one pull request for one package", () => {
    expect(checkWith({ number: 68, title: "fix(engine): Keep the lock", files: [source("apps/engine/src/main.ts"), fragment("changelog.d/desktop/68.fix.md", "The engine keeps its lock.\n"), fragment("changelog.d/desktop/68.feat.md", "The engine names its lock.\n")] })).toEqual([
      "This pull request adds 2 fragments to changelog.d/desktop. Keep one.",
    ]);
  });

  test("refuses a file in place of the fragment directory", () => {
    expect(checkWith({ number: 69, title: "docs(changelog): Explain the fragments", files: [fragment("changelog.d", "x\n")] })).toEqual(["changelog.d must stay a directory."]);
  });

  test("refuses a title without the conventional shape", () => {
    expect(() => checkWith({ number: 70, title: "Keep the lock", files: [] })).toThrow("lacks the form");
  });
});

describe("the changelog entries", () => {
  test("pass at 90 characters without the credit and fail at 91", () => {
    const credit = " ([#5](https://github.com/ownmcp/ownmcp/pull/5))";
    expect(entryErrors("CHANGELOG.md", `### Bug Fixes\n\n- ${sentence(90)}${credit}\n`)).toEqual([]);
    expect(entryErrors("CHANGELOG.md", `### Bug Fixes\n\n- ${sentence(91)}${credit}\n`)).toHaveLength(1);
  });

  test.each([
    ["a plus marker", `+ ${sentence(20)}\n`, "start the entry"],
    ["a tab after the marker", `-\t${sentence(20)}\n`, "start the entry"],
    ["an indented marker", `  - ${sentence(20)}\n`, "start the entry"],
    ["an indented continuation", `- ${sentence(60)}\n  ${sentence(31)}\n`, "on one line"],
    ["a lazy continuation", `- ${sentence(60)}\n${sentence(31)}\n`, "on one line"],
    ["a lazy continuation in brackets", `- ${sentence(60)}\n[More detail] ${sentence(31)}\n`, "on one line"],
    ["a second paragraph", `- ${sentence(60)}\n\n  ${sentence(31)}\n`, "on one line"],
    ["a release without a date", "## 0.2.0\n", "write the heading"],
    ["a release with the version in brackets", "## [0.2.0] - 2026-12-20\n", "write the heading"],
  ])("refuse %s", (_, text, message) => {
    expect(entryErrors("CHANGELOG.md", `### Bug Fixes\n\n${text}`).join("\n")).toContain(message);
  });

  test("of the repository each fit on one line", () => {
    expect(entryErrors("apps/desktop/CHANGELOG.md", readFileSync(path.join(root, "apps/desktop/CHANGELOG.md"), "utf8"))).toEqual([]);
  });
});

const header = "# Changelog\n\nThis file lists the changes.\n";
const start: Readonly<Record<string, string>> = { "apps/desktop/src-tauri/tauri.conf.json": '{"version":"0.1.0"}\n', "apps/desktop/CHANGELOG.md": header };
const snapshot = (files: Readonly<Record<string, string>>): Map<string, Blob> => new Map(Object.entries(files).map(([file, text]) => [file, { mode: "100644", text }]));

type Edit = { readonly path: string; readonly text?: string; readonly mode?: string };
const pull = (title: string, edits: readonly Edit[], base: Readonly<Record<string, string>> = {}, members: ReadonlySet<number> = new Set()) => {
  const before = snapshot({ ...start, ...base });
  const head = new Map(before);
  const files = edits.map(({ path: file, text, mode = "100644" }): Change => {
    if (text === undefined) {
      head.delete(file);
      return { path: file, status: "D" };
    }
    const status = before.has(file) ? "M" : "A";
    head.set(file, { mode, text });
    return { path: file, status };
  });
  return evaluate({ number: 80, title, files, base: before, after: head, clearance: before.get("release/cleared.json"), members });
};

describe("the evaluation of a pull request", () => {
  const engine = { path: "apps/engine/src/main.ts", text: "export const lock = 1;\n" };
  const own = { path: "changelog.d/desktop/80.fix.md", text: "The engine keeps its lock.\n" };

  test("passes a fix with its fragment", () => {
    expect(pull("fix(engine): Keep the lock", [engine, own])).toEqual({ errors: [], needed: ["changelog.d/desktop/80.fix.md"] });
  });

  test("passes the fragment of another pull request only on a train that holds it", () => {
    const train = (members: readonly number[]) => pull("test(macos): Run train/2026-12-23-1", [engine, { ...own, path: "changelog.d/desktop/79.fix.md" }], {}, new Set(members));
    expect(train([79]).errors).toEqual([]);
    expect(train([78]).errors).toEqual(["changelog.d/desktop/79.fix.md: name the fragment for this pull request, 80."]);
  });

  test("fails a fix without its fragment", () => {
    expect(pull("fix(engine): Keep the lock", [engine]).errors.join("\n")).toContain("adds changelog.d/desktop/80.fix.md");
  });

  test("fails an executable fragment", () => {
    expect(pull("fix(engine): Keep the lock", [engine, { ...own, mode: "100755" }]).errors.join("\n")).toContain("make the fragment a regular file");
  });

  const pending = { "changelog.d/desktop/79.fix.md": "The engine keeps its lock.\n" };
  const entry79 = "- The engine keeps its lock. ([#79](https://github.com/ownmcp/ownmcp/pull/79))";
  const section = (version: string, groups = `### Bug Fixes\n\n${entry79}\n`) => `## ${version} (2026-12-05)\n\n${groups}`;
  const fold79 = { path: "changelog.d/desktop/79.fix.md" };
  const bump = (version: string) => ({ path: "apps/desktop/src-tauri/tauri.conf.json", text: `{"version":"${version}"}\n` });
  const changelog = (...sections: readonly string[]) => ({ path: "apps/desktop/CHANGELOG.md", text: [header, ...sections].join("\n") });
  const clearance = (...sections: readonly string[]) => ({ "release/cleared.json": JSON.stringify(newestClearance("CHANGELOG.md", changelog(...sections).text)) });
  const release = (version: string, groups?: string, base: Readonly<Record<string, string>> = {}) =>
    pull(`chore(release): Release v${version}`, [fold79, bump(version), changelog(section(version, groups))], { ...pending, ...clearance(section(version, groups)), ...base }).errors;

  test("passes the first release that lists every fragment", () => {
    expect(pull("chore(release): Release v0.1.0", [fold79, changelog(section("0.1.0"))], { ...pending, ...clearance(section("0.1.0")) })).toEqual({ errors: [], needed: [] });
  });

  test("passes the next release above the last one", () => {
    const last = section("0.1.0", "### Features\n\n- The tray names each account. ([#70](https://github.com/ownmcp/ownmcp/pull/70))\n");
    const both = [section("0.2.0"), last];
    expect(pull("chore(release): Release v0.2.0", [fold79, bump("0.2.0"), changelog(...both)], { ...pending, ...clearance(...both), "apps/desktop/CHANGELOG.md": changelog(last).text }).errors).toEqual([]);
  });

  test("fails a release that main has not cleared", () => {
    expect(release("0.1.0", undefined, { "release/cleared.json": '{"version":null,"sha256":null}' })).toEqual([expect.stringContaining("The release 0.1.0 is not cleared. release/cleared.json on main holds no release")]);
  });

  test("fails a release that clears itself", () => {
    const files = [fold79, changelog(section("0.1.0")), { path: "release/cleared.json", text: clearance(section("0.1.0"))["release/cleared.json"] }];
    expect(pull("chore(release): Release v0.1.0", files, { ...pending, "release/cleared.json": '{"version":null,"sha256":null}' }).errors).toEqual([expect.stringContaining("is not cleared")]);
    expect(pull("chore(release): Release v0.1.0", files, pending).errors).toEqual([expect.stringContaining("is not cleared")]);
  });

  test("fails a cleared release that gained an entry", () => {
    const entry81 = "- The tray names each account. ([#81](https://github.com/ownmcp/ownmcp/pull/81))";
    const files = [fold79, { path: "changelog.d/desktop/81.fix.md" }, changelog(section("0.1.0", `### Bug Fixes\n\n${entry79}\n${entry81}\n`))];
    expect(pull("chore(release): Release v0.1.0", files, { ...pending, "changelog.d/desktop/81.fix.md": "The tray names each account.\n", ...clearance(section("0.1.0")) }).errors).toEqual([expect.stringContaining("is not cleared")]);
  });

  test("fails a release of another version than the manifest", () => {
    expect(pull("docs(changelog): Add a section", [changelog(section("0.2.0"))], clearance(section("0.2.0"))).errors).toEqual(["apps/desktop/CHANGELOG.md: the section 0.2.0 differs from the version 0.1.0 in apps/desktop/src-tauri/tauri.conf.json."]);
  });

  test("fails a change of a cleared section until main clears the new text", () => {
    const edited = changelog(section("0.1.0", `### Bug Fixes\n\n${entry79}\n- Another change. ([#81](https://github.com/ownmcp/ownmcp/pull/81))\n`));
    const landed = { "apps/desktop/CHANGELOG.md": changelog(section("0.1.0")).text, ...clearance(section("0.1.0")) };
    expect(pull("docs(changelog): Tidy up", [edited], landed).errors).toEqual([expect.stringContaining("The release 0.1.0 is not cleared.")]);
    expect(pull("docs(changelog): Tidy up", [edited], { ...landed, "release/cleared.json": JSON.stringify(newestClearance("CHANGELOG.md", edited.text)) }).errors).toEqual([]);
  });

  test("fails a second section of a landed release", () => {
    const landed = { "apps/desktop/CHANGELOG.md": changelog(section("0.1.0")).text, ...clearance(section("0.1.0")) };
    expect(pull("docs(changelog): Tidy up", [changelog(section("0.1.0"), section("0.1.0"))], landed).errors).toEqual(["apps/desktop/CHANGELOG.md holds more than one section ## 0.1.0."]);
  });

  test.each(["apps/desktop/CHANGELOG.md", "apps/desktop/src-tauri/tauri.conf.json", "release/cleared.json"])("fails a symbolic link in place of %s, and its removal", (file) => {
    const base: Readonly<Record<string, string>> = { ...start, ...clearance(section("0.1.0")) };
    const text = base[file] ?? "";
    expect(pull("docs(changelog): Tidy up", [{ path: file, text, mode: "120000" }], base).errors).toContain(`${file} must stay a regular file.`);
    expect(pull("docs(changelog): Tidy up", [{ path: file }], base).errors).toContain(`${file} must stay a regular file.`);
  });

  test("refuses a clearance without a SHA-256", () => {
    expect(() => pull("chore(release): Clear v0.1.0", [{ path: "release/cleared.json", text: '{"version":"0.1.0"}' }])).toThrow("needs a version and the SHA-256");
  });

  test("fails a version bump that leaves fragments unlisted", () => {
    const errors = pull("chore(release): Release v0.2.0", [bump("0.2.0")], pending).errors.join("\n");
    expect(errors).toContain("leaves 79.fix.md in changelog.d/desktop");
    expect(errors).toContain("holds no section ## 0.2.0");
  });

  test("counts a fragment that main gained after the release branched", () => {
    const errors = release("0.2.0", undefined, { "changelog.d/desktop/81.feat.md": "The tray names each account.\n" }).join("\n");
    expect(errors).toContain("leaves 81.feat.md in changelog.d/desktop");
    expect(errors).toContain("lacks the entry of pull request 81 under Features");
  });

  test.each([
    ["the same group", `### Bug Fixes\n\n${entry79}\n${entry79}\n`],
    ["another group", `### Features\n\n${entry79}\n\n### Bug Fixes\n\n${entry79}\n`],
    ["a second credit", `### Bug Fixes\n\n${entry79} ([#78](https://github.com/ownmcp/ownmcp/pull/78))\n`],
    ["an author", `### Bug Fixes\n\n${entry79.slice(0, -1)} by @stickerdaniel)\n`],
    ["an entry of a pull request without a fragment", `### Bug Fixes\n\n${entry79}\n- Another change. ([#78](https://github.com/ownmcp/ownmcp/pull/78))\n`],
  ])("fails a release that adds an entry in %s", (_, groups) => {
    expect(release("0.2.0", groups).join("\n")).toContain("matches no fragment that this release lists");
  });

  test("fails a release that drops a fragment for another entry", () => {
    expect(release("0.2.0", "### Bug Fixes\n\n- Unrelated change. ([#80](https://github.com/ownmcp/ownmcp/pull/80))\n").join("\n")).toContain("lacks the entry of pull request 79 under Bug Fixes");
  });

  test("fails a release with an entry outside a group", () => {
    expect(release("0.2.0", "- Unrelated change.\n").join("\n")).toContain("under a ### heading");
  });

  test("fails two sections of one release", () => {
    expect(pull("chore(release): Release v0.1.0", [fold79, changelog(section("0.1.0"), section("0.1.0"))], { ...pending, ...clearance(section("0.1.0")) }).errors.join("\n")).toContain("more than one section ## 0.1.0");
  });

  test("fails a manifest without valid JSON", () => {
    expect(() => pull("chore(desktop): Adjust the manifest", [{ path: "apps/desktop/src-tauri/tauri.conf.json", text: "{" }])).toThrow("apps/desktop/src-tauri/tauri.conf.json holds no valid JSON.");
  });

  test("fails a hand-written entry over 90 characters", () => {
    expect(pull("docs(changelog): Reword an entry", [changelog(section("0.1.0", `### Bug Fixes\n\n- ${sentence(91)}\n`))]).errors.join("\n")).toContain("has 91 characters");
  });
});

const encoded = (text: string) => Buffer.from(text).toString("base64");
type TreeItem = { readonly path: string; readonly sha: string; readonly mode?: string; readonly type?: string };
const treeOf = (entries: readonly TreeItem[], truncated = false) => ({
  sha: "tree",
  truncated,
  tree: entries.map(({ path: file, sha, mode = "100644", type = "blob" }) => ({ path: file, mode, type, sha, url: `https://api.github.com/repos/ownmcp/ownmcp/git/blobs/${sha}` })),
});
const blobOf = (sha: string, text: string) => ({ sha, encoding: "base64", content: encoded(text) });

const openPull = { number: 80, state: "open", title: "fix(engine): Keep the lock", head: { sha: "head" }, base: { ref: "main", sha: "stale" }, mergeable: true, merge_commit_sha: "merge" };
const mergeCommit = (parents: readonly string[]) => ({ sha: "merge", tree: { sha: "t-merge" }, parents: parents.map((sha) => ({ sha, url: `https://api.github.com/repos/ownmcp/ownmcp/git/commits/${sha}` })) });

type Fake = { readonly pulls?: readonly unknown[]; readonly cut?: readonly string[]; readonly refused?: boolean };

const github = ({ pulls = [openPull], cut = [], refused = false, ...overrides }: Fake & Readonly<Record<string, unknown>> = {}) => {
  const responses: Readonly<Record<string, unknown>> = {
    "repos/ownmcp/ownmcp/git/commits/merge": mergeCommit(["main", "head"]),
    "repos/ownmcp/ownmcp/git/ref/heads/main": { ref: "refs/heads/main", object: { type: "commit", sha: "main" } },
    "repos/ownmcp/ownmcp/git/trees/main?recursive=1": treeOf([
      { path: "apps", sha: "t1", mode: "040000", type: "tree" },
      { path: "apps/desktop/src-tauri/tauri.conf.json", sha: "m1" },
      { path: "apps/engine/src/main.ts", sha: "e1" },
      { path: "changelog.d/desktop", sha: "t2", mode: "040000", type: "tree" },
      { path: "changelog.d/desktop/79.fix.md", sha: "f79" },
      { path: "docs/readme.md", sha: "d1" },
    ]),
    "repos/ownmcp/ownmcp/git/trees/merge?recursive=1": treeOf([
      { path: "apps", sha: "t1b", mode: "040000", type: "tree" },
      { path: "apps/desktop/src-tauri/tauri.conf.json", sha: "m1" },
      { path: "apps/engine/src/main.ts", sha: "e2" },
      { path: "changelog.d/desktop/79.feat.md", sha: "f79" },
      { path: "changelog.d/desktop/80.fix.md", sha: "f80", mode: "100755" },
      { path: "docs/readme.md", sha: "d1" },
    ]),
    "repos/ownmcp/ownmcp/git/blobs/m1": blobOf("m1", '{"version":"0.1.0"}\n'),
    "repos/ownmcp/ownmcp/git/blobs/f79": blobOf("f79", "The tray names each account.\n"),
    "repos/ownmcp/ownmcp/git/blobs/f80": blobOf("f80", "The engine keeps its lock.\n"),
    ...overrides,
  };
  const requests: string[] = [];
  const waits: number[] = [];
  let read = 0;
  const get: Get = async (url) => {
    requests.push(url);
    if (url === "repos/ownmcp/ownmcp/pulls/80") return { body: pulls[Math.min(read++, pulls.length - 1)], next: undefined };
    if (!(url in responses)) throw new Error(`unexpected request ${url}`);
    return { body: responses[url], next: undefined };
  };
  const post: Post = async (url, body) => {
    requests.push(url);
    const { owner, name, ...asked } = field(body, "variables") as Readonly<Record<string, string>>;
    if (url !== "graphql" || owner !== "ownmcp" || name !== "ownmcp") throw new Error(`unexpected request ${url}`);
    const read = (sha: string) => {
      const blob = responses[`repos/ownmcp/ownmcp/git/blobs/${sha}`];
      if (blob === undefined) throw new Error(`unexpected blob ${sha}`);
      const text = Buffer.from(String(field(blob, "content")), "base64").toString();
      return cut.includes(sha) ? { text: text.slice(0, 5), isTruncated: true } : { text, isTruncated: false };
    };
    return { data: { repository: refused ? null : Object.fromEntries(Object.entries(asked).map(([key, sha]) => [key, read(sha)])) } };
  };
  const load = () => loadPull({ get, post, repo: "ownmcp/ownmcp", number: 80, head: "head", wait: async (milliseconds) => waits.push(milliseconds) });
  return { load, requests, waits };
};

describe("the test merge from GitHub", () => {
  test("lists the changes from main to the test merge and splits a rename", async () => {
    expect((await github().load()).files).toEqual([
      { path: "apps/engine/src/main.ts", status: "M" },
      { path: "changelog.d/desktop/79.feat.md", status: "A" },
      { path: "changelog.d/desktop/79.fix.md", status: "D" },
      { path: "changelog.d/desktop/80.fix.md", status: "A" },
    ]);
  });

  test("reads the manifest, changelog and fragments of main and the test merge with their modes", async () => {
    const { base, after, title, main, merge } = await github().load();
    expect({ title, main, merge }).toEqual({ title: "fix(engine): Keep the lock", main: "main", merge: "merge" });
    expect(Object.fromEntries(base)).toEqual({
      "apps/desktop/src-tauri/tauri.conf.json": { mode: "100644", text: '{"version":"0.1.0"}\n' },
      "changelog.d/desktop/79.fix.md": { mode: "100644", text: "The tray names each account.\n" },
    });
    expect(after.get("changelog.d/desktop/80.fix.md")).toEqual({ mode: "100755", text: "The engine keeps its lock.\n" });
    expect(after.get("apps/desktop/src-tauri/tauri.conf.json")).toEqual({ mode: "100644", text: '{"version":"0.1.0"}\n' });
  });

  test("takes the clearance from the newest main, although the test merge has an older one", async () => {
    const clearedOn = (sha: string) => treeOf([{ path: "release/cleared.json", sha }]);
    const { load } = github({
      "repos/ownmcp/ownmcp/git/ref/heads/main": { ref: "refs/heads/main", object: { type: "commit", sha: "tip" } },
      "repos/ownmcp/ownmcp/git/trees/main?recursive=1": clearedOn("none"),
      "repos/ownmcp/ownmcp/git/trees/merge?recursive=1": clearedOn("own"),
      "repos/ownmcp/ownmcp/git/trees/tip?recursive=1": clearedOn("new"),
      "repos/ownmcp/ownmcp/git/blobs/none": blobOf("none", "main when GitHub merged"),
      "repos/ownmcp/ownmcp/git/blobs/own": blobOf("own", "the pull request"),
      "repos/ownmcp/ownmcp/git/blobs/new": blobOf("new", "main now"),
    });
    expect((await load()).clearance?.text).toBe("main now");
  });

  test("reads 339 fragments with fewer than 10 requests", async () => {
    const texts = Array.from({ length: 339 }, (_, index) => ({ number: index + 100, sha: `s${index}`, text: `The engine keeps lock ${index}.\n` }));
    const tree = treeOf(texts.map(({ number, sha }) => ({ path: `changelog.d/desktop/${number}.fix.md`, sha })));
    const { load, requests } = github({
      "repos/ownmcp/ownmcp/git/trees/main?recursive=1": tree,
      "repos/ownmcp/ownmcp/git/trees/merge?recursive=1": tree,
      ...Object.fromEntries(texts.map(({ sha, text }) => [`repos/ownmcp/ownmcp/git/blobs/${sha}`, blobOf(sha, text)])),
    });
    const { after } = await load();
    expect(Object.fromEntries(after)).toEqual(Object.fromEntries(texts.map(({ number, text }) => [`changelog.d/desktop/${number}.fix.md`, { mode: "100644", text }])));
    expect(requests.length).toBeLessThan(10);
  });

  test("reads the whole text of a file that GitHub cuts", async () => {
    expect((await github({ cut: ["f79"] }).load()).base.get("changelog.d/desktop/79.fix.md")?.text).toBe("The tray names each account.\n");
  });

  test("fails when GitHub returns no texts", async () => {
    await expect(github({ refused: true }).load()).rejects.toThrow("GitHub returned no texts");
  });

  test("keeps the change of main in a manifest that the pull request edits elsewhere", async () => {
    const manifest = (version: string, name: string) => `{\n  "productName": "${name}",\n  "version": "${version}"\n}\n`;
    const folded = `${header}\n## 0.2.0 (2026-12-05)\n\n### Bug Fixes\n\n- The engine keeps its lock. ([#79](https://github.com/ownmcp/ownmcp/pull/79))\n`;
    const { load } = github({
      pulls: [{ ...openPull, title: "chore(desktop): Rename the product" }],
      "repos/ownmcp/ownmcp/git/trees/main?recursive=1": treeOf([
        { path: "apps/desktop/src-tauri/tauri.conf.json", sha: "m2" },
        { path: "apps/desktop/CHANGELOG.md", sha: "c2" },
      ]),
      "repos/ownmcp/ownmcp/git/trees/merge?recursive=1": treeOf([
        { path: "apps/desktop/src-tauri/tauri.conf.json", sha: "m3" },
        { path: "apps/desktop/CHANGELOG.md", sha: "c2" },
      ]),
      "repos/ownmcp/ownmcp/git/blobs/m2": blobOf("m2", manifest("0.2.0", "OwnMCP")),
      "repos/ownmcp/ownmcp/git/blobs/m3": blobOf("m3", manifest("0.2.0", "OwnMCP Desktop")),
      "repos/ownmcp/ownmcp/git/blobs/c2": blobOf("c2", folded),
    });
    expect(evaluate(await load())).toEqual({ errors: [], needed: [] });
  });

  test("lists no change that main and the pull request both made", async () => {
    const same = treeOf([{ path: "changelog.d/desktop/79.fix.md", sha: "f79" }]);
    const { load } = github({ "repos/ownmcp/ownmcp/git/trees/main?recursive=1": same, "repos/ownmcp/ownmcp/git/trees/merge?recursive=1": same });
    expect((await load()).files).toEqual([]);
  });

  test("fails a fragment on main that the pull request makes executable", async () => {
    const { load } = github({
      pulls: [{ ...openPull, title: "chore(changelog): Touch a fragment" }],
      "repos/ownmcp/ownmcp/git/trees/main?recursive=1": treeOf([{ path: "changelog.d/desktop/79.fix.md", sha: "f79" }]),
      "repos/ownmcp/ownmcp/git/trees/merge?recursive=1": treeOf([{ path: "changelog.d/desktop/79.fix.md", sha: "f79", mode: "100755" }]),
    });
    expect(evaluate(await load()).errors).toEqual(["changelog.d/desktop/79.fix.md: make the fragment a regular file."]);
  });

  test("waits while GitHub computes the test merge", async () => {
    const { load, waits } = github({ pulls: [{ ...openPull, mergeable: null, merge_commit_sha: null }, openPull] });
    expect((await load()).merge).toBe("merge");
    expect(waits).toEqual([3000]);
  });

  test("waits while the test merge holds an older head", async () => {
    const { load, waits } = github({ "repos/ownmcp/ownmcp/git/commits/merge": mergeCommit(["main", "older"]) });
    await expect(load()).rejects.toThrow(`holds no test merge of head after ${mergeReads} reads`);
    expect(waits).toHaveLength(mergeReads - 1);
  });

  test.each([
    ["a newer head", { ...openPull, head: { sha: "newer" } }, "moved from head to newer"],
    ["a conflict with main", { ...openPull, mergeable: false }, "conflicts with main"],
    ["another target branch", { ...openPull, base: { ref: "release", sha: "stale" } }, "targets release"],
    ["a closed pull request", { ...openPull, state: "closed" }, "is not open"],
  ])("refuses %s", async (_, pull, message) => {
    await expect(github({ pulls: [pull] }).load()).rejects.toThrow(message);
  });

  test("refuses a truncated tree", async () => {
    await expect(github({ "repos/ownmcp/ownmcp/git/trees/merge?recursive=1": treeOf([], true) }).load()).rejects.toThrow("no complete tree for merge");
  });

  test("refuses more changed fragments than the limit before it reads them", async () => {
    const fragments = Array.from({ length: 51 }, (_, index) => ({ path: `changelog.d/desktop/${index + 1}.fix.md`, sha: `f${index + 1}` }));
    const { load, requests } = github({ "repos/ownmcp/ownmcp/git/trees/merge?recursive=1": treeOf(fragments) });
    await expect(load()).rejects.toThrow("changes 51 fragments, manifests or changelogs, and the limit is 50");
    expect(requests.some((url) => url === "graphql" || url.includes("/git/blobs/"))).toBe(false);
  });

  test("fails the executable fragment it read", async () => {
    expect(evaluate(await github().load()).errors.join("\n")).toContain("changelog.d/desktop/80.fix.md: make the fragment a regular file.");
  });
});

describe("the members of a train", () => {
  const [member, stranger, train] = ["1f0c7de06a3b4c5d8e9f00112233445566778899", "2a1b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d", "4c3d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f"];
  const pull = { number: 440, head: { sha: train, ref: "train/2026-12-23-1", repo: { full_name: "ownmcp/ownmcp" } } };
  const files: readonly Change[] = [
    { path: "apps/engine/src/main.ts", status: "M" },
    { path: "changelog.d/desktop/77.fix.md", status: "D" },
    { path: "changelog.d/desktop/78.fix.md", status: "A" },
    { path: "changelog.d/desktop/79.feat.md", status: "A" },
  ];
  const heads: Readonly<Record<string, string>> = { "repos/ownmcp/ownmcp/pulls/78": stranger, "repos/ownmcp/ownmcp/pulls/79": member };
  const get: Get = async (url) => {
    if (!(url in heads)) throw new Error(`unexpected request ${url}`);
    return { body: { head: { sha: heads[url] } }, next: undefined };
  };
  const read = (from: unknown, held: readonly string[] | undefined) => membersOnTrain({ get, repo: "ownmcp/ownmcp", pull: from, files, members: async (head) => (head === train ? held : undefined) });

  test("are the pull requests with a fragment whose head the train holds", async () => {
    expect(await read(pull, [member])).toEqual(new Set([79]));
  });

  test.each([
    ["the train is not made of clean merges alone", pull, undefined],
    ["the branch is no train", { ...pull, head: { ...pull.head, ref: "feat/train" } }, [member, stranger]],
    ["the branch is in a fork", { ...pull, head: { ...pull.head, repo: { full_name: "fork/ownmcp" } } }, [member, stranger]],
  ])("are none when %s", async (_, from, held) => {
    expect(await read(from, held)).toEqual(new Set());
  });
});

describe("the local check of two commits", () => {
  let folder = "";
  const git = (...args: readonly string[]) => $`git ${args}`.cwd(folder).quiet();
  const commit = async (files: Readonly<Record<string, string>>) => {
    for (const [file, text] of Object.entries(files)) await Bun.write(path.join(folder, file), text);
    await git("add", "-A");
    await git("commit", "-q", "-m", "test: Write files");
  };
  const branch = async (name: string, files: Readonly<Record<string, string>>) => {
    await git("checkout", "-q", "-b", name, "start");
    await commit(files);
  };
  const local = async (...args: readonly string[]) => {
    const { GH_TOKEN: _token, GITHUB_EVENT_PATH: _event, GITHUB_REPOSITORY: _repository, ...env } = process.env;
    const run = Bun.spawn([process.execPath, path.join(import.meta.dir, "changelog.ts"), "local", ...args], { cwd: folder, env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { code, text: `${stdout}${stderr}`.trim() };
  };

  beforeAll(async () => {
    folder = mkdtempSync(path.join(tmpdir(), "changelog-"));
    await git("init", "-q", "-b", "start");
    for (const [key, value] of [["user.name", "test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]] as const) await git("config", key, value);
    await commit({ "apps/desktop/src-tauri/tauri.conf.json": '{ "version": "0.0.0" }\n', "apps/engine/main.ts": "start\n", "changelog.d/desktop/70.fix.md": "The start is quick.\n" });
    await branch("fixed", { "apps/engine/main.ts": "fixed\n", "changelog.d/desktop/79.fix.md": "The engine keeps its lock.\n" });
    await branch("bare", { "apps/engine/main.ts": "bare\n" });
    await branch("train", { "changelog.d/desktop/78.fix.md": "The tray names each account.\n" });
    await branch("main", { "apps/engine/other.ts": "other\n", "changelog.d/desktop/71.feat.md": "The tray has a menu.\n" });
  });

  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  test("passes a fix with its fragment beside a newer main", async () => {
    expect(await local("main", "fixed", "fix(engine): Keep the lock", "79")).toEqual({ code: 0, text: "changelog ok on the merge of fixed into main: changelog.d/desktop/79.fix.md" });
  });

  test("fails a fix without its fragment", async () => {
    const { code, text } = await local("main", "bare", "fix(engine): Keep the lock", "79");
    expect([code, text]).toEqual([1, "This fix pull request changes desktop, so it adds changelog.d/desktop/79.fix.md with one line of at most 90 characters."]);
  });

  test("passes the fragment of another pull request only with its number as a member", async () => {
    expect((await local("main", "train", "test(macos): Run train/2026-12-23-1", "440")).code).toBe(1);
    expect((await local("main", "train", "test(macos): Run train/2026-12-23-1", "440", "78")).code).toBe(0);
  });

  test("names a conflict with main", async () => {
    expect(await local("fixed", "bare", "fix(engine): Keep the lock", "79")).toEqual({ code: 1, text: "bare conflicts with fixed. Merge fixed into it." });
  });

  test("prints the usage without a number", async () => {
    expect((await local("main", "fixed", "fix(engine): Keep the lock")).text).toStartWith("usage: ");
  });
});
