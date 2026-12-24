import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { executable, hostBuild } from "./build.ts";
import { buildIdIn, buildPreview } from "./preview.ts";

const fixture = path.join(import.meta.dir, "..", "..", "fixtures", "site", "recipe");

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-preview-test-"));
  directories.push(directory);
  return directory;
};

const recipeWith = (edit: (document: { operations: { sendMessage: { condition?: unknown } } }) => void) => {
  const directory = path.join(made(), "recipe");
  cpSync(fixture, directory, { recursive: true });
  const file = path.join(directory, "recipe.json");
  const document = JSON.parse(readFileSync(file, "utf8"));
  edit(document);
  writeFileSync(file, JSON.stringify(document));
  return directory;
};

const refusalOf = (built: Promise<unknown>) =>
  built.then(
    () => "built",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

describe("the preview of an engine", () => {
  test("is not built from a recipe with a write without a condition, and names the same place and reason as the start of an engine", async () => {
    const directory = recipeWith(({ operations }) => delete operations.sendMessage.condition);
    const refusal = await refusalOf(buildPreview(directory, path.join(made(), "engine")));
    expect(refusal.split("\n")[0]).toBe("recipe.json /operations/sendMessage/condition: a write declares the condition that tells its result apart from a refusal");
  });

  test("takes the build id of an engine for this computer alone, and names both systems for another one", () => {
    const { target } = hostBuild();
    const other = target === "linux-x86_64" ? "darwin-aarch64" : "linux-x86_64";
    const idOf = (system: string) => {
      try {
        return buildIdIn(new TextEncoder().encode(`before ownmcp-build:${system}:run-9.attempt-1 after`));
      } catch (error) {
        return error instanceof Error ? error.message : "no error";
      }
    };
    expect([idOf(target), idOf(other)]).toEqual(["run-9.attempt-1", `The package is for ${other}, and this computer builds an engine for ${target}.`]);
  });

  test("carries the build id it is given", async () => {
    const outfile = path.join(made(), executable("ownmcp-engine"));
    await buildPreview(fixture, outfile, "run-9.attempt-1");
    const found = new Set(readFileSync(outfile).toString("latin1").match(/ownmcp-build:[a-z0-9_-]+:[A-Za-z0-9._-]{1,64}/g));
    expect([...found]).toEqual([`ownmcp-build:${hostBuild().target}:run-9.attempt-1`]);
  });
});
