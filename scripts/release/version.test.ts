import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { field } from "../github.ts";
import { files, writeVersion } from "./version.ts";

const root = path.join(import.meta.dir, "..", "..");
const copy = mkdtempSync(path.join(tmpdir(), "release-version-"));
afterAll(() => rmSync(copy, { recursive: true, force: true }));

const packages = (file: string): readonly unknown[] => {
  const found = field(Bun.TOML.parse(readFileSync(path.join(copy, file), "utf8")), "package");
  return Array.isArray(found) ? found : [];
};

test("a release has one version in every manifest and lockfile, and no other line changes", () => {
  for (const file of Object.keys(files)) cpSync(path.join(root, file), path.join(copy, file), { recursive: true });
  writeVersion(copy, "9.8.7");

  const json = ["apps/desktop/src-tauri/tauri.conf.json", "apps/desktop/package.json", "apps/engine/package.json"].map((file) => field(JSON.parse(readFileSync(path.join(copy, file), "utf8")), "version"));
  const workspace = field(field(Bun.TOML.parse(readFileSync(path.join(copy, "apps/desktop/Cargo.toml"), "utf8")), "workspace"), "package");
  const launcher = field(Bun.TOML.parse(readFileSync(path.join(copy, "apps/engine/launcher/Cargo.toml"), "utf8")), "package");
  expect([...json, field(workspace, "version"), field(launcher, "version")]).toEqual(Array.from({ length: 5 }, () => "9.8.7"));

  const own = ["apps/desktop/Cargo.lock", "apps/engine/launcher/Cargo.lock"].flatMap(packages).filter((entry) => field(entry, "source") === undefined);
  expect(own.map((entry) => [field(entry, "name"), field(entry, "version")])).toEqual(["ownmcp", "ownmcp-control", "ownmcp-control-generate", "ownmcp-supervisor", "ownmcp-trust", "ownmcp-launcher"].map((name) => [name, "9.8.7"]));
  expect(readFileSync(path.join(copy, "bun.lock"), "utf8").match(/"version": "9\.8\.7"/gu)).toHaveLength(2);

  const changed = Object.keys(files).map((file) => {
    const [before, after] = [root, copy].map((folder) => readFileSync(path.join(folder, file), "utf8").split("\n"));
    return [file, after?.filter((line, index) => line !== before?.[index]).length];
  });
  expect(changed.filter(([, lines]) => lines !== 1)).toEqual([
    ["apps/desktop/Cargo.lock", 5],
    ["bun.lock", 2],
  ]);
});

test("the release pull request may change every file that gets the version", async () => {
  const workflow: unknown = Bun.YAML.parse(await Bun.file(path.join(root, ".github/workflows/release-pr.yml")).text());
  const listed = field(field(field(field(workflow, "jobs"), "release_pr"), "with"), "release-files");
  expect(String(listed).trim().split("\n").toSorted()).toEqual(Object.keys(files).toSorted());
});

test.each(["", "1.2", "v1.2.3", "1.2.3-rc.1"])("the version %j is refused", (version) => {
  expect(() => writeVersion(copy, version)).toThrow("needs x.y.z");
});
