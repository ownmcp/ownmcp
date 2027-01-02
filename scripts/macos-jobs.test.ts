import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { field, isObject } from "./github.ts";
import { macosPackages, macosTests, packageJobs } from "./main-packages.ts";
import { cacheRequest } from "./tested-trees.ts";

const workflows = new URL("../.github/workflows/", import.meta.url);
const packageGate = "${{ !cancelled() && needs.inputs.outputs.macos != 'false' && (github.event_name != 'pull_request' || needs.inputs.result == 'success' && github.event.pull_request.head.repo.full_name == github.repository && startsWith(github.head_ref, 'train/')) }}";

const runnersOf = (called: string) =>
  called === "./.github/workflows/ci.yml" ? "the runners of ci.yml" : called.startsWith("stickerdaniel/release-captain/.github/workflows/release-pr.yml@") ? "ubuntu-latest" : undefined;

const macosJobs = async () => {
  const names = (await readdir(workflows)).filter((name) => name.endsWith(".yml")).sort();
  const found = await Promise.all(
    names.map(async (workflow) => {
      const parsed: unknown = Bun.YAML.parse(await Bun.file(new URL(workflow, workflows)).text());
      const on = field(parsed, "on");
      const jobs = field(parsed, "jobs");
      if (!isObject(on) || !("pull_request" in on || "pull_request_target" in on) || !isObject(jobs)) return [];
      return Object.values(jobs).flatMap((job) => {
        const system = field(job, "runs-on") ?? runnersOf(String(field(job, "uses")));
        if (typeof system !== "string" || system.includes("${{")) throw new Error(`${workflow} holds a job without a literal runner.`);
        return system.includes("macos") ? [{ workflow, name: field(job, "name"), needs: field(job, "needs"), if: field(job, "if") }] : [];
      });
    }),
  );
  return found.flat();
};

test("a pull request starts macOS jobs only as a train, and the package jobs only through the gate on the package inputs", async () => {
  expect(await macosJobs()).toEqual([
    { workflow: "ci.yml", name: "platform macos-latest", needs: undefined, if: "inputs.platform" },
    { workflow: "ci.yml", name: "recorder macos-latest", needs: undefined, if: "inputs.platform && inputs.request == 1" },
    { workflow: "coherence.yml", name: "coherence macos-latest", needs: undefined, if: "github.event_name != 'pull_request'" },
    { workflow: "release.yml", name: "package macos-latest", needs: "inputs", if: packageGate },
    { workflow: "release.yml", name: "update drill macos-latest", needs: "inputs", if: packageGate.replace("${{ ", "${{ !inputs.production && ") },
  ]);
});

test("the report on main counts exactly the macOS jobs of release.yml", async () => {
  const jobs = (await macosJobs()).filter(({ workflow }) => workflow === "release.yml");
  expect(jobs.map(({ name }) => name)).toEqual([...packageJobs]);
});

test("the report on main counts exactly the macOS jobs of ci.yml that platform.yml starts", async () => {
  const jobs = (await macosJobs()).filter(({ workflow }) => workflow === "ci.yml");
  expect(jobs.map(({ name }) => `platform / ${String(name)}`)).toEqual([...macosTests.jobs]);
});

const heardBy = async (file: string, types = ["completed"]): Promise<readonly string[]> => {
  const started = field(field(Bun.YAML.parse(await Bun.file(new URL(file, workflows)).text()), "on"), "workflow_run");
  const names = field(started, "workflows");
  if (!Array.isArray(names)) throw new Error(`${file} starts after no workflow.`);
  expect(field(started, "types")).toEqual(types);
  return names.map(String).sort();
};

test("a lost job gets its next try in each workflow with jobs that the verdict counts", async () => {
  expect(await heardBy("retry.yml")).toEqual((await heardBy("required.yml", ["requested", "in_progress", "completed"])).filter((name) => name !== "dependency review"));
});

