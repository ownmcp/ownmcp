import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";

const root = path.join(import.meta.dir, "..");
const word = "(?:y|n|yes|no|on|off|true|false)";
const names = [new RegExp(`^(?!on:)[ -]*${word} *:(?: |$)`, "gimu"), new RegExp(`[{,] *${word} *: `, "giu"), new RegExp(`^[ -]*id: *${word} *$`, "gimu")];
const readAsBoolean = (text: string) => names.flatMap((name) => text.match(name) ?? []).map((found) => found.trim());

test("no unquoted name in a workflow is a word that GitHub reads as true or false when it starts the workflow", async () => {
  const folders = [".github/workflows", "release/registry/workflows"];
  const files = (await Promise.all(folders.map(async (folder) => (await readdir(path.join(root, folder))).filter((name) => name.endsWith(".yml")).map((name) => path.join(folder, name))))).flat();
  expect(files.length).toBeGreaterThan(folders.length);
  const found = await Promise.all(files.map(async (file) => readAsBoolean(await Bun.file(path.join(root, file)).text()).map((name) => `${file}: ${name}`)));
  expect(found.flat()).toEqual([]);
});

test.each([
  ["an input", "on:\n  workflow_dispatch:\n    inputs:\n      yes:\n        required: false\n", ["yes:"]],
  ["a job", "on: push\njobs:\n  No:\n    runs-on: ubuntu-latest\n", ["No:"]],
  ["a variable", "env:\n  Y: 1\n  OFF: 2\n", ["Y:", "OFF:"]],
  ["a variable on one line", "env: { PLACE: here, on: there }\n", [", on:"]],
  ["a step", "    steps:\n      - id: true\n        run: echo\n", ["- id: true"]],
  ["no name", 'on:\n  workflow_dispatch:\n    inputs:\n      "yes":\n        default: yes\n      online:\n        required: true\n', []],
])("the check on names finds %s", (_, text, expected) => {
  expect(readAsBoolean(text)).toEqual(expected);
});
