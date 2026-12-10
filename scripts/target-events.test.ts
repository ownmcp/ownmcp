import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { field } from "./github.ts";

const root = new URL("../", import.meta.url);
const policyId = 23363;

const triggers = (on: unknown): readonly unknown[] => {
  if (Array.isArray(on)) return on;
  if (typeof on === "object" && on !== null) return Object.keys(on);
  return [on];
};

const drift = (workflows: Readonly<Record<string, string>>, include: readonly unknown[]): readonly string[] => {
  const targets = Object.entries(workflows)
    .filter(([, text]) => triggers(field(Bun.YAML.parse(text), "on")).includes("pull_request_target"))
    .map(([path]) => path);
  return [
    ...targets.filter((path) => !include.includes(path)).map((path) => `${path} runs on pull_request_target, and policy ${policyId} does not allow it.`),
    ...include.filter((path) => typeof path !== "string" || !targets.includes(path)).map((path) => `Policy ${policyId} allows ${String(path)}, which does not run on pull_request_target.`),
  ];
};

const readWorkflows = async (): Promise<Record<string, string>> => {
  const names = (await readdir(new URL(".github/workflows/", root))).filter((name) => /\.ya?ml$/u.test(name)).sort();
  const texts = await Promise.all(names.map((name) => Bun.file(new URL(`.github/workflows/${name}`, root)).text()));
  return Object.fromEntries(names.map((name, index) => [`.github/workflows/${name}`, texts[index] ?? ""]));
};

const readInclude = async (): Promise<readonly unknown[]> => {
  const policies = field(field(field(await Bun.file(new URL(".github/expected-settings.json", root)).json(), "settings"), "actionsPolicies"), "value");
  const policy = [field(policies, "policies")].flat().find((entry) => field(entry, "id") === policyId);
  const include = field(field(field(policy, "conditions"), "workflow_path"), "include");
  if (!Array.isArray(include)) throw new Error(`.github/expected-settings.json holds no include list for policy ${policyId}.`);
  return include;
};

describe(`policy ${policyId}`, () => {
  test("allows exactly the workflows that run on pull_request_target", async () => {
    expect(drift(await readWorkflows(), await readInclude())).toEqual([]);
  });

  test.each([
    ["a mapping", "on:\n  pull_request_target:\n    types: [opened]\n"],
    ["a list", "on: [push, pull_request_target]\n"],
    ["a single event", "on: pull_request_target\n"],
  ])("finds a target workflow that the policy omits, with the trigger as %s", (_, text) => {
    expect(drift({ ".github/workflows/metadata.yml": text }, [])).toEqual([".github/workflows/metadata.yml runs on pull_request_target, and policy 23363 does not allow it."]);
  });

  test("finds an allowed workflow that does not run on pull_request_target", () => {
    expect(drift({ ".github/workflows/metadata.yml": "on:\n  pull_request:\n" }, [".github/workflows/metadata.yml"])).toEqual([
      "Policy 23363 allows .github/workflows/metadata.yml, which does not run on pull_request_target.",
    ]);
  });
});
