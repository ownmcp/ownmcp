import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { $ } from "bun";
import { issueBody } from "../../scripts/registry-state.ts";

type Step = { readonly name?: string; readonly if?: string; readonly uses?: string; readonly run?: string; readonly env?: Readonly<Record<string, string>>; readonly with?: Readonly<Record<string, unknown>> };
type Permissions = "read-all" | "write-all" | Readonly<Record<string, string>>;
type Job = { readonly environment?: string; readonly if?: string; readonly needs?: string | readonly string[]; readonly permissions?: Permissions; readonly steps: readonly Step[] };
type Workflow = { readonly on: unknown; readonly env: Readonly<Record<string, string>>; readonly permissions: Permissions; readonly jobs: Readonly<Record<string, Job>> };

const directory = path.join(import.meta.dir, "workflows");
const names = (await readdir(directory)).toSorted();
const workflows = new Map(await Promise.all(names.map(async (name) => [name, Bun.YAML.parse(await Bun.file(path.join(directory, name)).text()) as Workflow] as const)));
const jobs = [...workflows].flatMap(([file, workflow]) => Object.entries(workflow.jobs).map(([name, job]) => ({ place: `${file} ${name}`, workflow, job })));
const holdsKey = (part: unknown) => /\bsecrets\b/u.test(JSON.stringify(part));
const eventsOf = ({ on }: Workflow) => (typeof on === "string" ? [on] : Object.keys(on as object));

describe("the keys of the registry", () => {
  const holders = jobs.filter(({ job }) => holdsKey(job));

  test("reach one job of the release environment and one of the daily renewal", () => {
    expect(jobs.filter(({ job }) => job.environment !== undefined && job.environment !== "github-pages").map(({ place, job }) => [place, job.environment])).toEqual([
      ["publish.yml sign", "registry-publish"],
      ["refresh.yml renew", "registry-refresh"],
    ]);
    expect(holders.map(({ place }) => place)).toEqual(["publish.yml sign", "refresh.yml renew"]);
    expect([...workflows.values()].filter(({ jobs: _, ...rest }) => holdsKey(rest))).toEqual([]);
  });

  test("reach the signing script alone, in a job of main that installs nothing", () => {
    const steps = holders.flatMap(({ job }) => job.steps);
    expect(steps.filter(holdsKey).map(({ run }) => run?.split(" ").slice(0, 4))).toEqual([
      ["bun", "--no-install", "ownmcp/release/registry/sign.ts", "release"],
      ["bun", "--no-install", "ownmcp/release/registry/sign.ts", "renew"],
    ]);
    expect(steps.flatMap(({ run = "" }) => run.match(/\b(?:bun (?:install|add|x)|bunx|npm|npx|cargo|pip|curl|wget)\b/gu) ?? [])).toEqual([]);
    expect(jobs.find(({ place }) => place === "refresh.yml renew")?.job.steps.flatMap(({ run }) => run?.match(/registry\/(?:sign|site|root|state)\.ts [\w-]+/gu) ?? [])).toEqual(["registry/state.ts check-renew", "registry/sign.ts renew"]);
    expect(holders.filter(({ job }) => !job.if?.startsWith("github.ref == 'refs/heads/main'")).map(({ place }) => place)).toEqual([]);
  });

  test("stay out of every workflow that a pull request starts", () => {
    expect([...workflows].map(([file, workflow]) => [file, eventsOf(workflow)])).toEqual([
      ["check.yml", ["pull_request"]],
      ["publish.yml", ["push", "workflow_dispatch"]],
      ["refresh.yml", ["schedule", "workflow_dispatch"]],
    ]);
  });
});

test("a pull request and a release run the same build", () => {
  const check = workflows.get("check.yml")?.jobs.check?.steps ?? [];
  expect(check.length).toBeGreaterThan(0);
  expect(workflows.get("publish.yml")?.jobs.build?.steps.slice(0, check.length)).toEqual([...check]);
  expect([workflows.get("check.yml")?.env.AGAINST, workflows.get("publish.yml")?.env.AGAINST]).toEqual(["reviewed", "served"]);
});

