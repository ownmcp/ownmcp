import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { $ } from "bun";
import { problemsOf, storesAt, storesFile, storesHere } from "./stores.ts";

const released = { fence: ["0001_fence"], mirror: ["0001_mirror", "0002_search"] };

test.each([
  ["the same migrations", released, []],
  ["one more at the end and a new store", { ...released, mirror: [...released.mirror, "0004_kind"], capture: ["0001_captures"] }, []],
  ["one fewer", { ...released, mirror: ["0001_mirror"] }, ["The store mirror of 0.1.0 has the migration 0002_search at place 2, and this commit has none there."]],
  ["one in between", { ...released, mirror: ["0001_mirror", "0001_early", "0002_search"] }, ["The store mirror of 0.1.0 has the migration 0002_search at place 2, and this commit has 0001_early there."]],
  ["another name", { ...released, mirror: ["0001_mirror", "0002_find"] }, ["The store mirror of 0.1.0 has the migration 0002_search at place 2, and this commit has 0002_find there."]],
  ["no such store", { mirror: released.mirror }, ["The store fence of 0.1.0 has the migration 0001_fence at place 1, and this commit has none there."]],
])("compares with a released version when this commit has %s", (_, here, problems) => {
  expect(problemsOf(here, "0.1.0", released)).toEqual(problems);
});

const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-stores-"));
afterAll(() => rm(folder, { recursive: true, force: true }));

test("reads the stores of a released version from its tag, in the order of their numbers", async () => {
  await mkdir(path.join(folder, "release"));
  const write = (stores: object) => Bun.write(path.join(folder, storesFile), JSON.stringify(stores));
  const git = (...words: readonly string[]) => $`git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false -c tag.gpgsign=false ${words}`.cwd(folder).quiet();
  await git("init", "-q");
  await write({ dispatch: ["2_spent", "10_calls", "1_journal"] });
  await git("add", ".");
  await git("commit", "-qm", "0.1.0");
  await git("tag", "v0.1.0");
  await write({ dispatch: ["1_journal"] });
  expect(await storesAt(folder)("0.1.0")).toEqual({ dispatch: ["1_journal", "2_spent", "10_calls"] });
  expect(await storesHere(folder)).toEqual({ dispatch: ["1_journal"] });
  await expect(storesAt(folder)("0.2.0")).rejects.toThrow("The tag v0.2.0 has no release/stores.json.");
  await write({ dispatch: ["journal"] });
  await expect(storesHere(folder)).rejects.toThrow("release/stores.json has no list of migrations for dispatch.");
});
