import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build, developmentInputs, engineEntry, executable, hostBuild, previewEntry } from "./build.ts";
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

describe("the compiled engine", () => {
  test("embeds exactly one build identity, with the host target and OWNMCP_BUILD_ID", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-identity-"));
    const before = process.env.OWNMCP_BUILD_ID;
    process.env.OWNMCP_BUILD_ID = "run-7.attempt-2";
    try {
      const outfile = path.join(directory, executable("ownmcp-engine"));
      await build(engineEntry, outfile);
      const found = new Set(readFileSync(outfile).toString("latin1").match(/ownmcp-build:(?:darwin-aarch64|windows-x86_64|linux-x86_64|development):[A-Za-z0-9._-]{1,64}/g));
      expect([...found]).toEqual([`ownmcp-build:${hostBuild().target}:run-7.attempt-2`]);
    } finally {
      if (before === undefined) delete process.env.OWNMCP_BUILD_ID;
      else process.env.OWNMCP_BUILD_ID = before;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("is refused and removed when it holds the preview, by its file and by its words", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-preview-refused-"));
    try {
      const [entry, outfile] = [path.join(directory, "entry.ts"), path.join(directory, executable("ownmcp-engine"))];
      writeFileSync(entry, `import { runPreview } from ${JSON.stringify(previewEntry)};\nawait runPreview({ recipe: "", logo: "" });\n`);
      const refusal = await build(entry, outfile).then(
        () => "built",
        (error: unknown) => (error instanceof Error ? error.message.split("\n") : []),
      );
      expect({ refusal, left: existsSync(outfile) }).toEqual({
        refusal: [`The bundle of ${entry} holds the preview:`, expect.stringContaining("preview.ts (an input of the bundle)"), "This is a preview of OwnMCP with a built-in recipe. (a string of the output)"],
        left: false,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