test("every job that builds, signs, renews or deploys reads the current state with the same command for the same place", () => {
  const place = 'served "$ADDRESS" registry/roots "$FIRST_ROOT"';
  const readers = jobs.flatMap(({ place: name, job }) => job.steps.flatMap(({ run = "" }) => (run.match(/registry\/state\.ts [^|)\n]+/gu) ?? []).map((text) => [name, text.trim().replace(place, "<place>")])));
  expect(readers).toEqual([
    ["check.yml check", "registry/state.ts newest <place> served.json"],
    ["publish.yml build", "registry/state.ts newest <place> served.json"],
    ["publish.yml build", "registry/state.ts news <place> candidate/recipes.json"],
    ["publish.yml sign", "registry/state.ts newest <place>"],
    ["publish.yml deploy", "registry/state.ts check-deploy <place>"],
    ["refresh.yml renew", "registry/state.ts check-renew <place>"],
    ["refresh.yml deploy", "registry/state.ts check-deploy <place>"],
    ["refresh.yml expiry", "registry/state.ts left <place>"],
  ]);
});

test("each deployment uploads the tree that it has checked, without another checkout between", () => {
  const deployments = jobs.filter(({ job }) => job.environment === "github-pages");
  expect(deployments.map(({ place, job }) => [place, ...job.steps.slice(-3).map(({ run, uses, with: input }) => run ?? [uses?.split("@")[0], input?.path])])).toEqual(
    ["publish.yml deploy", "refresh.yml deploy"].map((place) => [place, 'bun --no-install ownmcp/release/registry/state.ts check-deploy served "$ADDRESS" registry/roots "$FIRST_ROOT"', ["actions/upload-pages-artifact", "served"], ["actions/deploy-pages", undefined]]),
  );
});

test("a red renewal still shows for how many days the devices accept the registry", () => {
  const expiry = workflows.get("refresh.yml")?.jobs.expiry;
  expect({ if: expiry?.if, shown: expiry?.steps.filter(({ run }) => run?.includes("state.ts left served") === true && run.endsWith('| tee -a "$GITHUB_STEP_SUMMARY"')).length }).toEqual({ if: "${{ !cancelled() }}", shown: 1 });
});

test("each action has a full commit, each workflow the same tools, and only the jobs that push or deploy may write", () => {
  const uses = jobs.flatMap(({ job }) => job.steps.flatMap((step) => step.uses ?? []));
  expect(uses.filter((name) => !/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/u.test(name))).toEqual([]);
  expect(new Set([...workflows.values()].map(({ env }) => env.OWNMCP_SHA)).size).toBe(1);
  for (const name of ["ADDRESS", "FIRST_ROOT"]) expect(new Set([...workflows.values()].map(({ env }) => env[name]))).toEqual(new Set([workflows.get("check.yml")?.env[name] ?? "absent"]));
  expect([...workflows.values()].map(({ permissions }) => permissions)).toEqual(names.map(() => ({ contents: "read" })));
  const pages = { contents: "read", pages: "write", "id-token": "write" };
  expect(jobs.flatMap(({ place, job }) => (job.permissions === undefined ? [] : [[place, job.permissions]]))).toEqual([
    ["publish.yml sign", { contents: "write" }],
    ["publish.yml deploy", pages],
    ["refresh.yml renew", { contents: "write" }],
    ["refresh.yml deploy", pages],
  ]);
  expect(jobs.flatMap(({ job }) => job.steps.filter((step) => step.uses?.startsWith("actions/checkout@") === true && step.with?.["persist-credentials"] !== false))).toEqual([]);
});