test("the report on main starts after each workflow that it counts, and each has a nightly run", async () => {
  const counted = await Promise.all([macosPackages, macosTests].map(async ({ workflow }): Promise<unknown> => Bun.YAML.parse(await Bun.file(new URL(workflow, workflows)).text())));
  expect(await heardBy("main-packages.yml")).toEqual(counted.map((workflow) => String(field(workflow, "name"))).sort());
  for (const workflow of counted) {
    expect(field(workflow, "on")).toMatchObject({ push: { branches: ["main"] }, schedule: [{ cron: expect.any(String) }] });
    expect(field(workflow, "on")).toHaveProperty("workflow_dispatch");
  }
});

test("only platform.yml calls ci.yml, and only after the job that knows a train and a tested tree", async () => {
  const names = (await readdir(workflows)).filter((name) => name.endsWith(".yml"));
  const called = await Promise.all(
    names.map(async (workflow) => {
      const jobs = field(Bun.YAML.parse(await Bun.file(new URL(workflow, workflows)).text()), "jobs");
      return isObject(jobs) ? Object.values(jobs).flatMap((job) => (field(job, "uses") !== "./.github/workflows/ci.yml" ? [] : [{ workflow, needs: field(job, "needs"), uses: field(job, "uses"), with: field(job, "with"), permissions: field(job, "permissions") }])) : [];
    }),
  );
  const call = (inputs: object) => ({ workflow: "platform.yml", needs: "tested", uses: "./.github/workflows/ci.yml", with: { platform: true, ...inputs }, permissions: { actions: "read", contents: "read" } });
  expect(called.flat()).toEqual([call({}), call({ request: 2 }), call({ request: 3 })]);
});

test("only a train asks for a second and a third Mac", async () => {
  const jobs = field(Bun.YAML.parse(await Bun.file(new URL("platform.yml", workflows)).text()), "jobs");
  expect([field(jobs, "platform_2"), field(jobs, "platform_3")].map((job) => [field(job, "name"), field(job, "if")])).toEqual([
    ["platform 2", "github.event_name == 'pull_request'"],
    ["platform 3", "github.event_name == 'pull_request'"],
  ]);
  expect(String(field(field(jobs, "tested"), "if"))).toContain("startsWith(github.head_ref, 'train/')");
});

test("a Mac that leaves the test runs no other step", async () => {
  const steps = field(field(field(Bun.YAML.parse(await Bun.file(new URL("ci.yml", workflows)).text()), "jobs"), "platform_macos"), "steps");
  const [first, ...later] = Array.isArray(steps) ? steps : [];
  expect([field(first, "name"), field(first, "if")]).toEqual(["Leave the test to the first Mac", undefined]);
  const afterRed = later.map((step) => String(field(step, "if"))).filter((condition) => /\b(?:always|cancelled|failure|success)\(\)/iu.test(condition));
  expect(afterRed.length).toBeGreaterThan(0);
  for (const condition of afterRed) expect(condition).toMatch(/^(?:\$\{\{ )?[^|]+ && env\.LEFT_THE_TEST != 'true'(?: \}\})?$/u);
});

test("the macOS job asks main to fill each cache that it restores", async () => {
  const steps = field(field(field(Bun.YAML.parse(await Bun.file(new URL("ci.yml", workflows)).text()), "jobs"), "platform_macos"), "steps");
  if (!Array.isArray(steps)) throw new Error("The macOS job holds no steps.");
  const restored = steps.filter((step) => String(field(step, "uses")).startsWith("actions/cache/restore@")).map((step) => `steps.${String(field(step, "id"))}.outputs.cache-hit != 'true'`);
  const request = steps.find((step) => field(step, "name") === cacheRequest);
  expect(restored.length).toBeGreaterThan(0);
  const [, asked] = /^env\.TAKES_THE_SUITES != 'true' && \((.*)\)$/u.exec(String(field(request, "if"))) ?? [];
  expect(asked?.split(" || ").sort()).toEqual(restored.sort());
});

