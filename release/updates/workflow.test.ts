import { expect, test } from "bun:test";
import path from "node:path";
import { address } from "./addresses.ts";

type Step = { readonly name?: string; readonly if?: string; readonly uses?: string; readonly run?: string; readonly env?: Readonly<Record<string, string>>; readonly with?: Readonly<Record<string, unknown>> };
type Job = { readonly if?: string; readonly uses?: string; readonly environment?: string; readonly permissions?: Readonly<Record<string, string>>; readonly needs?: string | readonly string[]; readonly with?: Readonly<Record<string, unknown>>; readonly outputs?: Readonly<Record<string, string>>; readonly steps?: readonly Step[] };
type Workflow = { readonly on: Readonly<Record<string, unknown>>; readonly concurrency: { readonly group: string }; readonly permissions: unknown; readonly jobs: Readonly<Record<string, Job>> };

const root = path.join(import.meta.dir, "..", "..");
const workflow = async (name: string) => Bun.YAML.parse(await Bun.file(path.join(root, ".github", "workflows", name)).text()) as Workflow;
const [publish, packages] = await Promise.all([workflow("publish.yml"), workflow("release.yml")]);
const jobs = Object.entries(publish.jobs);
const holdsKey = (part: unknown) => /\bsecrets\b/u.test(JSON.stringify(part));
const writes = ({ permissions = {} }: Job) => Object.entries(permissions).flatMap(([name, level]) => (level === "write" ? [name] : []));

test("only a person or an agent starts a release, and no push, schedule or pull request does", () => {
  expect(Object.keys(publish.on)).toEqual(["workflow_dispatch"]);
});

test("the keys reach one step of one job, which may write nothing", () => {
  expect(jobs.filter(([, job]) => holdsKey(job) || job.environment === "app-release").map(([name, job]) => [name, writes(job)])).toEqual([["sign", []]]);
  expect(publish.jobs.sign?.steps?.filter(holdsKey).map(({ run }) => run?.split(" ").slice(0, 4))).toEqual([["bun", "--no-install", "release/updates/feed.ts", "sign"]]);
  expect(publish.jobs.sign?.steps?.flatMap(({ run = "" }) => run.match(/\b(?:bun (?:install|add|x)|bunx|npm|npx|cargo (?:build|run|install))\b/gu) ?? [])).toEqual([]);
});

test("each job may write only what its task needs", () => {
  expect(publish.permissions).toEqual({ contents: "read" });
  expect(Object.fromEntries(jobs.flatMap(([name, job]) => (writes(job).length === 0 ? [] : [[name, writes(job).toSorted()]])))).toEqual({
    attest: ["attestations", "id-token"],
    release: ["contents"],
    serve: ["contents"],
    deploy: ["id-token", "pages"],
    thanks: ["pull-requests"],
    mark: ["contents"],
  });
});

test("the packages of users are built by the workflow that tests them, with the real roots", () => {
  expect(jobs.filter(([, job]) => job.uses?.startsWith("./")).map(([name, job]) => [name, job.uses, job.with])).toEqual([["build", "./.github/workflows/release.yml", { production: true }]]);
});

test("the build for users runs on each system, without the packages and the drill that trust test roots", () => {
  const given = (production: boolean) =>
    Object.entries(packages.jobs).flatMap(([name, { if: condition = "true" }]) => {
      const source = condition.replace(/^\$\{\{|\}\}$/gu, "");
      const on = new Function("github", "inputs", "needs", "cancelled", `return (${source});`)({ event_name: "workflow_dispatch" }, { production }, { inputs: { result: "success", outputs: { macos: "true" } } }, () => false) as boolean;
      return on ? [name] : [];
    });
  expect(given(true)).toEqual(["inputs", "package_macos", "package_windows", "package_linux"]);
  expect(given(false)).toEqual(Object.keys(packages.jobs));
});

test("the build for users runs no package from npm that the lockfile does not name, and the other builds keep these checks", () => {
  const names = (production: boolean, event_name: string) =>
    (packages.jobs.package_linux?.steps ?? []).flatMap(({ name, run = "", if: condition = "true" }) => {
      const on = new Function("github", "inputs", "runner", `return (${condition.replace(/^\$\{\{|\}\}$/gu, "")});`)({ event_name }, { production }, { os: "Linux" }) as boolean;
      return on && /\b(?:npm|npx|bunx|bun x)\b|\/assistants"/u.test(run) ? [name] : [];
    });
  const store = "Read the installed engine's store and the closed fixtures with Signal 4.1.0 and multiple-ciphers 13.2.0";
  const assistants = ["Download the released Claude Code and Codex", "Connect the released Claude Code and Codex to the installed package"];
  expect([names(true, "workflow_dispatch"), names(false, "pull_request"), names(false, "schedule"), names(false, "workflow_dispatch")]).toEqual([[], [store], [store, ...assistants], [store, ...assistants]]);
});

