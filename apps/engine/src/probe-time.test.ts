import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { tzdb } from "clockworktz/tzdb";
import { scratch } from "../test/harness.ts";
import { childEnvironment, testEngine } from "../test/platform-engine.ts";

const run = async (fixtures: string, environment: Record<string, string>) => {
  const child = Bun.spawn([process.execPath, ...testEngine, "probe", "time", fixtures], { env: { ...childEnvironment(scratch("probe-home")), OWNMCP_PROBE: "", ...environment }, stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { exitCode, lines: stdout.trim().split("\n").filter((line) => line !== "") };
};

describe("the time probe command", () => {
  test("exists only with OWNMCP_PROBE=1 and reports each check as one JSON line", async () => {
    const fixtures = await mkdtemp(path.join(tmpdir(), "probe-time-"));
    await writeFile(path.join(fixtures, "reference.json"), JSON.stringify({ zones: { "Etc/UTC": { initial: 0, changes: [], seams: [] } }, links: {}, old: {} }));
    await writeFile(path.join(fixtures, "tzdb-2026a.json"), JSON.stringify(tzdb));

    const hidden = await run(fixtures, {});
    const shown = await run(fixtures, { OWNMCP_PROBE: "1" });

    expect(hidden).toEqual({ exitCode: 2, lines: [] });
    expect(shown.exitCode).toBe(1);
    const results = shown.lines.map((line): { readonly name: string; readonly verdict?: string; readonly failures?: number } => JSON.parse(line));
    expect(results.find(({ name }) => name === "host lookup disabled")?.verdict).toBe("pass");
    expect(results.find(({ name }) => name === "name inventory")?.verdict).toBe("fail");
    expect(results.at(-1)?.name).toBe("summary");
  });
});
