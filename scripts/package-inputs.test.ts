import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { changedPaths, macosPackageChanged } from "./package-inputs.ts";

const script = new URL("./package-inputs.ts", import.meta.url).pathname;
const repos: string[] = [];
let commits = 0;

afterAll(async () => {
  await Promise.all(repos.map((repo) => rm(repo, { recursive: true, force: true })));
});

type Files = Readonly<Record<string, string | null>>;
type Merge = { readonly repo: string; readonly merge: string; readonly base: string; readonly head: string };

const write = async (repo: string, files: Files) => {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) await $`git rm -q -- ${path}`.cwd(repo);
    else await Bun.write(join(repo, path), text);
  }
  await $`git add -A`.cwd(repo);
  await $`git commit -q --allow-empty -m ${`change ${++commits}`}`.cwd(repo);
  return (await $`git rev-parse HEAD`.cwd(repo).text()).trim();
};

const start: Files = {
  "apps/desktop/src-tauri/src/main.rs": "fn main() {}\n",
  "apps/engine/src/index.ts": "export {};\n",
  "bun.lock": "{}\n",
  "packages/sqlcipher/build.ts": "export {};\n",
  "packages/format/package.json": "{}\n",
  "scripts/generate.ts": "export const generate = 1;\n",
  "scripts/required.ts": "export {};\n",
  "README.md": "# OwnMCP\n",
};

const merged = async (topic: Files, onBase: Files = {}, renames: readonly (readonly [string, string])[] = []): Promise<Merge> => {
  const repo = await mkdtemp(join(tmpdir(), "package-inputs-"));
  repos.push(repo);
  await $`git init -q -b main`.cwd(repo);
  await $`git config user.name test && git config user.email test@example.com && git config commit.gpgsign false`.cwd(repo);
  await write(repo, start);
  await $`git checkout -q -b topic`.cwd(repo);
  for (const [from, to] of renames) await $`mkdir -p ${join(repo, to, "..")} && git mv ${from} ${to}`.cwd(repo);
  const head = await write(repo, topic);
  await $`git checkout -q main`.cwd(repo);
  const base = await write(repo, onBase);
  await $`git merge -q --no-ff --no-edit topic`.cwd(repo);
  return { repo, merge: (await $`git rev-parse HEAD`.cwd(repo).text()).trim(), base, head };
};

const classify = async ({ repo, merge, base, head }: Merge) => {
  const result = await $`bun ${script} ${merge} ${base} ${head}`.cwd(repo).nothrow().quiet();
  return { code: result.exitCode, out: result.stdout.toString() };
};

const expectMacos = async (change: Merge, expected: boolean) => {
  expect(await classify(change)).toEqual({ code: 0, out: `macos=${expected}\n` });
};

describe("a merge that changes an input of the macOS packages", () => {
  test.each([
    ["the shell", { "apps/desktop/src-tauri/src/main.rs": "fn main() { }\n" }],
    ["the map from Rust triples to release targets", { "apps/engine/src/version.ts": "export const target = 1;\n" }],
    ["the engine build", { "apps/engine/build.ts": "export const build = 1;\n" }],
    ["an installed test", { "apps/engine/test/installed-store.ts": "export const store = 1;\n" }],
    ["the lock", { "bun.lock": "{ }\n" }],
    ["a build input", { "packages/sqlcipher/build.ts": "export const build = 1;\n" }],
    ["an indirect dependency", { "packages/format/package.json": '{"version":"1.0.0"}\n', "bun.lock": '{"version":1}\n' }],
    ["a script next to a CI change", { "scripts/required.ts": "export const a = 1;\n", "scripts/release/sign.ts": "export {};\n" }],
    ["the release workflow", { ".github/workflows/release.yml": "name: release\n" }],
    ["the Cargo configuration of the repository", { ".cargo/config.toml": "[build]\n" }],
    ["the Cargo configuration of the shell", { "apps/desktop/.cargo/config.toml": "[build]\n" }],
  ])("packages on a change of %s", async (_, files) => {
    await expectMacos(await merged(files), true);
  });

  test("packages on a rename from a script into the shell", async () => {
    await expectMacos(await merged({}, {}, [["scripts/generate.ts", "apps/desktop/crates/generate.ts"]]), true);
  });

  test("packages on a rename from SQLCipher into scripts", async () => {
    await expectMacos(await merged({}, {}, [["packages/sqlcipher/build.ts", "scripts/index.ts"]]), true);
  });

  test("packages when the base moved a script into the shell and the topic edited it", async () => {
    const repo = await mkdtemp(join(tmpdir(), "package-inputs-"));
    repos.push(repo);
    await $`git init -q -b main`.cwd(repo);
    await $`git config user.name test && git config user.email test@example.com && git config commit.gpgsign false`.cwd(repo);
    await write(repo, start);
    await $`git checkout -q -b topic`.cwd(repo);
    const head = await write(repo, { "scripts/generate.ts": "export const generate = 2;\n" });
    await $`git checkout -q main && mkdir -p apps/desktop/crates && git mv scripts/generate.ts apps/desktop/crates/generate.ts`.cwd(repo);
    const base = await write(repo, {});
    await $`git merge -q --no-ff --no-edit topic`.cwd(repo);
    const merge = (await $`git rev-parse HEAD`.cwd(repo).text()).trim();
    expect(await Bun.file(join(repo, "apps/desktop/crates/generate.ts")).text()).toBe("export const generate = 2;\n");
    await expectMacos({ repo, merge, base, head }, true);
  });
});

