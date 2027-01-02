import { expect, test } from "bun:test";
import { field, isObject } from "./github.ts";
import { packageJobs } from "./main-packages.ts";
import { ci, packages } from "./required.ts";
import { memberPrefix, trainPrefix } from "./train-merges.ts";

const jobsOf = async (file: string) => {
  const jobs = field(Bun.YAML.parse(await Bun.file(new URL(`../.github/workflows/${file}`, import.meta.url)).text()), "jobs");
  if (!isObject(jobs)) throw new Error(`${file} holds no jobs.`);
  return Object.entries(jobs);
};
type Pull = { readonly repository: string; readonly branch: string };
type Needed = { readonly result: string; readonly outputs: { readonly macos?: string; readonly caches?: string } };
const changed: Needed = { result: "success", outputs: { macos: "true" } };
const runs = (condition: unknown, event: string, pull: Pull | undefined, needed: Needed, platform?: boolean, request?: number): boolean => {
  if (condition === undefined) return true;
  const github = { event_name: event, repository: "ownmcp/ownmcp", head_ref: pull?.branch ?? "", event: { pull_request: { head: { repo: { full_name: pull?.repository } } } } };
  const source = String(condition).replace(/^\$\{\{|\}\}$/gu, "");
  return Boolean(new Function("github", "needs", "inputs", "startsWith", "cancelled", `return (${source});`)(github, { inputs: needed, tested: needed }, { platform, request }, (text: string, start: string) => text.toLowerCase().startsWith(start.toLowerCase()), () => false));
};
const started = async (file: string, event: string, pull?: Pull, needed = changed, platform?: boolean, request?: number): Promise<readonly string[]> => {
  const jobs = await jobsOf(file);
  const on = new Set<string>();
  for (const [key, job] of jobs) {
    const needs = field(job, "needs");
    const given = typeof needs === "string" && !on.has(needs) ? { result: "skipped", outputs: {} } : needed;
    if (runs(field(job, "if"), event, pull, given, platform, request) && (typeof needs !== "string" || (on.has(needs) && given.result === "success") || String(field(job, "if")).includes("cancelled()"))) on.add(key);
  }
  return jobs.filter(([key]) => on.has(key)).map(([, job]) => String(field(job, "name")));
};
const here = "ownmcp/ownmcp";
const everyJob = ci.jobs;
const withoutMac = everyJob.filter((name) => !name.includes("macos"));

test.each([
  ["ci.yml", `${memberPrefix}log`],
  ["release.yml", `${memberPrefix}log`],
  ["ci.yml", "Member/log"],
  ["release.yml", "Member/log"],
  ["platform.yml", `${memberPrefix}log`],
])("a member starts no job of %s on the branch %s", async (file, branch) => {
  expect(await started(file, "pull_request", { repository: here, branch })).toEqual([]);
});

test.each([
  ["a train", { repository: here, branch: `${trainPrefix}1` }, withoutMac],
  ["another branch", { repository: here, branch: "fix/log" }, withoutMac],
  ["a branch that only holds the prefix", { repository: here, branch: `fix/${memberPrefix}log` }, withoutMac],
  ["a fork with the prefix", { repository: "fork/ownmcp", branch: `${memberPrefix}log` }, withoutMac],
])("%s starts its jobs of ci.yml", async (_, pull, expected) => {
  expect([...(await started("ci.yml", "pull_request", pull))].sort()).toEqual([...expected].sort());
});

test("a push to main starts every job of ci.yml except macOS", async () => {
  expect([...(await started("ci.yml", "push"))].sort()).toEqual([...withoutMac].sort());
});

test.each<[string, string, Pull | undefined]>([
  ["a push", "push", undefined],
  ["the nightly run", "schedule", undefined],
  ["a train", "pull_request", { repository: here, branch: `${trainPrefix}1` }],
])("%s starts only macOS when platform.yml calls ci.yml", async (_, event, pull) => {
  expect(await started("ci.yml", event, pull, changed, true, 1)).toEqual(["platform macos-latest", "recorder macos-latest"]);
});

