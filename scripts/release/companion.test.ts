import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const script = path.join(import.meta.dir, "companion.ts");

const origin = `chrome-extension://${"a".repeat(32)}/`;

const built = async (named: string | undefined) => {
  const root = mkdtempSync(path.join(tmpdir(), "ownmcp-companion-"));
  const folder = path.join(root, "companion");
  mkdirSync(folder);
  writeFileSync(path.join(folder, "earlier.json"), "{}");
  try {
    const { OWNMCP_COMPANION_ORIGIN: _, ...env } = process.env;
    const child = Bun.spawn([process.execPath, script, folder], { env: { ...env, ...(named === undefined ? {} : { OWNMCP_COMPANION_ORIGIN: named }) }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stderr, exitCode] = await Promise.all([child.stderr.text(), child.exited]);
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".json")).toSorted();
    return { exitCode, stderr, files: Object.fromEntries(files.map((file) => [file.split(path.sep).slice(1).join("/"), JSON.parse(readFileSync(path.join(root, file), "utf8"))])) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("a build with an extension writes one registration for Windows and one for Linux", async () => {
  const common = { name: "dev.ownmcp.companion", description: expect.any(String), type: "stdio", allowed_origins: [origin] };
  expect(await built(origin)).toEqual({
    exitCode: 0,
    stderr: "",
    files: {
      "linux-x86_64/dev.ownmcp.companion.json": { ...common, path: "/usr/bin/ownmcp-native-host" },
      "windows-x86_64/dev.ownmcp.companion.json": { ...common, path: "ownmcp-native-host.exe" },
    },
  });
});

test("a build without an extension writes none and removes that of an earlier build", async () => {
  expect(await built(undefined)).toEqual({ exitCode: 0, stderr: "", files: {} });
});

test("a build stops when the named origin is no extension", async () => {
  expect(await built("https://example.com/")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("chrome-extension") });
});