test("a new push replaces the run of a pull request, and no other run replaces the push of a commit", async () => {
  const group = String(field(field(Bun.YAML.parse(await Bun.file(new URL("ci.yml", workflows)).text()), "concurrency"), "group"));
  const parts = [...group.matchAll(/\$\{\{(.*?)\}\}/gu)].map(([, part]) => part);
  const of = (event_name: string, run_id: number, number?: number, run_attempt = 1, request?: number) => new Function("github", "inputs", `return [${parts.join(",")}].join("-");`)({ workflow: "platform", event_name, run_id, run_attempt, sha: "a", event: { pull_request: { number } } }, { request });
  expect(of("pull_request", 1, 440)).toBe(of("pull_request", 2, 440));
  expect(of("pull_request", 1, 440)).not.toBe(of("pull_request", 2, 441));
  expect(new Set([of("push", 1), of("schedule", 2), of("workflow_dispatch", 3), of("pull_request", 4, 440), of("pull_request", 4, 440, 2)]).size).toBe(5);
  expect(new Set([1, 2, 3].map((request) => of("pull_request", 1, 440, 1, request))).size).toBe(3);
  expect(of("pull_request", 1, 440, 1, 2)).toBe(of("pull_request", 2, 440, 1, 2));
});

const chromeSteps = /chrome-stable\.sh offline|e2e:(?:browser|executor|reader|runner|recorder|sign-in|press|fixture)|coherence\/coherence\.ts/gu;

test("a macOS job keeps Chrome off the internet before its Chrome suites, and never for the comparison with an ordinary Chrome", async () => {
  const names = (await readdir(workflows)).filter((name) => name.endsWith(".yml")).sort();
  const found = await Promise.all(
    names.map(async (workflow) => {
      const jobs = field(Bun.YAML.parse(await Bun.file(new URL(workflow, workflows)).text()), "jobs");
      return Object.values(isObject(jobs) ? jobs : {}).flatMap((job) => {
        const steps = field(job, "steps");
        const runs = Array.isArray(steps) ? steps.map((step) => String(field(step, "run") ?? "")) : [];
        const chrome = [...new Set(runs.join("\n").match(chromeSteps) ?? [])];
        return String(field(job, "runs-on")).includes("macos") && chrome.length > 0 ? [{ name: field(job, "name"), chrome }] : [];
      });
    }),
  );
  expect(found.flat()).toEqual([
    { name: "platform macos-latest", chrome: ["chrome-stable.sh offline", "e2e:browser", "e2e:reader", "e2e:fixture"] },
    { name: "recorder macos-latest", chrome: ["chrome-stable.sh offline", "e2e:runner", "e2e:recorder", "e2e:executor", "e2e:sign-in", "e2e:press"] },
    { name: "coherence macos-latest", chrome: ["coherence/coherence.ts"] },
  ]);
});

test.each(["recorder ubuntu-latest", "recorder windows-latest", "recorder macos-latest"])("the job %s runs the tests of the runner, of the recorder, of the executor, of the sign-in window and of the presses", async (name) => {
  const jobs = field(Bun.YAML.parse(await Bun.file(new URL("ci.yml", workflows)).text()), "jobs");
  const steps = field(Object.values(isObject(jobs) ? jobs : {}).find((job) => field(job, "name") === name), "steps");
  const suites = (Array.isArray(steps) ? steps : []).filter((step) => String(field(step, "run")).includes("bun run e2e:"));
  const scripts = (step: unknown) => [...new Set([...String(field(step, "run")).matchAll(/bun run (e2e:[a-z-]+)/gu)].map(([, script]) => script))];
  expect(suites.map((step) => [scripts(step), field(step, "if"), field(step, "continue-on-error")])).toEqual(["e2e:runner", "e2e:recorder", "e2e:executor", "e2e:sign-in", "e2e:press"].map((suite) => [[suite], undefined, undefined]));
});

test("each file with browser tests for a suite of its own runs in exactly one suite", async () => {
  const folder = new URL("../packages/browser/test/", import.meta.url);
  const named = (await Promise.all(["package.json", ".github/gnome-keyring.sh", "apps/engine/test/fixture-run.ts"].map((file) => Bun.file(new URL(`../${file}`, import.meta.url)).text()))).join("\n");
  const files = (await readdir(folder)).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
  const suites = (await Promise.all(files.map(async (name) => (/^(?:test|describe)[.(]/mu.test(await Bun.file(new URL(name, folder)).text()) ? [name] : [])))).flat();
  expect(suites).toContain("sign-in.ts");
  expect(suites.filter((name) => named.split(`packages/browser/test/${name}`).length !== 2)).toEqual([]);
});
