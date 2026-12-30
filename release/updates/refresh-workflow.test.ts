import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { $ } from "bun";

type Step = { readonly uses?: string; readonly run?: string; readonly with?: Readonly<Record<string, unknown>> };
type Job = { readonly if?: string; readonly environment?: string; readonly permissions?: Readonly<Record<string, string>>; readonly needs?: string; readonly steps: readonly Step[] };
type Workflow = { readonly on: Readonly<Record<string, unknown>>; readonly concurrency?: { readonly group: string; readonly queue: string; readonly "cancel-in-progress": boolean }; readonly permissions: unknown; readonly jobs: Readonly<Record<string, Job>> };

const root = path.join(import.meta.dir, "..", "..");
const workflow = async (name: string) => Bun.YAML.parse(await Bun.file(path.join(root, ".github", "workflows", name)).text()) as Workflow;
const [publish, refresh, state] = await Promise.all(["publish.yml", "refresh.yml", "registry-state.yml"].map(workflow)) as [Workflow, Workflow, Workflow];
const holdsKey = (part: unknown) => /\bsecrets\b/u.test(JSON.stringify(part));
const writes = ({ permissions = {} }: Job) => Object.entries(permissions).flatMap(([name, level]) => (level === "write" ? [name] : []));
const writers = ({ jobs }: Workflow) => Object.fromEntries(Object.entries(jobs).flatMap(([name, job]) => (writes(job).length === 0 ? [] : [[name, writes(job).toSorted()]])));

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

type Run = { readonly event?: string; readonly ref?: string; readonly address?: string; readonly released?: string; readonly red?: string };

const resultsOf = ({ jobs }: Workflow, { event = "schedule", ref = "refs/heads/main", address, released = "true", red }: Run) => {
  const results: Record<string, string> = {};
  for (const [name, job] of Object.entries(jobs)) {
    const needs = job.needs === undefined ? {} : { [job.needs]: { result: results[job.needs], outputs: { released: results.released === "success" ? released : "" } } };
    const source = (job.if ?? "true").replace(/^\$\{\{|\}\}$/gu, "");
    const ready = source.includes("cancelled()") || Object.values(needs).every(({ result }) => result === "success");
    const own = new Function("github", "inputs", "needs", "cancelled", "contains", "fromJSON", `return (${source});`);
    const on = ready && (own({ ref, event_name: event }, { address }, needs, () => false, (list: readonly unknown[], item: unknown) => list.includes(item), JSON.parse) as boolean);
    results[name] = !on ? "skipped" : name === red ? "failure" : "success";
  }
  return Object.keys(results).filter((name) => results[name] !== "skipped");
};

