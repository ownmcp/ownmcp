import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { field, isObject } from "./github.ts";
import { changedPaths, macosPackageChanged } from "./package-inputs.ts";

const script = join(import.meta.dir, "package-inputs.ts");
const repos: string[] = [];
let commits = 0;

afterAll(async () => {
  await Promise.all(repos.map((repo) => rm(repo, { recursive: true, force: true })));
});

type Files = Readonly<Record<string, string | null>>;
type Merge = { readonly repo: string; readonly merge: string; readonly head: string };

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
  await $`git config user.name test && git config user.email test@example.com && git config commit.gpgsign false && git config core.autocrlf false`.cwd(repo);
  await write(repo, start);
  await $`git checkout -q -b topic`.cwd(repo);
  for (const [from, to] of renames) await $`mkdir -p ${join(repo, to, "..")} && git mv ${from} ${to}`.cwd(repo);
  const head = await write(repo, topic);
  await $`git checkout -q main`.cwd(repo);
  await write(repo, onBase);
  await $`git merge -q --no-ff --no-edit topic`.cwd(repo);
  return { repo, merge: (await $`git rev-parse HEAD`.cwd(repo).text()).trim(), head };
};

const classify = async ({ repo, merge, head }: Merge) => {
  const result = await $`bun ${script} ${merge} ${head}`.cwd(repo).nothrow().quiet();
  return { code: result.exitCode, out: result.stdout.toString() };
};

const expectMacos = async (change: Merge, expected: boolean) => {
  expect(await classify(change)).toEqual({ code: 0, out: `macos=${expected}\n` });
};

const root = join(import.meta.dir, "..");

const releaseJobs = async () => field(Bun.YAML.parse(await Bun.file(join(root, ".github/workflows/release.yml")).text()), "jobs");

const runInputsStep = async (repo: string, event: Readonly<Record<string, string>>) => {
  const steps = field(field(await releaseJobs(), "inputs"), "steps");
  const step = Array.isArray(steps) ? steps.find((entry) => String(field(entry, "run")).includes("package-inputs.ts")) : undefined;
  const named = field(step, "env");
  if (!isObject(named)) throw new Error("The job inputs has no step that runs package-inputs.ts.");
  const env = Object.fromEntries(Object.entries(named).map(([name, value]) => [name, event[String(value).replace(/^\$\{\{ (.+) \}\}$/u, "$1")]]));
  await Bun.write(join(repo, "scripts/package-inputs.ts"), Bun.file(script));
  const result = await $`bash -eo pipefail -c ${String(field(step, "run"))}`.cwd(repo).env({ ...process.env, ...env, GITHUB_OUTPUT: "/dev/null" }).nothrow().quiet();
  return { code: result.exitCode, out: result.stdout.toString() };
};

const pathsOfMacosSteps = async (): Promise<readonly string[]> => {
  const jobs = await releaseJobs();
  const scripts = field(await Bun.file(join(root, "package.json")).json(), "scripts");
  const tracked = (await $`git ls-files -z`.cwd(root).text()).split("\0").filter(Boolean);
  if (!isObject(jobs)) throw new Error("release.yml holds no jobs.");
  const steps = Object.values(jobs).flatMap((job): readonly unknown[] => {
    const found = field(job, "steps");
    return String(field(job, "runs-on")).includes("macos") && Array.isArray(found) ? found : [];
  });
  const named = steps.flatMap((step) => {
    if (/runner\.os == '(?:Linux|Windows)'/u.test(String(field(step, "if")))) return [];
    const run = String(field(step, "run") ?? "").replaceAll(/\bcd \S+/gu, "");
    const called = [...run.matchAll(/\bbun run ([\w:-]+)/gu)].map(([, name]) => String(field(scripts, name!) ?? ""));
    const folder = String(field(step, "working-directory") ?? "");
    return [run, ...called].flatMap((text) => text.match(/[\w.@-]+(?:\/[\w.@-]+)*/gu) ?? []).flatMap((path) => [join(path), join(folder, path)]);
  });
  return [...new Set(named)].flatMap((path) => tracked.filter((file) => file === path || (path.includes("/") && file.startsWith(`${path}/`))));
};

