import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const folder = mkdtempSync(path.join(tmpdir(), "ownmcp-display-"));

afterAll(() => rmSync(folder, { recursive: true, force: true }));

const display = ":4711";

test.each([
  ["of a person", { DISPLAY: display }],
  ["of a session without a name", {}],
  ["of a person beside the one of the tests", { DISPLAY: display, OWNMCP_TEST_DISPLAY: ":4712" }],
  ["of a Wayland session", { DISPLAY: display, OWNMCP_TEST_DISPLAY: display, WAYLAND_DISPLAY: "wayland-0" }],
])("the tests of the installed extension start no Chrome on the display %s", async (_, variables) => {
  const [chrome, opened] = [path.join(folder, "chrome"), path.join(folder, "opened")];
  writeFileSync(chrome, `#!/bin/sh\ntouch '${opened}'\n`);
  chmodSync(chrome, 0o755);
  const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, OWNMCP_TEST_DISPLAY: _own, ...inherited } = process.env;
  const child = Bun.spawn([process.execPath, "test", "./installed.ts"], { cwd: import.meta.dir, env: { ...inherited, ...variables, OWNMCP_TEST_CHROME: chrome }, stdout: "ignore", stderr: "pipe" });
  const [said, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect({ failed: code !== 0, named: said.includes("bun run e2e:extension"), opened: existsSync(opened) }).toEqual({ failed: true, named: true, opened: false });
});