describe("a merge outside the inputs of the macOS packages", () => {
  test.each([
    ["the interface", ["apps/desktop/src/routes/index.tsx"]],
    ["the engine", ["apps/engine/src/index.ts"]],
    ["a package manifest without the lock", ["packages/format/package.json"]],
    ["the verdict script", ["scripts/required.test.ts", "scripts/required.ts"]],
    ["the contribution guide and a test", ["CONTRIBUTING.md", "scripts/target-events.test.ts"]],
    ["the ci workflow", [".github/workflows/ci.yml"]],
    ["workflow pins and renovate", [".github/workflows/actions.lock", ".github/workflows/ci.yml", ".github/workflows/labels.yml", ".github/workflows/metadata.yml", ".github/workflows/rendered-media.yml", "renovate.json"]],
    ["the expected settings", [".github/expected-settings.json"]],
    ["the verdict workflow", [".github/workflows/required.yml", "scripts/required.test.ts", "scripts/required.ts"]],
    ["the retry workflow", [".github/workflows/actions.lock", ".github/workflows/ci.yml", ".github/workflows/retry.yml", "scripts/acquisition.test.ts", "scripts/acquisition.ts"]],
    ["a changelog fragment and the readme", ["changelog.d/desktop/1.fix.md", "README.md", ".github/CODEOWNERS"]],
  ])("skips packaging on a change of %s", async (_, paths) => {
    await expectMacos(await merged(Object.fromEntries(paths.map((path) => [path, `${path}\n`]))), false);
  });

  test("skips packaging when the base changed a package input the topic did not touch", async () => {
    await expectMacos(await merged({ "scripts/required.ts": "export const a = 1;\n" }, { "bun.lock": "{ }\n" }), false);
  });
});

describe("a merge the classifier cannot read", () => {
  test("packages on an empty merge", async () => {
    await expectMacos(await merged({}), true);
  });

  test("fails when the checkout is not the named merge", async () => {
    const change = await merged({ "scripts/required.ts": "export const a = 1;\n" });
    expect((await classify({ ...change, merge: change.head })).code).not.toBe(0);
  });

  test("fails when the first parent is not the named base", async () => {
    const change = await merged({ "scripts/required.ts": "export const a = 1;\n" });
    const result = await classify({ ...change, base: change.head });
    expect(result).toMatchObject({ out: "" });
    expect(result.code).not.toBe(0);
  });

  test("fails when the commit has one parent", async () => {
    const change = await merged({ "scripts/required.ts": "export const a = 1;\n" });
    await $`git reset -q --hard ${change.head}`.cwd(change.repo);
    const result = await classify({ ...change, merge: change.head, base: change.base });
    expect(result.code).not.toBe(0);
  });

  test("fails when git cannot read the merge", async () => {
    const change = await merged({ "scripts/required.ts": "export const a = 1;\n" });
    expect((await classify({ ...change, merge: "0".repeat(40) })).code).not.toBe(0);
  });

  test.each([
    ["an unknown status", "X\0scripts/a.ts\0"],
    ["a rename with one path", "R100\0scripts/a.ts\0"],
    ["a path with a newline", "M\0scripts/a\nb.ts\0"],
    ["an empty path", "M\0\0"],
    ["no record", ""],
  ])("packages on %s", (_, nameStatus) => {
    expect(changedPaths(nameStatus)).toBeUndefined();
    expect(macosPackageChanged(nameStatus)).toBe(true);
  });

  test("counts every script the release workflow runs on macOS as an input", async () => {
    const release = await Bun.file(new URL("../.github/workflows/release.yml", import.meta.url)).text();
    const scripts = [...new Set([...release.matchAll(/\bbun (scripts\/[^\s"']+)/gu)].map(([, path]) => path!))].filter((path) => path !== "scripts/apt-sources.ts");
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.filter((path) => !macosPackageChanged(`M\0${path}\0`))).toEqual([]);
  });

  test("reads both paths of a rename and a copy", () => {
    expect(changedPaths("R087\0scripts/a.ts\0apps/a.ts\0C100\0scripts/b.ts\0README.md\0M\0renovate.json\0")).toEqual(["scripts/a.ts", "apps/a.ts", "scripts/b.ts", "README.md", "renovate.json"]);
  });
});
