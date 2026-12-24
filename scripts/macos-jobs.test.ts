import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { field, isObject } from "./github.ts";
import { packageJobs } from "./main-packages.ts";

const workflows = new URL("../.github/workflows/", import.meta.url);
const packageGate = "${{ !cancelled() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository && startsWith(github.head_ref, 'train/') && (needs.inputs.result != 'success' || needs.inputs.outputs.macos != 'false')) }}";

const macosJobs = async () => {
  const names = (await readdir(workflows)).filter((name) => name.endsWith(".yml")).sort();
  const found = await Promise.all(
    names.map(async (workflow) => {
      const parsed: unknown = Bun.YAML.parse(await Bun.file(new URL(workflow, workflows)).text());
      const on = field(parsed, "on");
      const jobs = field(parsed, "jobs");
      if (!isObject(on) || !("pull_request" in on || "pull_request_target" in on) || !isObject(jobs)) return [];
      return Object.values(jobs).flatMap((job) => {
        const system = field(job, "runs-on");
        if (typeof system !== "string" || system.includes("${{")) throw new Error(`${workflow} holds a job without a literal runner.`);
        return system.includes("macos") ? [{ workflow, name: field(job, "name"), needs: field(job, "needs"), if: field(job, "if") }] : [];
      });
    }),
  );
  return found.flat();
};

test("a pull request starts macOS jobs only as a train, and the package jobs only through the gate on the package inputs", async () => {
  expect(await macosJobs()).toEqual([
    { workflow: "ci.yml", name: "platform macos-latest", needs: undefined, if: "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository && startsWith(github.head_ref, 'train/')" },
    { workflow: "coherence.yml", name: "coherence macos-latest", needs: undefined, if: "github.event_name != 'pull_request'" },
    { workflow: "release.yml", name: "package macos-latest", needs: "inputs", if: packageGate },
    { workflow: "release.yml", name: "update drill macos-latest", needs: "inputs", if: packageGate },
  ]);
});

test("the report on main counts exactly the macOS jobs of release.yml", async () => {
  const jobs = (await macosJobs()).filter(({ workflow }) => workflow === "release.yml");
  expect(jobs.map(({ name }) => name)).toEqual([...packageJobs]);
});

const heardBy = async (file: string): Promise<readonly string[]> => {
  const names = field(field(field(Bun.YAML.parse(await Bun.file(new URL(file, workflows)).text()), "on"), "workflow_run"), "workflows");
  if (!Array.isArray(names)) throw new Error(`${file} starts after no workflow.`);
  return names.map(String).sort();
};

test("a lost job gets its next try in each workflow with jobs that the verdict counts", async () => {
  expect(await heardBy("retry.yml")).toEqual((await heardBy("required.yml")).filter((name) => name !== "dependency review"));
});