type DailyCheck = { readonly on: { readonly workflow_dispatch: { readonly inputs: { readonly address: { readonly default: string } } } }; readonly jobs: { readonly verify: { readonly env: { readonly ADDRESS: string } }; readonly report: { readonly if: string } } };

test("the app, its daily check and the registry use one address", async () => {
  const read = (...file: readonly string[]) => Bun.file(path.join(import.meta.dir, "..", "..", ...file)).text();
  const app = await read("apps", "desktop", "src-tauri", "src", "registry.rs");
  const address = /^const PUBLIC: &str = "(.+)";\s+const ADDRESS: &str = if FIXTURE_ROOT \{ ".+" \} else \{ PUBLIC \};/mu.exec(app)?.[1] ?? "no public address in the app";
  const { on, jobs: daily } = Bun.YAML.parse(await read(".github", "workflows", "registry-state.yml")) as DailyCheck;
  expect({
    registry: [...workflows].map(([file, { env }]) => [file, env.ADDRESS]),
    byHand: on.workflow_dispatch.inputs.address.default,
    daily: daily.verify.env.ADDRESS,
    reported: /fromJSON\('(.+?)'\)/u.exec(daily.report.if)?.[1],
    issue: /https:\S+/u.exec(issueBody("ownmcp/ownmcp"))?.[0],
  }).toEqual({
    registry: names.map((file) => [file, address]),
    byHand: address,
    daily: `\${{ inputs.address || '${address}' }}`,
    reported: JSON.stringify(["", address]).replace(",", ", "),
    issue: address,
  });
});

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const pushes = async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-push-"));
  folders.push(folder);
  const remote = path.join(folder, "remote.git");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(folder, "none") };
  await $`git init -q --bare -b served ${remote}`.env(env);
  await $`git clone -q ${remote} seed`.cwd(folder).env(env).quiet();
  await $`git -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m start && git push -q origin HEAD:served`.cwd(path.join(folder, "seed")).env(env);
  const sign = workflows.get("publish.yml")?.jobs.sign;
  const run = sign?.steps.find(({ name }) => name === "Push the signed tree")?.run ?? "";
  const release = async (name: string) => {
    const place = path.join(folder, name);
    await writeFile(path.join(place, "served", "file"), name);
    const { exitCode, stdout } = await $`bash -eo pipefail -c ${run}`.cwd(place).env({ ...env, MESSAGE: name, GH_TOKEN: "none" }).quiet().nothrow();
    return { exitCode, said: stdout.toString().split("\n").filter((line) => line.startsWith("::error::")) };
  };
  const clone = (name: string) => $`mkdir ${name} && git clone -q ${remote} ${name}/served`.cwd(folder).env(env).quiet();
  return { folder, remote, env, release, clone };
};

