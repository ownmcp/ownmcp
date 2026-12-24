import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { $ } from "bun";
import { type Get, keepIssue } from "./github.ts";
import { differences, issueBody, templatesIn, workflowsIn } from "./registry-workflows.ts";

const pin = "a".repeat(40);
const template = (name: string, commit = "0".repeat(40)) => `name: ${name}\nenv:\n  OWNMCP_SHA: "${commit}"\n`;
const templates = new Map(["check.yml", "publish.yml"].map((name) => [name, template(name)]));
const held = new Map(["check.yml", "publish.yml"].map((name) => [name, template(name, pin)]));
const at = (files: ReadonlyMap<string, string>) => differences(files, (commit) => Promise.resolve(commit === pin ? templates : undefined));

test("the workflows of the registry are the templates at the commit that they name", async () => {
  const without = new Map([...held].filter(([name]) => name !== "check.yml"));
  expect({
    same: await at(held),
    changed: await at(new Map([...held, ["check.yml", `${template("check.yml", pin)}# More\n`]])),
    otherPin: await at(new Map([...held, ["check.yml", template("check.yml", "b".repeat(40))]])),
    more: await at(new Map([...held, ["more.yml", template("more.yml", pin)]])),
    absent: await at(without),
    named: await at(new Map([...held, ["a`\n@someone.yml", ""]])),
    foreign: await at(new Map([...held, ["publish.yml", template("publish.yml", "b".repeat(40))]])),
    none: await at(new Map()),
  }).toEqual({
    same: [],
    changed: [`\`check.yml\` differs from its template at ${pin}.`],
    otherPin: [`\`check.yml\` differs from its template at ${pin}.`],
    more: [`\`more.yml\` has no template at ${pin}.`],
    absent: ["`check.yml` is absent."],
    named: [`\`a???someone.yml\` has no template at ${pin}.`],
    foreign: [`The commit ${"b".repeat(40)} is not on \`main\` of \`ownmcp/ownmcp\`.`],
    none: ["`publish.yml` names no commit of `ownmcp/ownmcp`."],
  });
});

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

test("the workflows and their templates come from the commits, whatever a checkout shows", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-registry-workflows-"));
  folders.push(folder);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(folder, "none"), GIT_CONFIG_NOSYSTEM: "1" };
  const [repository, registry] = [path.join(folder, "ownmcp"), path.join(folder, "registry")];
  const [templatePlace, workflowPlace] = [path.join(repository, "release", "registry", "workflows"), path.join(registry, ".github", "workflows")];
  await Promise.all([mkdir(templatePlace, { recursive: true }), mkdir(workflowPlace, { recursive: true })]);
  for (const place of [repository, registry]) await $`git init -q -b main`.cwd(place).env(env);
  const commit = async (place: string) => {
    await $`git add --all && git -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m change`.cwd(place).env(env);
    return (await $`git rev-parse HEAD`.cwd(place).env(env).text()).trim();
  };
  const addTemplate = async (text: string) => {
    await writeFile(path.join(templatePlace, "publish.yml"), `${template("publish.yml")}# ${text}\n`);
    return commit(repository);
  };
  const first = await addTemplate("one/");
  await addTemplate("second");
  await $`git switch -q -c side`.cwd(repository).env(env);
  const side = await addTemplate("side");
  await $`git switch -q main`.cwd(repository).env(env);
  const found = async (sha: string, text: string) => {
    await writeFile(path.join(workflowPlace, "publish.yml"), `${template("publish.yml", sha)}# ${text}\n`);
    await commit(registry);
    return differences(await workflowsIn(registry), templatesIn(repository));
  };
  const differs = [`\`publish.yml\` differs from its template at ${first}.`];
  expect([await found(first, "one/"), await found(first, "second"), await found(first, "one\u2215"), await found(side, "side")]).toEqual([[], differs, differs, [`The commit ${side} is not on \`main\` of \`ownmcp/ownmcp\`.`]]);
  await found(first, "one\u2215");
  await writeFile(path.join(workflowPlace, "publish.yml"), `${template("publish.yml", first)}# one/\n`);
  await mkdir(path.join(workflowPlace, "folder.yml"));
  await writeFile(path.join(workflowPlace, "folder.yml", "file"), "");
  const shownByCheckout = await differences(await workflowsIn(registry), templatesIn(repository));
  await commit(registry);
  expect({ shownByCheckout, folder: await differences(await workflowsIn(registry), templatesIn(repository)) }).toEqual({ shownByCheckout: differs, folder: [`\`folder.yml\` has no template at ${first}.`] });
});

test("the text of the issue stays short with many differences", () => {
  const body = issueBody(Array.from({ length: 300 }, (_, index) => `\`${"a".repeat(200)}${index}\` has no template at ${pin}.`));
  expect({ short: body.length < 60_000, rest: body.includes("- 250 more") }).toEqual({ short: true, rest: true });
});

test("one issue is opened, kept up to date and closed", async () => {
  const issues: { number: number; title: string; body: string; state: string }[] = [];
  const get: Get = () => Promise.resolve({ body: issues.filter(({ state }) => state === "open"), next: undefined });
  const post = (_: string, body: unknown) => Promise.resolve(issues.push({ number: issues.length + 1, state: "open", ...(body as { title: string; body: string }) }));
  const patch = (url: string, body: unknown) => Promise.resolve(Object.assign(issues[Number(url.split("/").at(-1)) - 1] ?? {}, body));
  const keep = async (body: string | undefined) => {
    await keepIssue({ get, post, patch, repo: "ownmcp/ownmcp", title: "Title", body });
    return issues.map((issue) => [issue.body, issue.state]);
  };
  expect([await keep(undefined), await keep("one"), await keep("two"), await keep(undefined), await keep("three")]).toEqual([
    [],
    [["one", "open"]],
    [["two", "open"]],
    [["two", "closed"]],
    [
      ["two", "closed"],
      ["three", "open"],
    ],
  ]);
});
