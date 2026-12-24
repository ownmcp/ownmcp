import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { $ } from "bun";
import { sha256 } from "../tuf/metadata.ts";
import { bytesOf, stateIn } from "./bytes.ts";
import { onlineKey, type Ring, ringOf, rootOf, writeRoots } from "./keys.fixture.ts";
import { release } from "./sign.ts";
import { isWhole, rootsIn, servedIn } from "./site.ts";

type Step = { readonly name?: string; readonly run?: string };
type Workflow = { readonly env: Readonly<Record<string, string>>; readonly jobs: Readonly<Record<string, { readonly steps: readonly Step[] }>> };

const root = path.join(import.meta.dir, "..", "..");
const fixture = path.join(root, "fixtures", "site", "recipe");
const id = "fixture-site";
const [firstText, secondText] = ["Returns the signed-in account of the fixture site.", "Returns the account."];
const [candidateStep, valuesStep] = ["Build the candidate", "Test each recipe and show its changed values"];

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const workflowOf = async (file: string) => Bun.YAML.parse(await Bun.file(path.join(import.meta.dir, "workflows", file)).text()) as Workflow;

const history = async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-approval-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const registry = path.join(folder, "origin");
  const recipe = path.join(registry, "recipes", id);
  await mkdir(recipe, { recursive: true });
  await cp(fixture, recipe, { recursive: true });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(folder, "none"), GIT_CONFIG_NOSYSTEM: "1", PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` };
  const commit = async (message: string) => {
    await $`git add --all && git -c user.name=test -c user.email=test@example.com commit -q -m ${message}`.cwd(registry).env(env);
  };
  const version = (text: string, withdrawn: readonly string[] = [], place = registry) =>
    writeFile(
      path.join(place, "registry.json"),
      JSON.stringify({ recipes: [{ id, version: text, source: { repository: "ownmcp-integrations/fixture", commit: "a".repeat(40) }, sameId: [] }], withdrawn: withdrawn.map((span) => ({ id, from: span.split(" ")[0], through: span.split(" ").at(-1), reason: "Synthetic." })) }),
    );
  await $`git init -q -b main`.cwd(registry).env(env);
  const ring = ringOf();
  const now = Date.now() - 60_000;
  const first = rootOf(1, ring, [ring.root[0], ring.root[1]], now);
  await writeRoots(path.join(registry, "roots"), [first]);
  await writeFile(path.join(folder, "app-root.json"), first);
  await version("1.0.3");
  await commit("start");
  const tree = path.join(folder, "served");
  const state = await stateIn(registry);
  if (state === undefined) throw new Error("The registry was not written.");
  const publish = () => release({ tree, registry, sha256: sha256(bytesOf(state)), keys: { recipes: ring.recipes.signer, freshness: ring.freshness.signer }, now });
  const file = path.join(recipe, "recipe.json");
  let host = tree;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const served = Bun.file(path.join(host, new URL(request.url).pathname));
      return (await served.exists()) ? new Response(served) : new Response("Not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  const change = async () => {
    await writeFile(file, (await readFile(file, "utf8")).replace(firstText, secondText));
    await version("1.0.4");
    await commit("feat: Change the recipe");
    await writeFile(path.join(registry, "README.md"), "Another text.\n");
    await commit("docs: Change the text");
  };
  const intrude = async (keys: Ring, roots: readonly string[]) => {
    const place = path.join(folder, "foreign");
    await cp(path.join(registry, "recipes"), path.join(place, "recipes"), { recursive: true });
    await writeRoots(path.join(place, "roots"), roots);
    const document = JSON.parse((await readFile(file, "utf8")).replaceAll("http://127.0.0.1:8788", "http://127.0.0.1:8789")) as { tools: Record<string, unknown> };
    document.tools["extra"] = document.tools["whoami"];
    await writeFile(path.join(place, "recipes", id, "recipe.json"), JSON.stringify(document));
    await version("999.0.0", ["1.0.0 998.0.0"], place);
    const held = await stateIn(place);
    if (held === undefined) throw new Error("The foreign registry was not written.");
    await release({ tree, registry: place, sha256: sha256(bytesOf(held)), keys: { recipes: keys.recipes.signer, freshness: keys.freshness.signer }, now: now + 300 * 86_400_000 });
  };
  const steal = () => intrude(ring, [first]);
  const squat = async () => {
    const other = ringOf();
    const by = [other.root[0], other.root[1]];
    const start = rootOf(1, other, by, now);
    await intrude(other, [start, rootOf(2, other, by, now, start)]);
  };
  const repair = async () => {
    const next: Ring = { ...ring, recipes: onlineKey(), freshness: onlineKey() };
    await writeRoots(path.join(registry, "roots"), [first, rootOf(2, next, [ring.root[0], ring.root[1]], now, first)]);
    await writeFile(file, (await readFile(file, "utf8")).replace(firstText, secondText));
    await version("1.0.4", ["999.0.0"]);
    await commit("fix: Withdraw the foreign version");
    return async () => {
      const held = await stateIn(registry);
      if (held === undefined) throw new Error("The registry was not written.");
      const bytes = bytesOf(held);
      await release({ tree, registry, sha256: sha256(bytes), keys: { recipes: next.recipes.signer, freshness: next.freshness.signer }, now: now + 1000 });
      const [served, reviewed] = await Promise.all([servedIn(tree), rootsIn(path.join(registry, "roots"))]);
      return { hash: served?.targets.signed.targets?.["recipes.json"]?.hashes.sha256 === sha256(bytes), version: served?.timestamp.signed.version === Math.floor((now + 1000) / 1000), whole: await isWhole(tree, reviewed) };
    };
  };
  const rotated = async () => {
    const next: Ring = { ...ring, recipes: onlineKey() };
    const second = (by: Parameters<typeof rootOf>[2]) => rootOf(2, next, by, now, first);
    const roots = path.join(registry, "roots");
    await writeRoots(roots, [first, second(ring.root)]);
    await release({ tree, registry, sha256: sha256(bytesOf(state)), keys: { recipes: next.recipes.signer, freshness: next.freshness.signer }, now });
    await commit("feat: Replace a key");
    const merge = async () => {
      await writeFile(file, (await readFile(file, "utf8")).replaceAll("http://127.0.0.1:8788", "http://127.0.0.1:8789"));
      await change();
    };
    return {
      signAgain: async () => {
        await writeRoots(roots, [first, second([ring.root[0], ring.root[1]])]);
        await merge();
      },
      remove: async () => {
        await rm(path.join(roots, "2.root.json"));
        await merge();
      },
    };
  };
  const forge = async () => {
    const own: Ring = { ...ring, root: ringOf().root };
    await writeRoots(path.join(registry, "roots"), [rootOf(1, own, [own.root[0], own.root[1]], now)]);
    await change();
  };
  const advance = async () => {
    const before = path.join(folder, "before");
    await cp(tree, before, { recursive: true });
    await writeFile(file, (await readFile(file, "utf8")).replace(firstText, "Returns the account of the site."));
    await version("1.1.0");
    await commit("feat: Change the recipe once more");
    const held = await stateIn(registry);
    if (held === undefined) throw new Error("The registry was not written.");
    await release({ tree, registry, sha256: sha256(bytesOf(held)), keys: { recipes: ring.recipes.signer, freshness: ring.freshness.signer }, now: now + 2000 });
    return before;
  };
  const show = (place: string) => void (host = place);
  const prepared = async (branch: string) => {
    const place = await mkdtemp(path.join(folder, "run-"));
    await $`git clone -q ${registry} ${path.join(place, "registry")}`.env(env).quiet();
    await symlink(root, path.join(place, "ownmcp"), "junction");
    await mkdir(path.join(place, "served"));
    await cp(branch, path.join(place, "served"), { recursive: true }).catch(() => undefined);
    return { place, set: { FIRST_ROOT: path.join(folder, "app-root.json"), ADDRESS: `http://127.0.0.1:${server.port}/1/`, GITHUB_OUTPUT: path.join(place, "output") } };
  };
  const compare = async (base: string, branch: string) => {
    const { jobs } = await workflowOf("publish.yml");
    const { place, set } = await prepared(branch);
    const run = jobs["sign"]?.steps.find(({ name }) => name === "Compare the newest signed state with the one that the build compared with")?.run ?? "exit 1";
    await $`bash -eo pipefail -c ${run}`.cwd(place).env({ ...env, ...set, BASE: base }).quiet();
    return readFile(set.GITHUB_OUTPUT, "utf8");
  };
  const build = async (workflow: string, job: string, summaries: Readonly<Record<string, string>> = {}, branch = tree) => {
    const { env: declared, jobs } = await workflowOf(workflow);
    const { place, set } = await prepared(branch);
    const texts: string[] = [];
    for (const name of [candidateStep, valuesStep]) {
      const run = jobs[job]?.steps.find((step) => step.name === name)?.run;
      if (run === undefined) throw new Error(`${workflow} has no step ${name}.`);
      const file = path.join(place, `summary-${texts.length}.md`);
      await writeFile(file, summaries[name] ?? "");
      const { exitCode, stderr } = await $`bash -eo pipefail -c ${run}`
        .cwd(place)
        .env({ ...env, ...declared, ...set, GITHUB_STEP_SUMMARY: file })
        .quiet()
        .nothrow();
      if (exitCode !== 0) return { exitCode, failed: name, stderr: stderr.toString(), text: "", base: "" };
      texts.push(await readFile(file, "utf8"));
    }
    const base = /^base=(.*)$/mu.exec(await readFile(set.GITHUB_OUTPUT, "utf8"))?.[1] ?? "";
    return { exitCode: 0, failed: undefined, stderr: "", text: texts.join("\n"), base };
  };
  return { tree, publish, change, build, advance, show, compare, steal, squat, repair, forge, rotated };
};

