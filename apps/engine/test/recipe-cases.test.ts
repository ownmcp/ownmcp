import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { casesIn, nameOf, notReachable, reachable, runThroughEngine } from "./recipe-cases.ts";

const directories: Array<string> = [];

afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-recipe-cases-"));
  directories.push(directory);
  return directory;
};

const fixtures = path.join(import.meta.dir, "..", "..", "..", "fixtures", "site");

describe("the recorded cases of a recipe through the engine", () => {
  test.each([
    ["recipe", ["list_messages/stale-generation"]],
    ["open", []],
  ])("each case of fixtures/site/%s gives an assistant and the command line the answer of recipe test, with the same requests", async (name, open) => {
    const { recipe, cases } = await casesIn(path.join(fixtures, name));
    const { hidden, runs } = await runThroughEngine(recipe, cases.filter(reachable), made);
    expect(runs.map(({ name, face, observed }) => ({ name, face, ...observed }))).toEqual(runs.map(({ name, face, expected }) => ({ name, face, ...expected })));
    expect({ [notReachable]: cases.filter((replayCase) => !reachable(replayCase)).map(nameOf), hidden }).toEqual({ [notReachable]: open, hidden: [] });
  });
});