test("only the build for users leaves out the test roots, and it alone keeps the archive for the updater", async () => {
  const steps = packages.jobs.package_linux?.steps ?? [];
  const bundle = steps.find(({ name }) => name === "Bundle the shell, the engine and the addon");
  const features = /^features=.*\n(?:if .*\n)?/mu.exec(bundle?.run ?? "")?.[0] ?? "exit 9";
  const of = async (PRODUCTION: string) => (await Bun.$`bash -c ${`${features}\necho "${"$"}{features[*]}"`}`.env({ ...process.env, PRODUCTION }).text()).trim();
  expect([await of("true"), await of("false"), await of("")]).toEqual(["", "--features fixture-root", "--features fixture-root"]);
  expect(bundle?.env).toEqual({ PRODUCTION: "${{ inputs.production }}" });
  const upload = String(steps.find(({ with: input }) => String(input?.name).startsWith("positive-"))?.with?.path);
  expect(upload).toContain("${{ inputs.production && 'apps/desktop/target/release/bundle/macos/*.app.tar.gz' || '' }}");
});

const isOn = (job: Job, inputs: Readonly<Record<string, string>>, results: Readonly<Record<string, string>>, ref: string) => {
  const needs = Object.fromEntries((typeof job.needs === "string" ? [job.needs] : (job.needs ?? [])).map((name) => [name, { result: results[name] ?? "skipped" }]));
  const source = (job.if ?? "true").replace(/^\$\{\{|\}\}$/gu, "");
  const own = new Function("github", "inputs", "needs", "cancelled", `return (${source});`)({ ref }, inputs, needs, () => false) as boolean;
  return own && (source.includes("cancelled()") || Object.values(needs).every(({ result }) => result === "success"));
};

const started = (given: Readonly<Record<string, string>>, { red, ref = "refs/heads/main" }: { readonly red?: string; readonly ref?: string } = {}) => {
  const inputs = { run: "", version: "", text: "", yes: "", offer: "", ...given };
  const results: Record<string, string> = {};
  for (const [name, job] of jobs) if (isOn(job, inputs, results, ref)) results[name] = name === red ? "failure" : "success";
  return Object.keys(results);
};

const second = { run: "1", version: "0.1.0", text: "a", yes: "https://t.me/c/1/2" };
const all = ["admit", "attest", "sign", "read", "release", "serve", "deploy", "confirm", "thanks"];

test.each<[string, Readonly<Record<string, string>>, Parameters<typeof started>[1], readonly string[]]>([
  ["the first start", {}, {}, ["prepare", "build", "collect"]],
  ["the second start", second, {}, all],
  ["an offer", { offer: "0.1.0" }, {}, ["admit", "sign", "read", "serve", "deploy", "confirm", "mark"]],
  ["a start on a branch", second, { ref: "refs/heads/trial" }, []],
  ["a first start on a branch", {}, { ref: "refs/heads/trial" }, []],
  ["a refused start", second, { red: "admit" }, ["admit"]],
  ["a start without the proof of origin", second, { red: "attest" }, ["admit", "attest", "sign", "read"]],
  ["a feed that the app refuses", second, { red: "read" }, ["admit", "attest", "sign", "read"]],
  ["an offer that the app refuses", { offer: "0.1.0" }, { red: "read" }, ["admit", "sign", "read"]],
  ["a red release", second, { red: "release" }, ["admit", "attest", "sign", "read", "release"]],
  ["a refused feed", second, { red: "serve" }, all.slice(0, 6)],
  ["a red deployment", second, { red: "deploy" }, all.slice(0, 7)],
  ["an unread public address", second, { red: "confirm" }, all.slice(0, 8)],
])("%s runs its jobs and stops at the first red one", (_, inputs, state, expected) => {
  expect(started(inputs, state).toSorted()).toEqual([...expected].toSorted());
});

test.each<[string, Readonly<Record<string, string>>, number]>([
  ["the second start", second, 0],
  ["an offer", { offer: "0.1.0" }, 0],
  ["an offer with a yes", { offer: "0.1.0", yes: second.yes }, 0],
  ["a start with both", { ...second, offer: "0.1.0" }, 1],
])("%s has the right inputs or ends before a download, when GitHub leaves out each input that the start does not name", async (_, named, expected) => {
  const steps = publish.jobs.admit?.steps ?? [];
  const checks = steps.slice(0, steps.findIndex(({ run }) => run?.includes("gh run download"))).filter(({ run }) => run !== undefined);
  const inputs = { run: "", version: "", text: "", yes: "", offer: "", ...named };
  const codes = [];
  for (const { run = "", if: condition = "true" } of checks) {
    if (new Function("inputs", `return (${condition});`)(inputs) !== true) continue;
    codes.push((await Bun.$`bash -eo pipefail -c ${run}`.env({ ...process.env, INPUTS: JSON.stringify(named), GITHUB_STEP_SUMMARY: "/dev/null" }).nothrow().quiet()).exitCode);
  }
  expect(codes.length).toBeGreaterThan(0);
  expect(Math.max(...codes)).toBe(expected);
});