describe("the daily refresh", () => {
  test("starts daily or by hand, and waits for a release that is running", () => {
    expect(Object.keys(refresh.on)).toEqual(["schedule", "workflow_dispatch"]);
    const group = new Function("inputs", "github", "format", `return ${publish.concurrency?.group.replace(/^\$\{\{|\}\}$/gu, "")};`)({ run: "1" }, {}, () => "") as string;
    expect(refresh.concurrency).toEqual({ group, "cancel-in-progress": false, queue: "max" });
  });

  test("gives the key to one step of one job, which writes and installs nothing", () => {
    const { renew, ...others } = refresh.jobs;
    expect(renew?.environment).toBe("app-refresh");
    expect(renew?.steps.filter(holdsKey).map(({ run }) => run?.split(" ").slice(0, 4))).toEqual([["bun", "--no-install", "release/updates/refresh.ts", "renew"]]);
    expect(renew?.steps.filter(({ run }) => run !== undefined).length).toBe(1);
    expect([JSON.stringify(renew).match(/secrets\.\w+/gu), holdsKey(others), refresh.permissions, writers(refresh)]).toEqual([["secrets.UPDATES_TIMESTAMP_KEY"], false, { contents: "read" }, { serve: ["contents"], deploy: ["id-token", "pages"] }]);
  });

  test("deploys with the steps of a release, and checks that it offers no higher version", () => {
    const steps = publish.jobs.deploy?.steps ?? [];
    const checks = steps.map((step) => (step.run === "bun --no-install release/updates/feed.ts check served" ? { name: expect.any(String), run: "bun --no-install release/updates/refresh.ts check served" } : step));
    expect(checks).not.toEqual([...steps]);
    expect(refresh.jobs.deploy?.steps).toEqual(checks);
    expect(refresh.jobs.deploy?.environment).toBe("github-pages");
  });

  test.each<[string, Run, readonly string[]]>([
    ["before the first release", { released: "false" }, ["released"]],
    ["after it", {}, ["released", "renew", "serve", "deploy"]],
    ["on a branch", { event: "workflow_dispatch", ref: "refs/heads/trial" }, []],
    ["without an answer about releases", { red: "released" }, ["released"]],
    ["with a red signing", { red: "renew" }, ["released", "renew"]],
    ["with a refused timestamp.json", { red: "serve" }, ["released", "renew", "serve"]],
  ])("%s runs its jobs and stops at the first red one", (_, run, expected) => {
    expect(resultsOf(refresh, run)).toEqual([...expected]);
  });

  test("pushes timestamp.json alone, and nothing for a feed that is served already", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-push-"));
    folders.push(folder);
    const [remote, served, bin] = [path.join(folder, "remote"), path.join(folder, "served"), path.join(folder, "bin")];
    const git = (...args: readonly string[]) => $`git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false ${args}`.quiet();
    await git("init", "--quiet", "--bare", remote);
    await git("clone", "--quiet", remote, served);
    await mkdir(path.join(served, "metadata"));
    await writeFile(path.join(served, "metadata", "timestamp.json"), "old");
    await writeFile(path.join(served, "stable.json"), "old");
    await git("-C", served, "add", "--all");
    await git("-C", served, "commit", "--quiet", "--message", "first");
    await git("-C", served, "push", "--quiet", "origin", "HEAD:refs/heads/served");
    await mkdir(bin);
    await writeFile(path.join(bin, "bun"), '#!/bin/sh\nif [ "$SAID" = feed=news ]; then printf new > served/metadata/timestamp.json; printf new > served/stable.json; fi\necho "$SAID"\n[ -n "$SAID" ]\n', { mode: 0o755 });
    const script = refresh.jobs.serve?.steps.find(({ run }) => run?.includes("push") === true)?.run ?? "exit 9";
    const run = async (SAID: string) => {
      const { exitCode } = await $`bash -eo pipefail -c ${script}`.cwd(folder).env({ ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: folder, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false", SAID }).quiet().nothrow();
      const [count, timestamp, stable] = await Promise.all([git("-C", remote, "rev-list", "--count", "served").text(), git("-C", remote, "show", "served:metadata/timestamp.json").text(), git("-C", remote, "show", "served:stable.json").text()]);
      return { exitCode, count: count.trim(), timestamp, stable };
    };
    const old = { count: "1", timestamp: "old", stable: "old" };
    expect([await run("feed=served"), await run(""), await run("feed=news")]).toEqual([{ exitCode: 0, ...old }, { exitCode: 1, ...old }, { exitCode: 0, count: "2", timestamp: "new", stable: "old" }]);
  });
});

describe("the daily check", () => {
  const all = ["released", "verify", "report", "updates_verify", "updates_report"];
  test.each<[string, Run, readonly string[]]>([
    ["before the first release reads and reports the registry alone", { released: "false" }, ["released", "verify", "report"]],
    ["after it reads and reports both addresses", {}, all],
    ["reports a red feed", { red: "updates_verify" }, all],
    ["reports a red registry", { red: "verify" }, all],
    ["goes on without an answer about releases", { red: "released" }, all],
    ["by hand reads the registry before the first release", { event: "workflow_dispatch", address: "https://registry.ownmcp.dev/1/", released: "false" }, ["released", "verify", "report"]],
    ["by hand opens no registry issue for another address", { event: "workflow_dispatch", address: "https://example.com/1/" }, ["released", "verify", "updates_verify", "updates_report"]],
    ["on a branch opens no issue", { event: "workflow_dispatch", ref: "refs/heads/trial" }, ["released", "verify", "updates_verify"]],
  ])("%s", (_, run, expected) => {
    expect(resultsOf(state, run)).toEqual([...expected]);
  });

  test("runs daily, holds no key, and writes issues alone", () => {
    expect([Object.keys(state.on), holdsKey(state), state.permissions, writers(state)]).toEqual([["schedule", "workflow_dispatch"], false, { contents: "read" }, { report: ["issues"], updates_report: ["issues"] }]);
  });
});

test("the inputs and outputs of both reach a script as variables, never as code", () => {
  expect([refresh, state].flatMap(({ jobs }) => Object.values(jobs).flatMap(({ steps }) => steps.flatMap(({ run = "" }) => run.match(/\$\{\{.*?\}\}/gu) ?? [])))).toEqual([]);
});