test("the tools move forward only, and the first pin passes", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-pin-"));
  folders.push(folder);
  const [first, second, side] = ["1", "2", "3"].map((digit) => digit.repeat(40)) as [string, string, string];
  const registry = path.join(folder, "registry");
  const place = path.join(registry, ".github", "workflows");
  await mkdir(place, { recursive: true });
  await writeFile(path.join(folder, "gh"), `#!/bin/sh\ncase "$2" in\n*/${first}...${second}) echo ahead ;;\n*/${second}...${first}) echo behind ;;\n*/${second}...${second} | */${first}...${first}) echo identical ;;\n*) echo diverged ;;\nesac\n`, { mode: 0o755 });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(folder, "none"), PATH: `${folder}:${process.env.PATH}` };
  await $`git init -q -b main`.cwd(registry).env(env);
  const commit = () => $`git add --all && git -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m change`.cwd(registry).env(env);
  const guards = [workflows.get("check.yml")?.jobs.check, workflows.get("publish.yml")?.jobs.build].map((job) => job?.steps.find(({ run }) => run?.includes("HEAD^1:.github") === true)?.run ?? "exit 9");
  const moved = async (pin: string, line = `  OWNMCP_SHA: "${pin}"`) => {
    await writeFile(path.join(place, "publish.yml"), `env:\n${line}\n`);
    await commit();
    const seen = await Promise.all(guards.map((run) => $`bash -eo pipefail -c ${run}`.cwd(folder).env({ ...env, OWNMCP_SHA: pin }).quiet().nothrow()));
    return new Set(seen.map(({ exitCode, stdout }) => (exitCode === 0 ? "passes" : stdout.toString().trim())));
  };
  const refused = (pin: string) => new Set([`::error::${pin} does not follow ${second}, the tools before this change.`]);
  const passes = new Set(["passes"]);
  await commit();
  expect([await moved(first), await moved(first), await moved(second), await moved(first), await moved(second), await moved(side)]).toEqual([passes, passes, passes, refused(first), passes, refused(side)]);
  const unreadable = new Set(["::error::The publish.yml before this change names no readable commit of the tools."]);
  const seen = [];
  for (const line of [`  OWNMCP_SHA: ${first}`, `  OWNMCP_SHA: "${first.slice(1)}"`, `  OWNMCP_SHA: "${first}"\n  OWNMCP_SHA: "${second}"`, "  OTHER: one"]) {
    await moved(first, line);
    seen.push(await moved(second));
  }
  expect(seen).toEqual([unreadable, unreadable, unreadable, unreadable]);
});

test("a release that waited while main went on is refused before the tools run", async () => {
  const steps = workflows.get("publish.yml")?.jobs.sign?.steps ?? [];
  const at = steps.findIndex(({ run }) => run?.includes("refs/heads/main") === true);
  expect(at < steps.findIndex(({ run }) => run?.includes("ownmcp/") === true)).toBe(true);
  const { folder, remote, env } = await pushes();
  const seed = path.join(folder, "seed");
  const merge = async () => {
    await $`git -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m change && git push -q origin HEAD:refs/heads/main`.cwd(seed).env(env).quiet();
    return (await $`git rev-parse HEAD`.cwd(seed).env(env).text()).trim();
  };
  const signs = async (commit: string) => (await $`bash -eo pipefail -c ${steps[at]?.run ?? "exit 9"}`.cwd(folder).env({ ...env, GITHUB_SHA: commit }).quiet().nothrow()).exitCode;
  const waiting = await merge();
  await $`git clone -q ${remote} registry`.cwd(folder).env(env).quiet();
  const before = await signs(waiting);
  const newer = await merge();
  expect([before, await signs(waiting), await signs(newer)]).toEqual([0, 1, 0]);
});

test("a release serves every file, also one that a .gitignore in the served tree names", async () => {
  const { folder, remote, env, release, clone } = await pushes();
  await clone("one");
  await writeFile(path.join(folder, "one", "served", ".gitignore"), "file\n");
  const { exitCode } = await release("one");
  expect({ exitCode, files: (await $`git ls-tree --name-only served`.cwd(remote).env(env).text()).trim().split("\n") }).toEqual({ exitCode: 0, files: [".gitignore", "file"] });
});

