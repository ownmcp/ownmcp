import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compiled, developmentInputs, engineEntry, executable, hostBuild } from "./build.ts";
import { productToolNames } from "./src/product.ts";
import { isolatedEnvironment, run } from "./test/harness.ts";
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

const companionMarks = (outfile: string) => [...new Set(readFileSync(outfile).toString("latin1").match(/ownmcp-companion:(?:none|chrome-extension:\/\/[a-p]{32}\/)/g))];

describe("the compiled engine", () => {
  test("embeds the one browser extension that OWNMCP_COMPANION_ORIGIN names", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-companion-"));
    const before = process.env.OWNMCP_COMPANION_ORIGIN;
    const origin = `chrome-extension://${"a".repeat(32)}/`;
    process.env.OWNMCP_COMPANION_ORIGIN = origin;
    try {
      const outfile = path.join(directory, executable("ownmcp-engine"));
      await compiled(engineEntry, outfile);
      expect(companionMarks(outfile)).toEqual([`ownmcp-companion:${origin}`]);
    } finally {
      if (before === undefined) delete process.env.OWNMCP_COMPANION_ORIGIN;
      else process.env.OWNMCP_COMPANION_ORIGIN = before;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("embeds exactly one build identity, with the host target and OWNMCP_BUILD_ID, and mounts its probes with OWNMCP_PROBE=1 alone", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-identity-"));
    const before = process.env.OWNMCP_BUILD_ID;
    process.env.OWNMCP_BUILD_ID = "run-7.attempt-2";
    try {
      const outfile = path.join(directory, executable("ownmcp-engine"));
      const { inputs } = await compiled(engineEntry, outfile);
      const found = new Set(readFileSync(outfile).toString("latin1").match(/ownmcp-build:(?:darwin-aarch64|windows-x86_64|linux-x86_64|development):[A-Za-z0-9._-]{1,64}/g));
      expect([...found]).toEqual([`ownmcp-build:${hostBuild().target}:run-7.attempt-2`]);
      expect(companionMarks(outfile)).toEqual(["ownmcp-companion:none"]);
      const refused = await run([outfile, "probe", "carrier"], { env: { ...isolatedEnvironment(), OWNMCP_PROBE: "" }, timeoutMs: 60_000 });
      expect({ inputs: inputs.filter((input) => input.endsWith("probe-projection.ts")), exit: refused.exitCode, stdout: refused.stdout, isUnknown: refused.stderr.includes('Unknown subcommand "probe" for "ownmcp-engine"') }).toEqual({ inputs: ["apps/engine/src/probe-projection.ts"], exit: 2, stdout: "", isUnknown: true });
      expect(productToolNames.filter((name) => name.startsWith("ownmcp_probe_"))).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.OWNMCP_BUILD_ID;
      else process.env.OWNMCP_BUILD_ID = before;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