const shown = ({ exitCode, text }: { readonly exitCode: number; readonly text: string }) => ({ exitCode, change: /^\| fixture-site \|.*\| ([^|]+) \| [^|]+ \|$/mu.exec(text)?.[1], old: text.includes(`- "${firstText}"`), new: text.includes(`+ "${secondText}"`), source: text.includes(`| ownmcp-integrations/fixture@${"a".repeat(40)} |`) });

describe("the summary that a release is approved with", () => {
  test("shows the change against the served recipe after a later merge that leaves the recipe alone, and the check of a pull request shows its own change", async () => {
    const { publish, change, build } = await history();
    await publish();
    await change();
    const [approval, check] = await Promise.all([build("publish.yml", "build"), build("check.yml", "check")]);
    expect({ approval: shown(approval), check: shown(check) }).toEqual({ approval: { exitCode: 0, change: "patch", old: true, new: true, source: true }, check: { exitCode: 0, change: "none", old: false, new: false, source: true } });
  });

  test("names a recipe as new while the host serves nothing", async () => {
    const { change, build } = await history();
    await change();
    expect(shown(await build("publish.yml", "build")).change).toBe("new");
  });

  test("lets the real version out in the release that withdraws a foreign 999.0.0 of a stolen key, and stops while that key still counts", async () => {
    const { change, build, steal, repair } = await history();
    await steal();
    await change();
    const kept = await build("publish.yml", "build");
    const publish = await repair();
    const approval = await build("publish.yml", "build");
    expect({ kept: { failed: kept.failed, named: kept.stderr.includes("Check the clock of the runner.") }, approval: { exitCode: approval.exitCode, stderr: approval.stderr.includes("vouches"), named: approval.text.includes(`- ${id} 999.0.0 through 999.0.0. Reason: `), foreign: approval.text.includes(`The withdrawal ${id} 1.0.0 through 998.0.0 is absent here`) }, served: await publish() }).toEqual({
      kept: { failed: candidateStep, named: true },
      approval: { exitCode: 0, stderr: false, named: true, foreign: true },
      served: { hash: true, version: true, whole: true },
    });
  });

  test("is refused while the first root is not the one inside the app, also after a second merge that leaves it alone", async () => {
    const { publish, build, forge } = await history();
    await publish();
    await forge();
    const { failed, stderr } = await build("publish.yml", "build");
    expect({ failed, named: stderr.includes("the one inside the app") }).toEqual({ failed: candidateStep, named: true });
  });

  test("still compares with the host when two merges give a later root other signatures, and is refused when they remove it", async () => {
    const [signed, removed] = await Promise.all([history(), history()]);
    await (await signed.rotated()).signAgain();
    await (await removed.rotated()).remove();
    const [again, gone] = await Promise.all([signed.build("publish.yml", "build"), removed.build("publish.yml", "build")]);
    expect({ again: again.stderr.includes("OriginAdded"), gone: gone.stderr.includes("holds a valid root 2 that registry/roots does not hold."), failed: [again.failed, gone.failed] }).toEqual({ again: true, gone: true, failed: [candidateStep, candidateStep] });
  });

  test("compares with a signed release that the host does not show yet", async () => {
    const { publish, change, build, advance, show } = await history();
    await publish();
    show(await advance());
    await change();
    const { failed, stderr } = await build("publish.yml", "build");
    expect({ failed, named: stderr.includes("ServedVersionHigher") }).toEqual({ failed: candidateStep, named: true });
  });

  test("goes stale with a release after its build, also when the branch is set back to the state of the build", async () => {
    const { tree, publish, change, build, advance, compare } = await history();
    await publish();
    await change();
    const { base } = await build("publish.yml", "build");
    const early = await compare(base, tree);
    const before = await advance();
    expect({ early, late: await compare(base, tree), setBack: await compare(base, before) }).toEqual({ early: "state=current\n", late: "state=stale\n", setBack: "state=stale\n" });
  });

  test("is not blocked by a registry on the host that no reviewed root vouches for, and does not take it for the last state", async () => {
    const { change, build, squat } = await history();
    await squat();
    await change();
    const { exitCode, text } = await build("publish.yml", "build");
    expect({ exitCode, change: shown({ exitCode, text }).change, foreign: text.includes("999.0.0"), named: text.includes("No reviewed root vouches for the state on the host.") }).toEqual({ exitCode: 0, change: "new", foreign: false, named: true });
  });

  test("fails in each step whose summary is above the size that GitHub still shows", async () => {
    const { publish, change, build } = await history();
    await publish();
    await change();
    const full = " ".repeat(1_000_000);
    const [early, late] = await Promise.all([build("publish.yml", "build", { [candidateStep]: full }), build("publish.yml", "build", { [valuesStep]: full })]);
    expect([early.failed, late.failed]).toEqual([candidateStep, valuesStep]);
  });
});
