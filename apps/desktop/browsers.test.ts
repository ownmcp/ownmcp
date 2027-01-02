import { expect, test } from "bun:test";
import config from "./playwright.config.ts";

test("each Playwright project runs in exactly one Linux job of ci.yml", async () => {
  const workflow = await Bun.file(new URL("../../.github/workflows/ci.yml", import.meta.url)).text();
  const runs = [...workflow.matchAll(/^ *bun run e2e(?: .*)?$/gmu)].map(([command]) => new Bun.Glob(/--project='([^']+)'/u.exec(command)?.[1] ?? "*"));
  const projects = (config.projects ?? []).map(({ name = "" }) => ({ name, jobs: runs.filter((run) => run.match(name)).length }));
  expect(projects.length).toBeGreaterThan(0);
  expect(projects.filter(({ jobs }) => jobs !== 1)).toEqual([]);
});