test("no job of the release workflow takes Bun from a cache", async () => {
  const steps = Object.values((await releaseJobs()) ?? {}).flatMap((job) => field(job, "steps")).filter((step) => String(field(step, "uses")).startsWith("oven-sh/setup-bun@"));
  expect(steps.length).toBeGreaterThan(0);
  expect(steps.filter((step) => field(field(step, "with"), "no-cache") !== true)).toEqual([]);
});

describe("a merge that changes an input of the macOS packages", () => {
  test.each([
    ["the shell", { "apps/desktop/src-tauri/src/main.rs": "fn main() { }\n" }],
    ["the map from Rust triples to release targets", { "apps/engine/src/version.ts": "export const target = 1;\n" }],
    ["the engine build", { "apps/engine/build.ts": "export const build = 1;\n" }],
    ["an installed guide", { "docs/guides/local.md": "# Set up\n" }],
    ["an installed test", { "apps/engine/test/installed-store.ts": "export const store = 1;\n" }],
    ["the lock", { "bun.lock": "{ }\n" }],
    ["a build input", { "packages/sqlcipher/build.ts": "export const build = 1;\n" }],
    ["an indirect dependency", { "packages/format/package.json": '{"version":"1.0.0"}\n', "bun.lock": '{"version":1}\n' }],
    ["the rule for a tested tree", { "scripts/tested-trees.ts": "export {};\n" }],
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
    await $`git config user.name test && git config user.email test@example.com && git config commit.gpgsign false && git config core.autocrlf false`.cwd(repo);
    await write(repo, start);
    await $`git checkout -q -b topic`.cwd(repo);
    const head = await write(repo, { "scripts/generate.ts": "export const generate = 2;\n" });
    await $`git checkout -q main && mkdir -p apps/desktop/crates && git mv scripts/generate.ts apps/desktop/crates/generate.ts`.cwd(repo);
    await write(repo, {});
    await $`git merge -q --no-ff --no-edit topic`.cwd(repo);
    const merge = (await $`git rev-parse HEAD`.cwd(repo).text()).trim();
    expect(await Bun.file(join(repo, "apps/desktop/crates/generate.ts")).text()).toBe("export const generate = 2;\n");
    await expectMacos({ repo, merge, head }, true);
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

describe("the release workflow on a pull request", () => {
  test("reads the changes of the merge when its first parent is newer than the base of the event", async () => {
    const { repo, merge, head } = await merged({ "scripts/required.ts": "export const a = 1;\n" }, { "bun.lock": "{ }\n" });
    const event = {
      "github.event_name": "pull_request",
      "github.sha": merge,
      "github.event.pull_request.base.sha": (await $`git rev-parse ${head}^`.cwd(repo).text()).trim(),
      "github.event.pull_request.head.sha": head,
    };
    expect(await runInputsStep(repo, event)).toEqual({ code: 0, out: "macos=false\n" });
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

  test("fails when the second parent is not the named head", async () => {
    const change = await merged({ "scripts/required.ts": "export const a = 1;\n" });
    const result = await classify({ ...change, head: change.merge });
    expect(result).toMatchObject({ out: "" });
    expect(result.code).not.toBe(0);
  });

  test("fails when the commit has one parent", async () => {
    const change = await merged({ "scripts/required.ts": "export const a = 1;\n" });
    await $`git reset -q --hard ${change.head}`.cwd(change.repo);
    const result = await classify({ ...change, merge: change.head });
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

  test("counts every repository path in a macOS step of the release workflow as an input", async () => {
    const paths = await pathsOfMacosSteps();
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => !macosPackageChanged(`M\0${path}\0`))).toEqual([]);
  });

  test("reads both paths of a rename and a copy", () => {
    expect(changedPaths("R087\0scripts/a.ts\0apps/a.ts\0C100\0scripts/b.ts\0README.md\0M\0renovate.json\0")).toEqual(["scripts/a.ts", "apps/a.ts", "scripts/b.ts", "README.md", "renovate.json"]);
  });
});