test.each([0, 2, 3])("request %d for a Mac starts no second recorder", async (request) => {
  expect(await started("ci.yml", "pull_request", { repository: here, branch: `${trainPrefix}1` }, changed, true, request)).toEqual(["platform macos-latest"]);
});

test.each<[string, string, Pull | undefined, Needed, readonly string[]]>([
  ["a train", "pull_request", { repository: here, branch: `${trainPrefix}1` }, changed, ["tested tree", "platform", "platform 2", "platform 3"]],
  ["a train on an old main", "pull_request", { repository: here, branch: `${trainPrefix}1` }, { result: "failure", outputs: {} }, ["tested tree"]],
  ["a train in a fork", "pull_request", { repository: "fork/ownmcp", branch: `${trainPrefix}1` }, changed, []],
  ["another branch", "pull_request", { repository: here, branch: "fix/log" }, changed, []],
  ["a push of an untested tree", "push", undefined, changed, ["tested tree", "platform"]],
  ["a push of a tested tree", "push", undefined, { result: "success", outputs: { macos: "false" } }, ["tested tree"]],
  ["a push of a tested tree without its caches", "push", undefined, { result: "success", outputs: { macos: "false", caches: "true" } }, ["tested tree", "platform / caches"]],
  ["a train that asks for caches", "pull_request", { repository: here, branch: `${trainPrefix}1` }, { result: "success", outputs: { macos: "true", caches: "true" } }, ["tested tree", "platform", "platform 2", "platform 3"]],
  ["a push without a decision", "push", undefined, { result: "failure", outputs: {} }, ["tested tree", "platform"]],
  ["the nightly run", "schedule", undefined, changed, ["tested tree", "platform"]],
])("%s starts its jobs of platform.yml", async (_, event, pull, needed, expected) => {
  expect(await started("platform.yml", event, pull, needed)).toEqual([...expected]);
});

const everyPackage = packages.jobs;
const macosPackages = everyPackage.filter((name) => name.endsWith("macos-latest"));

test.each<[string, string, Pull | undefined, readonly string[]]>([
  ["a train", "pull_request", { repository: here, branch: `${trainPrefix}1` }, everyPackage],
  ["another branch", "pull_request", { repository: here, branch: "fix/log" }, everyPackage.filter((name) => !macosPackages.includes(name))],
  ["a fork with the prefix of a member", "pull_request", { repository: "fork/ownmcp", branch: `${memberPrefix}log` }, everyPackage.filter((name) => !macosPackages.includes(name))],
  ["the nightly run", "schedule", undefined, everyPackage],
  ["a push to main", "push", undefined, ["macOS package inputs", ...macosPackages]],
])("%s starts its jobs of release.yml", async (_, event, pull, expected) => {
  expect([...(await started("release.yml", event, pull))].sort()).toEqual([...expected].sort());
});

test.each<[string, string, Pull | undefined, Needed, readonly string[]]>([
  ["a push of a tested tree", "push", undefined, { result: "success", outputs: { macos: "false" } }, []],
  ["a push of an untested tree", "push", undefined, { result: "success", outputs: { macos: "true" } }, packageJobs],
  ["a push without a decision", "push", undefined, { result: "failure", outputs: {} }, packageJobs],
  ["the nightly run", "schedule", undefined, { result: "success", outputs: { macos: "true" } }, packageJobs],
  ["a train that changes the packages", "pull_request", { repository: here, branch: `${trainPrefix}1` }, { result: "success", outputs: { macos: "true" } }, packageJobs],
  ["a train that leaves the packages alone", "pull_request", { repository: here, branch: `${trainPrefix}1` }, { result: "success", outputs: { macos: "false" } }, []],
  ["a train on an old main", "pull_request", { repository: here, branch: `${trainPrefix}1` }, { result: "failure", outputs: {} }, []],
  ["another branch", "pull_request", { repository: here, branch: "fix/log" }, { result: "success", outputs: { macos: "true" } }, []],
])("%s starts its macOS packages", async (_, event, pull, inputs, expected) => {
  expect((await started("release.yml", event, pull, inputs)).filter((name) => name.includes("macos-latest"))).toEqual([...expected]);
});
