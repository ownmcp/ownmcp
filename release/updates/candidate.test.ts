import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakeExtractor, type Options, releasedAt, stage, syntheticRequired } from "../fixtures/synthetic.ts";
import { limits } from "../formats.ts";
import type { Manifest } from "../manifest.ts";
import { sha256 } from "../tuf/metadata.ts";
import { manifestName } from "./addresses.ts";
import { candidate } from "./candidate.ts";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const [run, commit] = ["4711", "c".repeat(40)];
const ids = { "darwin-aarch64": `run-${run}.attempt-1.aarch64-apple-darwin`, "windows-x86_64": `run-${run}.attempt-2.x86_64-pc-windows-msvc`, "linux-x86_64": `run-${run}.attempt-1.x86_64-unknown-linux-gnu` };
const tools = { extractor: fakeExtractor, required: syntheticRequired, expanded: limits.expanded, now: () => releasedAt };

const built = async (options: Options = {}) => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-candidate-"));
  folders.push(folder);
  const files = path.join(folder, "files");
  await mkdir(files);
  const staging = stage({ signed: false, signing: { developer: false, team: "" }, buildIds: ids, ...options });
  for (const [name, bytes] of staging.files) await writeFile(path.join(files, name), bytes);
  return { files, staging };
};

test("the manifest names each package with its address, hash, build and files", async () => {
  const { files, staging } = await built();
  expect(await candidate({ files, version: "0.1.0", commit, run, tools })).toEqual([]);
  const manifest = JSON.parse(await readFile(path.join(files, manifestName), "utf8")) as Manifest;
  expect({ version: manifest.version, tag: manifest.tag, commit: manifest.commit }).toEqual({ version: "0.1.0", tag: "v0.1.0", commit });
  expect(manifest.builds.map(({ target, buildId, bridges, artifacts }) => ({ target, buildId, bridges, files: artifacts.map(({ file, url, sha256: hash }) => [file, url, hash]) }))).toEqual(
    staging.manifest.builds.map(({ target, artifacts }) => ({
      target,
      buildId: ids[target],
      bridges: ["whatsapp"],
      files: artifacts.map(({ file }) => [file, `https://github.com/ownmcp/ownmcp/releases/download/v0.1.0/${file}`, sha256(staging.files.get(file) ?? "")]),
    })),
  );
  expect(manifest.builds.map(({ inventory }) => inventory.length)).toEqual(staging.manifest.builds.map(({ inventory }) => inventory.length));
});

test.each<[string, Options, Partial<Parameters<typeof candidate>[0]>, string]>([
  ["another version in a package", { debVersion: "0.0.9" }, {}, 'Version is "0.0.9", and the manifest requires 0.1.0.'],
  ["a package of another run", {}, { run: "4712" }, "and this is the run 4712."],
])("stops for %s and writes no manifest", async (_, options, input, expected) => {
  const { files } = await built(options);
  const said = await candidate({ files, version: "0.1.0", commit, run, tools, ...input }).catch((error: Error) => [error.message]);
  expect(said.join("\n")).toContain(expected);
  expect(await readdir(files)).not.toContain(manifestName);
});

test("stops when the build lacks a package or has a file too many", async () => {
  const { files } = await built();
  await writeFile(path.join(files, "notes.txt"), "a file too many");
  expect(await candidate({ files, version: "0.1.0", commit, run, tools })).toEqual(["notes.txt: the manifest does not name this staged entry."]);
  await rm(path.join(files, "OwnMCP.app.tar.gz"));
  expect(await candidate({ files, version: "0.1.0", commit, run, tools }).catch((error: Error) => error.message)).toBe("The build has no app.");
});
