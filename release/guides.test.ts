import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { expectedFiles } from "../scripts/release/deb.ts";
import { required, targets } from "./targets.ts";

const guides = readdirSync(new URL("../docs/guides/", import.meta.url)).toSorted();

const installed = guides.map((name) => name.replace(/\.md$/u, ".txt"));

const guidesIn = (files: ReadonlyArray<string>) => files.flatMap((file) => /(?:^|\/)guides\/([^/]+)$/u.exec(file)?.[1] ?? []).toSorted();

test("the packages are built with every guide of docs/guides", async () => {
  const { bundle } = await Bun.file(new URL("../apps/desktop/src-tauri/tauri.release.json", import.meta.url)).json();
  const sources = Object.fromEntries(Object.entries(bundle.resources).filter(([source]) => source.startsWith("../../../docs/guides/")));
  expect(sources).toEqual(Object.fromEntries(guides.map((name, index) => [`../../../docs/guides/${name}`, `guides/${installed[index]}`])));
});

test.each([...targets])("the package list of %s has every guide of docs/guides", (target) => {
  expect(guidesIn(required[target].map(({ member }) => member))).toEqual(installed);
});

test("the file list of the deb has every guide of docs/guides", () => {
  expect(guidesIn(expectedFiles)).toEqual(installed);
});
