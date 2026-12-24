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
type Inputs = { readonly result: string; readonly outputs: { readonly macos?: string } };
const changed: Inputs = { result: "success", outputs: { macos: "true" } };
const runs = (condition: unknown, event: string, pull: Pull | undefined, inputs: Inputs): boolean => {
  if (condition === undefined) return true;
  const github = { event_name: event, repository: "ownmcp/ownmcp", head_ref: pull?.branch ?? "", event: { pull_request: { head: { repo: { full_name: pull?.repository } } } } };
  const source = String(condition).replace(/^\$\{\{|\}\}$/gu, "");
  return Boolean(new Function("github", "needs", "startsWith", "cancelled", `return (${source});`)(github, { inputs }, (text: string, start: string) => text.toLowerCase().startsWith(start.toLowerCase()), () => false));
};
const started = async (file: string, event: string, pull?: Pull, inputs = changed): Promise<readonly string[]> => {
  const jobs = await jobsOf(file);
  const on = new Set<string>();
  for (const [key, job] of jobs) {
    const needs = field(job, "needs");
    if (runs(field(job, "if"), event, pull, inputs) && (typeof needs !== "string" || on.has(needs) || String(field(job, "if")).includes("cancelled()"))) on.add(key);
  }
  return jobs.filter(([key]) => on.has(key)).map(([, job]) => String(field(job, "name")));
};
const here = "ownmcp/ownmcp";
const [everyJob] = ci.shapes;
const withoutMac = everyJob.filter((name) => !name.includes("macos"));

test.each([
  ["ci.yml", `${memberPrefix}log`],
  ["release.yml", `${memberPrefix}log`],
  ["ci.yml", "Member/log"],
  ["release.yml", "Member/log"],
])("a member starts no job of %s on the branch %s", async (file, branch) => {
  expect(await started(file, "pull_request", { repository: here, branch })).toEqual([]);
});

test.each([
  ["a train", { repository: here, branch: `${trainPrefix}1` }, everyJob],
  ["another branch", { repository: here, branch: "fix/log" }, withoutMac],
  ["a branch that only holds the prefix", { repository: here, branch: `fix/${memberPrefix}log` }, withoutMac],
  ["a fork with the prefix", { repository: "fork/ownmcp", branch: `${memberPrefix}log` }, withoutMac],
])("%s starts its jobs of ci.yml", async (_, pull, expected) => {
  expect([...(await started("ci.yml", "pull_request", pull))].sort()).toEqual([...expected].sort());
});

test("a push to main starts every job of ci.yml", async () => {
  expect([...(await started("ci.yml", "push"))].sort()).toEqual([...everyJob].sort());
});

const [everyPackage] = packages.shapes;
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

test.each<[string, string, Pull | undefined, Inputs, readonly string[]]>([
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