const needsOf = ({ needs = [] }: Job) => (typeof needs === "string" ? [needs] : needs);

const rerun = (red: string, given: Readonly<Record<string, string>>) => {
  const inputs = { run: "", version: "", text: "", yes: "", offer: "", ...given };
  const results: Record<string, string> = Object.fromEntries(started(given, { red }).map((name) => [name, name === red ? "failure" : "success"]));
  const again = new Set([red]);
  for (const [name, job] of jobs) if (needsOf(job).some((need) => again.has(need))) again.add(name);
  const ran = [];
  for (const [name, job] of jobs.filter(([one]) => again.has(one))) {
    const on = isOn(job, inputs, results, "refs/heads/main");
    results[name] = on ? "success" : "skipped";
    if (on) ran.push(name);
  }
  return ran;
};

const commitIn = (run_attempt: number, attempt: string) =>
  new Function("github", "needs", `return ${String(publish.jobs.release?.with?.commit).replace(/^\$\{\{|\}\}$/gu, "")};`)({ run_attempt }, { admit: { outputs: { attempt, commit: "c".repeat(40) } } }) as string;

test("release gets a commit only in the attempt that admitted it, and ends red instead of skipped in a later one", () => {
  expect([commitIn(1, "1"), commitIn(2, "2")]).toEqual(["c".repeat(40), "c".repeat(40)]);
  expect(commitIn(2, "1")).toBe("Rerun all jobs, so that admit reads the feed again.");
  expect(publish.jobs.admit?.outputs?.attempt).toBe("${{ github.run_attempt }}");
  for (const red of ["attest", "sign", "read", "release"]) expect(rerun(red, second)).toContain("release");
});

test("a rerun of the failed jobs repeats what died after the feed was served, and never admits again", () => {
  expect(rerun("serve", second)).toEqual(["serve", "deploy", "confirm", "thanks"]);
  expect(rerun("confirm", second)).toEqual(["confirm", "thanks"]);
  expect(rerun("confirm", { offer: "0.1.0" })).toEqual(["confirm"]);
  expect(rerun("mark", { offer: "0.1.0" })).toEqual(["mark"]);
});

test("releases and offers wait for each other, and builds do not", () => {
  const groupOf = (inputs: Readonly<Record<string, string>>, run_id: number) =>
    new Function("github", "inputs", "format", `return ${publish.concurrency.group.replace(/^\$\{\{|\}\}$/gu, "")};`)({ run_id }, inputs, (text: string, value: unknown) => text.replace("{0}", String(value))) as string;
  expect(groupOf(second, 1)).toBe(groupOf({ offer: "0.1.0" }, 2));
  expect(new Set([groupOf({}, 1), groupOf({}, 2), groupOf(second, 3)]).size).toBe(3);
});

test("the inputs and outputs reach a script as variables, never as code", () => {
  expect(jobs.flatMap(([, { steps = [] }]) => steps.flatMap(({ run = "" }) => run.match(/\$\{\{.*?\}\}/gu) ?? []))).toEqual([]);
});

test("the app, its updater and the feed name one address", async () => {
  const text = async (...file: readonly string[]) => Bun.file(path.join(root, "apps", "desktop", "src-tauri", ...file)).text();
  const config = JSON.parse(await text("tauri.release.json")) as { readonly plugins: { readonly updater: { readonly endpoints: readonly string[] } } };
  expect(config.plugins.updater.endpoints).toEqual([`${address}stable.json`]);
  const named = (await text("src", "releases.rs")).match(/https:\/\/[^"]+/gu);
  expect(named).toEqual([`${address}metadata/`, `${address}targets/`]);
});

test("a repeated deployment publishes the files of its own attempt", () => {
  const steps = publish.jobs.deploy?.steps ?? [];
  const input = (action: string) => steps.find(({ uses }) => uses?.startsWith(action))?.with;
  expect(input("actions/upload-pages-artifact@")?.name).toContain("${{ github.run_attempt }}");
  expect(input("actions/deploy-pages@")?.artifact_name).toBe(input("actions/upload-pages-artifact@")?.name);
});

test("the signing gets the number of the served feed that admit read", () => {
  const step = publish.jobs.sign?.steps?.find(holdsKey);
  expect(step?.env?.ADMITTED).toBe("${{ needs.admit.outputs.served }}");
  expect(publish.jobs.admit?.outputs?.served).toBe("${{ steps.admit.outputs.served }}");
});

test("the warnings follow the feed that the branch served holds when they are written", () => {
  const steps = publish.jobs.mark?.steps ?? [];
  expect(steps.flatMap(({ with: input }) => (input?.ref === undefined ? [] : [[input.ref, input.path]]))).toEqual([["served", "served"]]);
  expect(steps.at(-1)?.run).toBe('bun --no-install release/updates/mark.ts "$VERSION" served');
});
