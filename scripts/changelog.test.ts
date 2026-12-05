import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ChangedFile, check, entryErrors, fold, type Fragment, releaseNotes } from "./changelog.ts";

const script = path.join(import.meta.dir, "changelog.ts");
const root = path.join(import.meta.dir, "..");
const scratch = await mkdtemp(path.join(realpathSync.native(tmpdir()), "changelog-test-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const fragment = (file: string, text: string, mode = "100644"): ChangedFile => ({ path: file, status: "A", mode, text });
const source = (file: string): ChangedFile => ({ path: file, status: "M", mode: "", text: "" });
const sentence = (length: number) => `${"a".repeat(length - 1)}.`;

describe("the changelog check", () => {
  test("passes a fix that changes the engine and adds its desktop fragment", () => {
    expect(check({ number: 60, title: "fix(engine): Keep the lock", files: [source("apps/engine/src/main.ts"), fragment("changelog.d/desktop/60.fix.md", "The engine keeps its lock.\n")] })).toEqual([]);
  });

  test("fails a feat that changes a package without its fragment", () => {
    expect(check({ number: 61, title: "feat(core): Add a dispatcher", files: [source("packages/core/dispatcher.ts")] })).toEqual([
      "This feat pull request changes desktop, so it adds changelog.d/desktop/61.feat.md with one line of at most 90 characters.",
    ]);
  });

  test("asks a breaking title for a breaking fragment", () => {
    expect(check({ number: 62, title: "feat(desktop)!: Drop the old pipe", files: [source("apps/desktop/src/main.ts"), fragment("changelog.d/desktop/62.feat.md", "The old pipe is gone.\n")] })).toEqual([
      "This breaking pull request changes desktop, so it adds changelog.d/desktop/62.breaking.md with one line of at most 90 characters.",
    ]);
  });

  test("fails a fix that edits the assembled changelog alone", () => {
    expect(check({ number: 63, title: "fix(desktop): Correct a release entry", files: [source("apps/desktop/CHANGELOG.md")] })).toHaveLength(1);
  });

  test.each([
    ["docs(readme): Name the clients", "apps/desktop/README.md"],
    ["test(engine): Check the boundary", "apps/engine/src/main.test.ts"],
    ["chore(deps): Move Effect to 4.2.0", "packages/core/package.json"],
    ["fix(deps): Update effect", "apps/engine/package.json"],
    ["ci(release): Sign the bundle", ".github/workflows/release.yml"],
    ["fix(ci): Retry the download", "scripts/check-boundaries.ts"],
  ])("needs no fragment for %s", (title, file) => {
    expect(check({ number: 64, title, files: [source(file)] })).toEqual([]);
  });

  test("still checks a fragment that a pull request without a required type adds", () => {
    expect(check({ number: 65, title: "chore(deps): Move Effect to 4.2.0", files: [fragment("changelog.d/desktop/65.fix.md", `${sentence(91)}\n`)] })).toEqual([
      "changelog.d/desktop/65.fix.md: 91 characters, and the limit is 90. Put the details in the PR description.",
    ]);
  });

  test("passes 90 characters and fails 91", () => {
    const files = (length: number) => [source("packages/front/server.ts"), fragment("changelog.d/desktop/66.fix.md", `${sentence(length)}\n`)];
    expect(check({ number: 66, title: "fix(front): Close the stream", files: files(90) })).toEqual([]);
    expect(check({ number: 66, title: "fix(front): Close the stream", files: files(91) })).toHaveLength(1);
  });

  test("counts characters, not bytes", () => {
    expect(check({ number: 67, title: "fix(front): Close the stream", files: [source("packages/front/server.ts"), fragment("changelog.d/desktop/67.fix.md", `${"ä".repeat(89)}.\n`)] })).toEqual([]);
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
    expect(check({ number: 67, title: "fix(engine): Keep the lock", files }).join("\n")).toContain(message);
  });

  test("does not take an edit of a fragment on main as the fragment of this pull request", () => {
    const edited: ChangedFile = { path: "changelog.d/desktop/68.fix.md", status: "M", mode: "100644", text: "The engine keeps its lock.\n" };
    expect(check({ number: 68, title: "fix(engine): Keep the lock", files: [source("apps/engine/src/main.ts"), edited] })).toHaveLength(1);
  });

  test("refuses an added fragment that names another pull request", () => {
    expect(check({ number: 80, title: "fix(engine): Keep the lock", files: [source("apps/engine/src/main.ts"), fragment("changelog.d/desktop/80.fix.md", "The engine keeps its lock.\n"), fragment("changelog.d/desktop/79.feat.md", "The tray names each account.\n")] })).toEqual([
      "changelog.d/desktop/79.feat.md: name the fragment for this pull request, 80.",
    ]);
  });

  test("keeps a fragment until the version bump of its package", () => {
    const files: ChangedFile[] = [{ path: "changelog.d/desktop/79.fix.md", status: "D" }];
    expect(check({ number: 81, title: "docs(changelog): Tidy up", files })).toEqual(["changelog.d/desktop/79.fix.md: keep the fragment until the version bump of desktop folds it."]);
    expect(check({ number: 81, title: "chore(release): Release 0.2.0", files, bumped: new Set(["desktop"]) })).toEqual([]);
  });

  test("counts the root lockfile as a change of desktop", () => {
    expect(check({ number: 82, title: "fix(engine): Pin a runtime dependency", files: [source("bun.lock")] })).toHaveLength(1);
  });

  test("refuses two fragments of one pull request for one package", () => {
    expect(check({ number: 68, title: "fix(engine): Keep the lock", files: [source("apps/engine/src/main.ts"), fragment("changelog.d/desktop/68.fix.md", "The engine keeps its lock.\n"), fragment("changelog.d/desktop/68.feat.md", "The engine names its lock.\n")] })).toEqual([
      "This pull request adds 2 fragments to changelog.d/desktop. Keep one.",
    ]);
  });

  test("refuses a file in place of the fragment directory", () => {
    expect(check({ number: 69, title: "docs(changelog): Explain the fragments", files: [fragment("changelog.d", "x\n")] })).toEqual(["changelog.d must stay a directory."]);
  });

  test("refuses a title without the conventional shape", () => {
    expect(() => check({ number: 70, title: "Keep the lock", files: [] })).toThrow("lacks the form");
  });
});

describe("the changelog entries", () => {
  test("pass at 90 characters without the credit and fail at 91", () => {
    const credit = " ([#5](https://github.com/ownmcp/ownmcp/pull/5) by @stickerdaniel)";
    expect(entryErrors("CHANGELOG.md", `### Fixed\n\n- ${sentence(90)}${credit}\n`)).toEqual([]);
    expect(entryErrors("CHANGELOG.md", `### Fixed\n\n- ${sentence(91)}${credit}\n`)).toHaveLength(1);
  });

  test.each([
    ["a plus marker", `+ ${sentence(20)}\n`, "start the entry"],
    ["a tab after the marker", `-\t${sentence(20)}\n`, "start the entry"],
    ["an indented marker", `  - ${sentence(20)}\n`, "start the entry"],
    ["an indented continuation", `- ${sentence(60)}\n  ${sentence(31)}\n`, "on one line"],
    ["a lazy continuation", `- ${sentence(60)}\n${sentence(31)}\n`, "on one line"],
    ["a lazy continuation in brackets", `- ${sentence(60)}\n[More detail] ${sentence(31)}\n`, "on one line"],
    ["a second paragraph", `- ${sentence(60)}\n\n  ${sentence(31)}\n`, "on one line"],
    ["a link definition without a blank line before it", `- ${sentence(60)}\n[0.2.0]: https://github.com/ownmcp/ownmcp/releases/tag/v0.2.0\n`, "on one line"],
  ])("refuse %s", (_, text, message) => {
    expect(entryErrors("CHANGELOG.md", `### Fixed\n\n${text}`).join("\n")).toContain(message);
  });

  test("of the repository each fit on one line", () => {
    expect(entryErrors("apps/desktop/CHANGELOG.md", readFileSync(path.join(root, "apps/desktop/CHANGELOG.md"), "utf8"))).toEqual([]);
  });
});

const header = "# Changelog\n\nThis file lists the changes.\n";
const fragments: readonly Fragment[] = [
  { number: 72, type: "fix", text: "The view closes its stream.\n" },
  { number: 70, type: "feat", text: "The tray names each account.\n" },
  { number: 71, type: "fix", text: "The engine keeps its lock.\n" },
];
const authors = new Map([
  [70, "stickerdaniel"],
  [71, "renovate[bot]"],
  [72, "stickerdaniel"],
]);

describe("the fold", () => {
  const first = fold({ name: "desktop", changelog: header, fragments, version: "0.1.0", date: "2026-12-05", authors });

  test("writes the first release with its groups, links and authors", () => {
    expect(first).toBe(
      [
        header,
        "## [0.1.0] - 2026-12-05",
        "",
        "### Added",
        "",
        "- The tray names each account. ([#70](https://github.com/ownmcp/ownmcp/pull/70) by @stickerdaniel)",
        "",
        "### Fixed",
        "",
        "- The engine keeps its lock. ([#71](https://github.com/ownmcp/ownmcp/pull/71) by @renovate[bot])",
        "- The view closes its stream. ([#72](https://github.com/ownmcp/ownmcp/pull/72) by @stickerdaniel)",
        "",
        "[0.1.0]: https://github.com/ownmcp/ownmcp/releases/tag/v0.1.0",
        "",
      ].join("\n"),
    );
  });

  test("puts the next release above the last one with a compare link", () => {
    const second = fold({ name: "desktop", changelog: first, fragments: [{ number: 73, type: "perf", text: "Search answers in 20 ms.\n" }], version: "0.2.0", date: "2026-12-20", authors: new Map([[73, "stickerdaniel"]]) });
    expect(second.indexOf("## [0.2.0] - 2026-12-20")).toBeLessThan(second.indexOf("## [0.1.0]"));
    expect(second).toContain("### Performance\n\n- Search answers in 20 ms. ([#73](https://github.com/ownmcp/ownmcp/pull/73) by @stickerdaniel)\n\n## [0.1.0]");
    expect(second).toEndWith("[0.2.0]: https://github.com/ownmcp/ownmcp/compare/v0.1.0...v0.2.0\n[0.1.0]: https://github.com/ownmcp/ownmcp/releases/tag/v0.1.0\n");
  });

  test.each([
    ["an older version", { version: "0.0.9" }, "is not newer"],
    ["the same version", { version: "0.1.0" }, "already holds"],
    ["no fragment", { version: "0.2.0", fragments: [] }, "holds no fragment"],
    ["an unknown author", { version: "0.2.0", authors: new Map() }, "No author"],
    ["two fragments of one pull request", { version: "0.2.0", fragments: [...fragments, { number: 70, type: "fix" as const, text: "The tray names each account.\n" }] }, "more than one fragment"],
  ])("refuses %s", (_, change, message) => {
    expect(() => fold({ name: "desktop", changelog: first, fragments, date: "2026-12-20", authors, ...change })).toThrow(message);
  });

  test("gives release notes with the fixes behind a count when another group is beside them", () => {
    expect(releaseNotes("CHANGELOG.md", first, "0.1.0")).toBe(
      [
        "### Added",
        "",
        "- The tray names each account. ([#70](https://github.com/ownmcp/ownmcp/pull/70) by @stickerdaniel)",
        "",
        "<details>",
        "<summary><b>Fixed (2)</b></summary>",
        "",
        "- The engine keeps its lock. ([#71](https://github.com/ownmcp/ownmcp/pull/71) by @renovate[bot])",
        "- The view closes its stream. ([#72](https://github.com/ownmcp/ownmcp/pull/72) by @stickerdaniel)",
        "",
        "</details>",
        "",
      ].join("\n"),
    );
  });

  test("gives a lone fixed group open", () => {
    const fixes = fold({ name: "desktop", changelog: header, fragments: fragments.filter(({ type }) => type === "fix"), version: "0.1.0", date: "2026-12-05", authors });
    expect(releaseNotes("CHANGELOG.md", fixes, "0.1.0")).toStartWith("### Fixed\n\n- The engine keeps its lock.");
  });

  test("refuses notes with an entry outside a group", () => {
    expect(() => releaseNotes("CHANGELOG.md", `${header}\n## [0.2.0] - 2026-12-20\n\n- Unrelated change.\n`, "0.2.0")).toThrow("under a ### heading");
  });

  test("refuses notes for a version without a section", () => {
    expect(() => releaseNotes("CHANGELOG.md", first, "0.2.0")).toThrow("holds no section");
  });
});

const git = (cwd: string, ...args: string[]) => {
  const child = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim();
};

const write = (directory: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
  writeFileSync(path.join(directory, file), text);
};

const runCheck = async (name: string, title: string, change: (directory: string) => void, { executable, base: setup }: { readonly executable?: string; readonly base?: (directory: string) => void } = {}) => {
  const directory = path.join(scratch, name);
  mkdirSync(directory);
  git(directory, "init", "-q", "-b", "main");
  write(directory, "apps/desktop/src-tauri/tauri.conf.json", '{"version":"0.1.0"}\n');
  write(directory, "apps/desktop/CHANGELOG.md", header);
  write(directory, "apps/engine/src/main.ts", "export {};\n");
  setup?.(directory);
  git(directory, "add", ".");
  git(directory, "commit", "-q", "-m", "base");
  const base = git(directory, "rev-parse", "HEAD");
  change(directory);
  git(directory, "add", ".");
  if (executable) git(directory, "update-index", "--chmod=+x", executable);
  git(directory, "commit", "-q", "-m", "change");
  write(directory, "event.json", JSON.stringify({ pull_request: { number: 80, title, base: { sha: base } } }));
  const child = Bun.spawnSync([process.execPath, script, "check"], { cwd: directory, env: { ...process.env, GITHUB_EVENT_PATH: path.join(directory, "event.json") } });
  return { exitCode: child.exitCode, output: `${child.stdout.toString()}${child.stderr.toString()}` };
};

describe("the check command", () => {
  test("passes a fix with its fragment", async () => {
    const result = await runCheck("pass", "fix(engine): Keep the lock", (directory) => {
      write(directory, "apps/engine/src/main.ts", "export const lock = 1;\n");
      write(directory, "changelog.d/desktop/80.fix.md", "The engine keeps its lock.\n");
    });
    expect(result).toEqual({ exitCode: 0, output: "changelog ok: changelog.d/desktop/80.fix.md\n" });
  });

  test("fails a fix without its fragment", async () => {
    const result = await runCheck("missing", "fix(engine): Keep the lock", (directory) => write(directory, "apps/engine/src/main.ts", "export const lock = 1;\n"));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("adds changelog.d/desktop/80.fix.md");
  });

  test("fails an executable fragment", async () => {
    const result = await runCheck("mode", "fix(engine): Keep the lock", (directory) => {
      write(directory, "apps/engine/src/main.ts", "export const lock = 1;\n");
      write(directory, "changelog.d/desktop/80.fix.md", "The engine keeps its lock.\n");
    }, { executable: "changelog.d/desktop/80.fix.md" });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("make the fragment a regular file");
  });

  const pending = (directory: string) => write(directory, "changelog.d/desktop/79.fix.md", "The engine keeps its lock.\n");
  const folded = `${header}\n## [0.1.0] - 2026-12-05\n\n### Fixed\n\n- The engine keeps its lock. ([#79](https://github.com/ownmcp/ownmcp/pull/79) by @stickerdaniel)\n\n[0.1.0]: https://github.com/ownmcp/ownmcp/releases/tag/v0.1.0\n`;

  test("passes the first release that folds every fragment", async () => {
    const result = await runCheck("first-release", "chore(release): Release 0.1.0", (directory) => {
      rmSync(path.join(directory, "changelog.d"), { recursive: true });
      write(directory, "apps/desktop/CHANGELOG.md", folded);
    }, { base: pending });
    expect(result).toEqual({ exitCode: 0, output: "changelog ok: no fragment needed\n" });
  });

  test("fails a version bump that leaves fragments unfolded", async () => {
    const result = await runCheck("bump", "chore(release): Release 0.2.0", (directory) => write(directory, "apps/desktop/src-tauri/tauri.conf.json", '{"version":"0.2.0"}\n'), { base: pending });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("leaves 79.fix.md in changelog.d/desktop");
    expect(result.output).toContain("holds no section ## [0.2.0]");
  });

  const entry79 = "- The engine keeps its lock. ([#79](https://github.com/ownmcp/ownmcp/pull/79) by @stickerdaniel)";
  test.each([
    ["the same group", `### Fixed\n\n${entry79}\n${entry79}\n`],
    ["another group", `### Added\n\n${entry79}\n\n### Fixed\n\n${entry79}\n`],
    ["a second credit", `### Fixed\n\n${entry79} ([#78](https://github.com/ownmcp/ownmcp/pull/78) by @stickerdaniel)\n`],
    ["a repeated credit", `### Fixed\n\n${entry79} ([#79](https://github.com/ownmcp/ownmcp/pull/79) by @stickerdaniel)\n`],
    ["an entry of a pull request without a fragment", `### Fixed\n\n${entry79}\n- Another change. ([#78](https://github.com/ownmcp/ownmcp/pull/78) by @stickerdaniel)\n`],
  ])("fails a version bump that adds an entry in %s", async (name, groups) => {
    const result = await runCheck(`extra-${name.replaceAll(" ", "-")}`, "chore(release): Release 0.2.0", (directory) => {
      rmSync(path.join(directory, "changelog.d"), { recursive: true });
      write(directory, "apps/desktop/src-tauri/tauri.conf.json", '{"version":"0.2.0"}\n');
      write(directory, "apps/desktop/CHANGELOG.md", `${header}\n## [0.2.0] - 2026-12-05\n\n${groups}`);
    }, { base: pending });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("matches no fragment that this bump folds");
  });

  test("fails a version bump that drops a fragment for another entry", async () => {
    const result = await runCheck("dropped", "chore(release): Release 0.2.0", (directory) => {
      rmSync(path.join(directory, "changelog.d"), { recursive: true });
      write(directory, "apps/desktop/src-tauri/tauri.conf.json", '{"version":"0.2.0"}\n');
      write(directory, "apps/desktop/CHANGELOG.md", `${header}\n## [0.2.0] - 2026-12-05\n\n### Fixed\n\n- Unrelated change. ([#80](https://github.com/ownmcp/ownmcp/pull/80) by @stickerdaniel)\n`);
    }, { base: pending });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("lacks the entry of pull request 79 under Fixed");
  });

  test("fails a hand-written entry over 90 characters", async () => {
    const result = await runCheck("entry", "docs(changelog): Reword an entry", (directory) => write(directory, "apps/desktop/CHANGELOG.md", `${header}\n## [0.1.0] - 2026-12-05\n\n### Fixed\n\n- ${sentence(91)}\n`));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("has 91 characters");
  });
});
