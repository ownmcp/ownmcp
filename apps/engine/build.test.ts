import { describe, expect, test } from "bun:test";
import path from "node:path";
import { developmentInputs } from "./build.ts";
import metafiles from "./test/metafiles.json";

const root = path.join(import.meta.dir, "..", "..");

const devtools = "node_modules/.bun/effect@4.1.5/node_modules/effect/dist/devtools";

describe("the development inputs of a bundle", () => {
  test("name the development entry and every DevTools module of a bundle whose entry imports the development entry", () => {
    expect(developmentInputs(metafiles.planted, root)).toEqual([
      "apps/engine/src/development.ts",
      `${devtools}/index.js`,
      `${devtools}/DevTools.js`,
      `${devtools}/DevToolsClient.js`,
      `${devtools}/DevToolsSchema.js`,
    ]);
  });

  test("are empty for the bundle of the main entry", () => {
    expect(developmentInputs(metafiles.release, root)).toEqual([]);
  });
});
