import { expect, test } from "bun:test";
import { field, isObject } from "./github.ts";
import { ci } from "./required.ts";
import { memberPrefix, trainPrefix } from "./train-merges.ts";

const jobsOf = async (file: string) => {
  const jobs = field(Bun.YAML.parse(await Bun.file(new URL(`../.github/workflows/${file}`, import.meta.url)).text()), "jobs");
  if (!isObject(jobs)) throw new Error(`${file} holds no jobs.`);
  return Object.entries(jobs);
};
type Pull = { readonly repository: string; readonly branch: string };
const runs = (condition: unknown, event: string, pull?: Pull): boolean => {
  if (condition === undefined) return true;
  const github = { event_name: event, repository: "ownmcp/ownmcp", head_ref: pull?.branch ?? "", event: { pull_request: { head: { repo: { full_name: pull?.repository } } } } };
  const source = String(condition).replace(/^\$\{\{|\}\}$/gu, "");
  return Boolean(new Function("github", "needs", "startsWith", "cancelled", `return (${source});`)(github, { inputs: { result: "skipped", outputs: {} } }, (text: string, start: string) => text.startsWith(start), () => false));
};
const started = async (file: string, event: string, pull?: Pull): Promise<readonly string[]> => {
  const jobs = await jobsOf(file);
  const on = new Set<string>();
  for (const [key, job] of jobs) {
    const needs = field(job, "needs");
    if (runs(field(job, "if"), event, pull) && (typeof needs !== "string" || on.has(needs) || String(field(job, "if")).includes("cancelled()"))) on.add(key);
  }
  return jobs.filter(([key]) => on.has(key)).map(([, job]) => String(field(job, "name")));
};
const here = "ownmcp/ownmcp";
const [everyJob] = ci.shapes;
const withoutMac = everyJob.filter((name) => !name.includes("macos"));

test.each(["ci.yml", "release.yml"])("a member starts no job of %s", async (file) => {
  expect(await started(file, "pull_request", { repository: here, branch: `${memberPrefix}log` })).toEqual([]);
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
