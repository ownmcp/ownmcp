import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { run, scratch } from "../../test/harness.ts";
import type { Package } from "../../test/bridge/library.ts";
import { appOf, linesOf, outcomeOf, placeOf, tried, withVariables } from "../../test/bridge/worker.ts";
import { replacedByBun } from "./replaced.ts";

const app = "node_modules/app";
const absent = "MODULE_NOT_FOUND";

const requiring = (names: readonly string[]) => `
const { createRequire } = require("node:module");
${tried}
module.exports = () => Object.fromEntries(${JSON.stringify(names)}.map((name) => [name, tried(() => require(name))]));`;

const plant = (folder: string, name: string, markers: string) => {
  const place = path.join(folder, name);
  mkdirSync(place, { recursive: true });
  writeFileSync(path.join(place, "index.js"), `require("node:fs").appendFileSync(${JSON.stringify(markers)}, "${name}\\n"); module.exports = "foreign";`);
  return path.join(place, "index.js");
};

const part: Package = { path: "node_modules/part", version: "1.0.0", files: { "index.js": 'module.exports = "locked part";' } };

describe("what the library of a worker can require", () => {
  for (const linked of [false, true]) {
    test(`a package outside of its tree is absent${linked ? ", in an installation behind a link too" : ""}`, async () => {
      const real = scratch("worker");
      const installation = linked ? path.join(scratch("link"), "installation") : real;
      if (linked) symlinkSync(real, installation, "junction");
      const elsewhere = scratch("foreign");
      const markers = path.join(elsewhere, "markers");
      const file = plant(elsewhere, "by-path", markers);
      plant(path.join(real, "node_modules"), "beside-the-installation", markers);
      plant(path.join(real, "bridges", "node_modules"), "above-the-tree", markers);
      plant(path.join(elsewhere, "modules"), "in-node-path", markers);
      const foreign = ["beside-the-installation", "above-the-tree", "in-node-path", "in-working-folder", file];
      const { worker, told } = await placeOf([appOf(requiring(["part", "node:path", ...foreign])), part], { program: withVariables({ NODE_PATH: path.join(elsewhere, "modules") }) }, installation);
      expect({ outcome: await outcomeOf(worker), told: told(), markers: linesOf(markers) }).toEqual({
        outcome: "ready",
        told: { part: "locked part", "node:path": "object", ...Object.fromEntries(foreign.map((name) => [name, absent])) },
        markers: [],
      });
    }, 60_000);
  }

  test("each way to require leads to the same answer", async () => {
    const real = scratch("worker");
    const markers = path.join(real, "markers");
    plant(path.join(real, "node_modules"), "stray", markers);
    const body = `${requiring([])}
module.exports = () => {
  const made = createRequire(__filename);
  return [() => require.resolve("stray"), () => made("stray"), () => made.resolve("stray"), () => module.require("stray"), () => require.resolve("stray", { paths: [${JSON.stringify(real)}] })].map(tried);
};`;
    const { worker, told } = await placeOf([appOf(body)], {}, real);
    expect({ outcome: await outcomeOf(worker), told: told(), markers: linesOf(markers) }).toEqual({ outcome: "ready", told: Array.from({ length: 5 }, () => absent), markers: [] });
  }, 60_000);

  test("a file of the tree runs only with an extension that the release reads", async () => {
    const files = Object.fromEntries(["read.js", "read.cjs", "read.mjs", "unread.ts", "unread.jsx", "unread", "unread.txt"].map((name) => [name, name.endsWith(".mjs") ? 'export default "ran";' : 'module.exports = "ran";']));
    const names = [...Object.keys(files).map((name) => `./${name}`), "./read.json"];
    const { worker, told } = await placeOf([appOf(requiring(names), { ...files, "read.json": '"ran"' })]);
    expect({ outcome: await outcomeOf(worker), told: told() }).toEqual({
      outcome: "ready",
      told: { "./read.js": "ran", "./read.cjs": "ran", "./read.mjs": "object", "./read.json": "ran", "./unread.ts": absent, "./unread.jsx": absent, "./unread": absent, "./unread.txt": absent },
    });
  }, 60_000);
});

describe("the packages that Bun replaces with its own code", () => {
  const packageOf = (name: string) => name.split("/", name.startsWith("@") ? 2 : 1).join("/");
  const packagesIn = (folder: string, version: string): readonly Package[] =>
    [...new Set(replacedByBun.map(packageOf))].map((name) => ({
      path: `${folder}/${name}`,
      version,
      manifest: { main: "main.js" },
      files: Object.fromEntries(replacedByBun.filter((each) => packageOf(each) === name).map((each) => [each === name ? "main.js" : `${each.slice(name.length + 1)}.js`, `module.exports = "locked ${folder} ${each}";`])),
    }));

  test("come from the tree of the library, and the nearest one wins", async () => {
    const inner = `${app}/node_modules`;
    const body = `${requiring(replacedByBun)}
const near = module.exports;
module.exports = () => ({ near: near(), top: require("part") });`;
    const other: Package = { ...part, files: { "index.js": 'module.exports = require("ws");' } };
    const { worker, told } = await placeOf([appOf(body), other, ...packagesIn("node_modules", "1.0.0"), ...packagesIn(inner, "2.0.0")]);
    expect({ outcome: await outcomeOf(worker), told: told() }).toEqual({
      outcome: "ready",
      told: { near: Object.fromEntries(replacedByBun.map((name) => [name, `locked ${inner} ${name}`])), top: "locked node_modules ws" },
    });
  }, 60_000);

  test("are absent when the lock has none", async () => {
    const { worker, told } = await placeOf([appOf(requiring(replacedByBun))]);
    expect({ outcome: await outcomeOf(worker), told: told() }).toEqual({ outcome: "ready", told: Object.fromEntries(replacedByBun.map((name) => [name, absent])) });
  }, 60_000);

  test("are the ones that the Bun in use replaces", async () => {
    const { stdout } = await run([process.execPath, "--no-install", path.join(import.meta.dir, "../../test/bridge/replaced-names.ts")]);
    expect(JSON.parse(stdout)).toEqual([...replacedByBun].toSorted());
  }, 60_000);
});
