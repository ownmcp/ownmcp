import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.join(import.meta.dir, "..");

const sourceOf = (file: string) => JSON.stringify(path.join(root, "fixtures", "chat", file));

const candidate = `import { chatBridge } from ${sourceOf("bridge.ts")};
import invented from ${sourceOf("candidate.ts")};
export default { ...invented, bridge: { ...chatBridge, capabilities: { ...chatBridge.capabilities, library: { name: "@invented/library", version: "1.2.3", source: "https://library.example" } } } };
`;

let folder = "";

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "ownmcp-conformance-library-"));
});

afterAll(() => rm(folder, { recursive: true, force: true }));

const installed = async (name: string, version?: string) => {
  const home = path.join(folder, name);
  await mkdir(path.join(home, "test"), { recursive: true });
  await Bun.write(path.join(home, "test", "candidate.ts"), candidate);
  if (version !== undefined) await Bun.write(path.join(home, "node_modules", "@invented", "library", "package.json"), JSON.stringify({ name: "@invented/library", version }));
  const child = Bun.spawn([process.execPath, path.join(root, "scripts", "bridge-conformance.ts"), "--platform", "LINE", "--bridge", path.join(home, "test", "candidate.ts")], { stdout: "pipe", stderr: "inherit" });
  const lines = (await new Response(child.stdout).text()).split("\n");
  return { exitCode: await child.exited, failed: lines.filter((line) => line.startsWith("FAIL")) };
};

describe.concurrent("the library of a bridge", () => {
  test("passes in the version that capabilities.json names", async () => {
    expect(await installed("same", "1.2.3")).toEqual({ exitCode: 0, failed: [] });
  });

  test.each([
    ["another", "1.2.4", "1.2.4 is installed"],
    ["no", undefined, "it is not installed"],
  ])("fails with %s version", async (name, version, seen) => {
    expect(await installed(name, version)).toEqual({ exitCode: 1, failed: [`FAIL library in capabilities.json names @invented/library 1.2.3, and ${seen}`] });
  });
});
