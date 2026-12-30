import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildExtension, extensionFolder } from "../build.ts";

let folder = "";

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "ownmcp-extension-"));
  await buildExtension(folder);
});

afterAll(() => rm(folder, { recursive: true, force: true }));

const filesIn = async (root: string) => {
  const names = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
  return Object.fromEntries(await Promise.all(names.sort().map(async (name) => [name.split(path.sep).join("/"), await Bun.file(path.join(root, name)).text()] as const)));
};

test("holds these files alone, with this manifest", async () => {
  const files = await filesIn(folder);

  expect(Object.keys(files)).toEqual(["manifest.json", "popup/popup.html", "popup/popup.js", "worker.js"]);
  expect(JSON.parse(files["manifest.json"] ?? "")).toEqual({
    manifest_version: 3,
    name: "OwnMCP",
    version: expect.stringMatching(/^\d+\.\d+\.\d+$/u),
    minimum_chrome_version: "158",
    permissions: ["nativeMessaging", "scripting", "debugger"],
    optional_host_permissions: ["https://*/*"],
    background: { service_worker: "worker.js" },
    action: { default_popup: "popup/popup.html" },
    incognito: "not_allowed",
    externally_connectable: { ids: [] },
  });
});

test("runs no code from elsewhere and listens to no other message", async () => {
  const { "worker.js": worker = "", "popup/popup.js": popup = "", "popup/popup.html": page = "" } = await filesIn(folder);
  const code = `${worker}\n${popup}`;

  for (const forbidden of [/\beval\(/u, /new Function\b/u, /\bimportScripts\b/u, /\bimport\(/u, /onMessageExternal|onConnectExternal|onUserScript/u, /runtime\.onMessage\b/u]) expect(code).not.toMatch(forbidden);
  expect([...page.matchAll(/src="([^"]*)"/gu)].map(([, source]) => source)).toEqual(["popup.js"]);
});

test("names no website", async () => {
  const code = Object.values(await filesIn(folder)).join("\n");
  const hosts = new Set([...code.matchAll(/https?:\/\/([\w.-]+)/gu)].map(([, host]) => host));

  expect([...hosts]).toEqual([]);
});

test("is the same folder whatever the caller passes", async () => {
  const built = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "..", "build.ts"), "development", "--without-debugger"], { env: { ...process.env, NODE_ENV: "development", OWNMCP_BUILD_ID: "other" }, stderr: "pipe" });
  expect(built.stderr.toString()).toBe("");
  expect(built.exitCode).toBe(0);

  expect(await filesIn(extensionFolder)).toEqual(await filesIn(folder));
});