test("the second of two releases from one state ends red, names publish.yml as the next step and leaves the first one served", async () => {
  const { remote, env, release, clone } = await pushes();
  for (const name of ["one", "two"]) await clone(name);
  const seen = [await release("one"), await release("two")];
  const log = (await $`git log --format=%s served`.cwd(remote).env(env).text()).trim().split("\n");
  expect({ seen, log }).toEqual({
    seen: [
      { exitCode: 0, said: [] },
      { exitCode: 1, said: ["::error::Another release was served first. Start publish.yml again."] },
    ],
    log: ["one", "start"],
  });
  await writeFile(path.join(remote, "hooks", "update"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await clone("three");
  expect(await release("three")).toEqual({ exitCode: 1, said: ["::error::The push was refused, although nothing else was served since the build."] });
});

test("a release is signed on a start by hand alone and only on main, and is deployed only after it was signed", () => {
  const publish = workflows.get("publish.yml")?.jobs;
  expect([publish?.sign?.if, publish?.deploy?.needs, publish?.deploy?.if]).toEqual(["github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch' && inputs.commit != ''", "sign", undefined]);
});

test("a release is signed only when the start names the commit of its own build", async () => {
  const [first, ...rest] = workflows.get("publish.yml")?.jobs.sign?.steps ?? [];
  const [own, other] = ["a".repeat(40), "b".repeat(40)];
  const signs = async (read: string) => (await $`bash -eo pipefail -c ${first?.run ?? "exit 9"}`.env({ ...process.env, GITHUB_SHA: own, READ: read }).quiet().nothrow()).exitCode;
  expect([await signs(own), await signs(other), await signs(own.slice(0, 10)), await signs("")]).toEqual([0, 1, 1, 1]);
  expect([first?.env, rest.filter(({ env }) => JSON.stringify(env ?? {}).includes("inputs.")), jobs.flatMap(({ job }) => job.steps.filter(({ run }) => run?.includes("${{") === true))]).toEqual([{ READ: "${{ inputs.commit }}" }, [], []]);
});

test("no workflow can start another one", () => {
  const given = [...workflows].flatMap(([file, { permissions, jobs }]) => [permissions, ...Object.values(jobs).map((job) => job.permissions)].map((held) => [file, held] as const));
  expect(given.filter(([, held]) => held === "write-all" || (typeof held === "object" && held["actions"] === "write"))).toEqual([]);
});

test("the check, the build and the renewal stop before the tools run when a workflow names other tools or main does not hold them", async () => {
  const steps = [workflows.get("check.yml")?.jobs.check, workflows.get("publish.yml")?.jobs.build, workflows.get("refresh.yml")?.jobs.renew].map((job) => {
    const at = job?.steps.findIndex(({ name }) => name === "Require one pin of the tools in every workflow, on main of ownmcp/ownmcp") ?? -1;
    return { run: job?.steps[at]?.run, first: job?.steps.findIndex(({ run }) => run?.includes("ownmcp/") === true) === at };
  });
  expect(steps).toEqual(steps.map(() => ({ run: steps[0]?.run, first: true })));
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-pin-"));
  folders.push(folder);
  const pin = "a".repeat(40);
  const templates = await Promise.all(names.map((name) => Bun.file(path.join(directory, name)).text()));
  const attempt = async (name: string, status: string, pins: readonly string[] = [], more: readonly string[] = []) => {
    const place = path.join(folder, name);
    const held = path.join(place, "registry", ".github", "workflows");
    await mkdir(held, { recursive: true });
    await Promise.all(templates.map((text, index) => writeFile(path.join(held, names[index] ?? ""), text.replace("0".repeat(40), pins[index] ?? pin))));
    await Promise.all(more.map((text, index) => writeFile(path.join(held, `more-${index}.yml`), text)));
    await writeFile(path.join(place, "gh"), `#!/bin/sh\necho ${status}\n`, { mode: 0o755 });
    return (await $`bash -eo pipefail -c ${`PATH="$PWD:$PATH"\n${steps[0]?.run}`}`.cwd(place).env({ ...process.env, OWNMCP_SHA: pin }).quiet().nothrow()).exitCode;
  };
  expect({
    main: await attempt("main", "behind"),
    other: await attempt("other", "behind", [pin, pin, "b".repeat(40)]),
    inAJob: await attempt("job", "behind", [], [`jobs:\n  one:\n    env:\n      OWNMCP_SHA: "${"b".repeat(40)}"\n`]),
    foreign: await attempt("foreign", "diverged"),
    ahead: await attempt("ahead", "ahead"),
  }).toEqual({ main: 0, other: 1, inAJob: 1, foreign: 1, ahead: 1 });
});
